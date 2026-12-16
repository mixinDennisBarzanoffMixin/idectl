"""Runs inside LLDB (`lldb -b -o "script ..."`): attach to a running process, catch one line, read it, let go.

Prints one JSON object per line: attached, breakpoints, ready, then hit | never_hit | timeout | exited, then done.
The caller starts its command at `ready` and creates the `finish` file when that command has ended.
Values are read for the caller as text: structs with their fields, pointers by what they point at, never a bare
address, and anything named or typed like a secret is replaced before it leaves this process.
"""
import glob
import json
import os
import re
import time

import lldb

SECRET = re.compile(r"secret|token|passw|credential|api[_-]?key|authorization|cookie|private[_-]?key|bearer|dsn|conn(ection)?[_-]?str|session[_-]?id|signing|cipher|\benv\b|environ", re.I)
LEAK = re.compile(r"eyJ[A-Za-z0-9_-]{10,}\.|://[^/\s:@]+:[^/\s@]+@|\b[A-Fa-f0-9]{40,}\b|\b[A-Za-z0-9+/_=-]{48,}\b")


def emit(**row):
    # lldb holds a script's own stdout until the script ends; the caller needs each line as it happens.
    os.write(1, (json.dumps(row, default=str) + "\n").encode())


def clip(text, size):
    text = text.replace("\n", " ")
    return text if len(text) <= size else text[: size - 1] + "…"


def guarded(text):
    return "<redacted>" if text and LEAK.search(text) else text


class Reader:
    def __init__(self, depth, width, size):
        self.depth, self.width, self.size = depth, width, size

    def show(self, v, depth=None):
        depth = self.depth if depth is None else depth
        name, kind = v.GetName() or "", v.GetTypeName() or ""
        if SECRET.search(name) or SECRET.search(kind):
            return "<redacted>"
        if not v.IsValid() or v.GetError().Fail():
            return "<unavailable>"
        t = v.GetType()
        if t.IsReferenceType() or t.IsPointerType():
            if v.GetValueAsUnsigned() == 0:
                return "null"
            target = v.Dereference()
            if depth > 0 and target.IsValid() and not target.GetError().Fail():
                return "&" + self.show(target, depth)
            return "&" + kind.lstrip("&*").split("::")[-1] + "…"
        summary = v.GetSummary()
        variant = re.search(r"::(None|Some|Ok|Err)$", kind)
        if variant and not summary:
            inner = v.GetChildAtIndex(0) if v.GetNumChildren() else None
            return variant.group(1) if inner is None or depth <= 0 else "%s(%s)" % (variant.group(1), self.show(inner, depth - 1))
        if depth > 0 and ("::Arc<" in kind or "::Rc<" in kind):
            # A shared pointer is shown by what it owns.
            raw = v.GetNonSyntheticValue()
            node = raw.GetChildMemberWithName("ptr").GetChildMemberWithName("pointer").Dereference()
            inner = node.GetChildMemberWithName("data")
            inner = inner if inner.IsValid() else node.GetChildMemberWithName("value")
            if inner.IsValid() and not inner.GetError().Fail():
                return "%s → %s" % (summary or "shared", self.show(inner, depth - 1))
        if summary:
            return guarded(clip(summary, self.size))
        n = v.GetNumChildren()
        if n == 0:
            return guarded(clip(v.GetValue() or "?", self.size))
        if depth <= 0:
            return "[%d items]" % n if "Vec" in kind or "[" in kind else "{…}"
        array = "Vec<" in kind or "[" in (v.GetChildAtIndex(0).GetName() or "")
        parts = []
        for i in range(min(n, self.width)):
            c = v.GetChildAtIndex(i)
            parts.append(self.show(c, depth - 1) if array else "%s: %s" % (c.GetName(), self.show(c, depth - 1)))
        if n > self.width:
            parts.append("… %d more" % (n - self.width))
        return ("[%s]" if array else "{%s}") % ", ".join(parts)


def formatters(pid):
    """The Rust pretty-printers of the toolchain that built the process, read through its own root."""
    found = glob.glob("/proc/%d/root/usr/local/rustup/toolchains/*/lib/rustlib/etc/lldb_lookup.py" % pid) + glob.glob(os.path.expanduser("~/.rustup/toolchains/*/lib/rustlib/etc/lldb_lookup.py"))
    if not found:
        return []
    # The module registers its own summaries and synthetic children when imported.
    return ["command script import %s" % found[0]]


def run(path):
    cfg = json.load(open(path))
    dbg = lldb.debugger
    dbg.SetAsync(False)
    interp = dbg.GetCommandInterpreter()
    started = time.time()

    def cmd(text):
        res = lldb.SBCommandReturnObject()
        interp.HandleCommand(text, res)
        return res

    for text in cfg["settings"]:
        cmd(text)
    target = dbg.CreateTarget(cfg["binary"])
    if not target.IsValid():
        return emit(event="failed", error="cannot read %s" % cfg["binary"])
    error = lldb.SBError()
    process = target.AttachToProcessWithID(dbg.GetListener(), cfg["pid"], error)
    if error.Fail():
        return emit(event="failed", error="attach: %s" % error.GetCString())
    for text in formatters(cfg["pid"]):
        res = cmd(text)
        if cfg.get("trace"):
            open(cfg["trace"], "a").write("%s -> ok=%s %s%s\n" % (text[:90], res.Succeeded(), res.GetOutput() or "", res.GetError() or ""))
    emit(event="attached", seconds=round(time.time() - started, 2), threads=process.GetNumThreads())
    # --throw: every Rust panic passes through these, wherever it starts.
    marks = [target.BreakpointCreateByName(name) for name in ("rust_panic_with_hook", "rust_panic")] if cfg.get("throw") else [target.BreakpointCreateByLocation(spec["file"], spec["line"]) for spec in cfg["breakpoints"]]
    emit(event="breakpoints", rows=[{"id": b.GetID(), "locations": b.GetNumLocations()} for b in marks])
    # Signals the service handles itself (timers, child exits) must not stop it under the debugger.
    signals = process.GetUnixSignals()
    for i in range(signals.GetNumSignals()):
        number = signals.GetSignalAtIndex(i)
        if number != 5:
            signals.SetShouldStop(number, False)
            signals.SetShouldNotify(number, False)
    reader = Reader(cfg["depth"], cfg["width"], cfg["size"])
    limit = time.time() + cfg["timeout"]

    def resume():
        # Continue is asynchronous: until the process leaves "stopped", its state is still the old stop.
        process.Continue()
        end = time.time() + 3
        while time.time() < end and process.GetState() == lldb.eStateStopped:
            time.sleep(0.01)

    dbg.SetAsync(True)
    resume()
    emit(event="ready", seconds=round(time.time() - started, 2))
    result, finished, strays = "timeout", None, 0
    while time.time() < limit:
        state = process.GetState()
        if state in (lldb.eStateExited, lldb.eStateCrashed, lldb.eStateDetached):
            result = "exited"
            break
        if state == lldb.eStateStopped:
            thread = next((process.GetThreadAtIndex(i) for i in range(process.GetNumThreads()) if process.GetThreadAtIndex(i).GetStopReason() == lldb.eStopReasonBreakpoint), None)
            if thread is None:
                resume()
                continue
            frame = thread.GetFrameAtIndex(0)
            if cfg.get("throw"):
                # The panic is raised inside the standard library: read the first frame of our own code under it.
                frame = next((thread.GetFrameAtIndex(i) for i in range(min(thread.GetNumFrames(), 60)) if thread.GetFrameAtIndex(i).GetLineEntry().GetFileSpec().fullpath.startswith(("/workspace/", cfg["root"]))), frame)
            line = frame.GetLineEntry()
            stack, library = [], 0
            for i in range(min(thread.GetNumFrames(), 40)):
                f = thread.GetFrameAtIndex(i)
                le = f.GetLineEntry()
                if not le.IsValid() or le.GetLine() == 0:
                    continue
                path = le.GetFileSpec().fullpath
                if path.startswith(("/workspace/", cfg["root"])):
                    if len(stack) < cfg["frames"]:
                        stack.append("%s:%d %s" % (path, le.GetLine(), clip(f.GetDisplayFunctionName() or f.GetFunctionName(), 120)))
                else:
                    library += 1
            seen, values = set(), []
            for v in list(frame.GetVariables(True, False, False, True)) + list(frame.GetVariables(False, True, False, True)):
                if v.GetName() and not v.GetName().startswith(("_", "<")) and v.GetName() not in seen:
                    seen.add(v.GetName())
                    values.append(v)
            rows = [{"name": v.GetName(), "type": clip(v.GetTypeName(), 80), "value": reader.show(v)} for v in values[: cfg["locals"]]]
            exprs = []
            for text in cfg["exprs"]:
                v = frame.GetValueForVariablePath(text)
                if not v.IsValid() or v.GetError().Fail():
                    v = frame.EvaluateExpression(text)
                ok = v.IsValid() and not v.GetError().Fail()
                exprs.append({"expr": text, "value": reader.show(v) if ok else "<%s>" % (v.GetError().GetCString() or "unavailable").strip()})
            # Another request (a probe, the open app) can reach a busy line first: only a hit that carries the caller's text counts.
            if cfg.get("match") and cfg["match"] not in json.dumps([rows, exprs], default=str):
                strays += 1
                resume()
                continue
            emit(event="hit", file=line.GetFileSpec().fullpath, line=line.GetLine(), function=frame.GetDisplayFunctionName() or frame.GetFunctionName(), thread=thread.GetName(), stack=stack, library=library, locals=rows, more=max(0, len(values) - cfg["locals"]), exprs=exprs)
            result = "hit"
            break
        if os.path.exists(cfg["finish"]):
            finished = finished or time.time()
            if time.time() - finished > cfg["grace"]:
                result = "never_hit"
                break
        time.sleep(0.05)
    for b in marks:
        target.BreakpointDelete(b.GetID())
    if process.GetState() == lldb.eStateStopped:
        resume()
    process.Detach()
    emit(event="done", result=result, strays=strays, seconds=round(time.time() - started, 2))
    # The process is free; tearing down the loaded debug info of a very large binary would only make the caller wait.
    os._exit(0)
