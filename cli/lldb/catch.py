"""Runs inside LLDB (`lldb -b -o "script ..."`): attach to a running process, catch one line, read it, let go.

Prints one JSON object per line: attached, breakpoints, ready, then hit | never_hit | timeout | exited, then done.
The caller starts its command at `ready` and creates the `finish` file when that command has ended.
Values are read for the caller as text: structs with their fields, pointers by what they point at, never a bare
address, and anything named or typed like a secret is replaced before it leaves this process.
"""
import datetime
import glob
import json
import sys
import os
import re
import signal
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


def short(kind):
    """The type's own name: no module path, no generics."""
    return re.sub(r"<.*", "", kind).split("::")[-1]


def variant(kind):
    """The variant name when the value's type is an enum variant (`Shape::Pair`): a type and a module path never end in two capitalised names."""
    parts = re.sub(r"<.*?>(?=::|$)", "", kind).split("::")
    return parts[-1] if len(parts) > 1 and parts[-1][:1].isupper() and parts[-2][:1].isupper() else None


def scalar(v):
    """A number inside its wrappers (`{0: 500}`, `{value: 3}`)."""
    v = v.GetNonSyntheticValue()
    while v.GetNumChildren() == 1 and v.GetType().GetTypeClass() != lldb.eTypeClassBuiltin:
        v = v.GetChildAtIndex(0)
    return v.GetValueAsSigned()


class Reader:
    """Prints a value the way a person reads it: text as text, ids as ids, maps with their entries, enums with their payload."""

    def __init__(self, depth, width, size):
        self.depth, self.width, self.size = depth, width, size

    def view(self, v):
        """The value with its formatter's view of it (a Vec's elements, not its buffer and length)."""
        synthetic = v.GetSyntheticValue()
        return synthetic if synthetic.IsValid() else v

    def made(self, v, name, addr, kind):
        """A value read from memory at addr, with the enum variant it holds resolved."""
        item = v.CreateValueFromAddress(name, addr, kind)
        dynamic = item.GetDynamicValue(lldb.eDynamicDontRunTarget)
        return dynamic if dynamic.IsValid() else item

    def memory(self, v, addr, n):
        err = lldb.SBError()
        data = v.GetProcess().ReadMemory(addr, min(n, self.size * 2), err) if n else b""
        return None if err.Fail() or data is None else bytes(data) + (b"" if n <= self.size * 2 else b"\xff")

    def text(self, data, total):
        """Bytes as quoted text when they are UTF-8, as hex when not; cut at the display size."""
        if data is None:
            return "<unreadable>"
        full = len(data) == total
        try:
            shown = data.decode("utf-8") if full else data[: self.size * 2].decode("utf-8", "ignore")
            out = json.dumps(shown, ensure_ascii=False)
            return guarded(clip(out, self.size) if full else clip(out[:-1], self.size) + "…\"")
        except UnicodeDecodeError:
            return "0x%s (%d bytes)" % (data[: self.size // 2].hex(), total) + ("" if len(data) <= self.size // 2 else "…")

    def string(self, v, addr, n):
        return self.text(self.memory(v, addr, n), n)

    def many(self, items, count, left, right, depth):
        parts = [self.show(i, depth - 1) if not isinstance(i, tuple) else "%s: %s" % (self.show(i[0], depth - 1), self.show(i[1], depth - 1)) for i in items[: self.width]]
        if count > self.width:
            parts.append("… %d more" % (count - self.width))
        return left + ", ".join(parts) + right

    def tree(self, v):
        """Entries of a BTreeMap or BTreeSet, in order: walked through its nodes, which no formatter ships."""
        raw = v.GetNonSyntheticValue()
        raw = raw.GetChildMemberWithName("map") if raw.GetChildMemberWithName("map").IsValid() else raw
        root = raw.GetChildMemberWithName("root")
        root = root.GetChildMemberWithName("0") if root.GetChildMemberWithName("0").IsValid() else root
        node = root.GetChildMemberWithName("node").GetChildMemberWithName("pointer")
        count = raw.GetChildMemberWithName("length").GetValueAsUnsigned()
        keys, vals = raw.GetType().GetTemplateArgumentType(0).GetCanonicalType(), raw.GetType().GetTemplateArgumentType(1).GetCanonicalType()
        if not node.IsValid() or not keys.IsValid() or not vals.IsValid():
            return None, count
        leaf, target, found = node.GetType().GetPointeeType(), v.GetTarget(), []
        size = vals.GetByteSize()

        def walk(addr, height):
            if len(found) >= self.width:
                return
            n = v.CreateValueFromAddress("n", addr, leaf)
            length = n.GetChildMemberWithName("len").GetValueAsUnsigned()
            ka, va = n.GetChildMemberWithName("keys").GetLoadAddress(), n.GetChildMemberWithName("vals").GetLoadAddress()
            for i in range(length + 1):
                if height:
                    err = lldb.SBError()
                    walk(v.GetProcess().ReadPointerFromMemory(addr + leaf.GetByteSize() + 8 * i, err), height - 1)
                if i < length and len(found) < self.width:
                    key = self.made(v, "k", ka + i * keys.GetByteSize(), keys)
                    found.append((key, self.made(v, "v", va + i * size, vals)) if size else key)

        walk(node.GetValueAsUnsigned(), root.GetChildMemberWithName("height").GetValueAsUnsigned())
        return found, count

    def chrono(self, v, kind):
        raw = v.GetNonSyntheticValue()

        def date(d):
            yof = scalar(d.GetChildMemberWithName("yof"))
            return datetime.date(yof >> 13, 1, 1) + datetime.timedelta(days=((yof >> 4) & 0x1FF) - 1)

        def clock(t):
            secs, frac = scalar(t.GetChildMemberWithName("secs")), scalar(t.GetChildMemberWithName("frac"))
            return "%02d:%02d:%02d%s" % (secs // 3600, secs // 60 % 60, secs % 60, ".%09d" % frac if frac else "")

        if kind.endswith("NaiveDate"):
            return date(raw).isoformat()
        if kind.endswith("NaiveTime"):
            return clock(raw)
        naive = raw if kind.endswith("NaiveDateTime") else raw.GetChildMemberWithName("datetime")
        out = "%sT%s" % (date(naive.GetChildMemberWithName("date")), clock(naive.GetChildMemberWithName("time")))
        if kind.endswith("NaiveDateTime"):
            return out
        off = raw.GetChildMemberWithName("offset")
        secs = scalar(off.GetChildMemberWithName("local_minus_utc")) if off.GetChildMemberWithName("local_minus_utc").IsValid() else 0
        return out + ("Z" if secs == 0 else "%s%02d:%02d" % ("+" if secs > 0 else "-", abs(secs) // 3600, abs(secs) // 60 % 60))

    def special(self, v, kind, depth):
        """Types whose formatter is missing or prints counts and addresses instead of the value; None when the type is not one of them."""
        raw = v.GetNonSyntheticValue()
        if re.match(r"^alloc::boxed::Box<str\b", kind):
            return self.string(v, raw.GetChildMemberWithName("data_ptr").GetValueAsUnsigned(), raw.GetChildMemberWithName("length").GetValueAsUnsigned())
        if re.match(r"^alloc::(sync::Arc|rc::Rc)<str\b", kind):
            fat = raw.GetChildMemberWithName("ptr").GetChildMemberWithName("pointer")
            return self.string(v, fat.GetChildMemberWithName("data_ptr").GetValueAsUnsigned() + 16, fat.GetChildMemberWithName("length").GetValueAsUnsigned())
        if kind == "alloc::string::String":
            # Read from the bytes themselves: the formatter's summary comes back empty for a String that sits inside a collection.
            vec = raw.GetChildMemberWithName("vec").GetSyntheticValue()
            return self.string(v, vec.GetChildAtIndex(0).GetLoadAddress(), vec.GetNumChildren()) if vec.GetNumChildren() else '""'
        if kind == "bytes::bytes::Bytes":
            return self.string(v, raw.GetChildMemberWithName("ptr").GetValueAsUnsigned(), raw.GetChildMemberWithName("len").GetValueAsUnsigned())
        if re.match(r"^(alloc::vec::Vec<u8\b|&(mut )?\[u8\]$|\[u8; \d+\]$)", kind) and v.GetNumChildren():
            return self.string(v, v.GetChildAtIndex(0).GetLoadAddress(), v.GetNumChildren())
        if kind == "uuid::Uuid":
            hexed = "".join("%02x" % c.GetValueAsUnsigned() for c in raw.GetChildAtIndex(0)) if raw.GetChildAtIndex(0).IsValid() else ""
            return "%s-%s-%s-%s-%s" % (hexed[:8], hexed[8:12], hexed[12:16], hexed[16:20], hexed[20:]) if len(hexed) == 32 else None
        if kind.startswith("chrono::") and re.search(r"(DateTime<.*>|Naive(Date|Time|DateTime))$", kind):
            return self.chrono(v, kind)
        if kind == "time::offset_date_time::OffsetDateTime":
            local, off = raw.GetChildMemberWithName("local_date_time"), raw.GetChildMemberWithName("offset")
            value, clock = scalar(local.GetChildMemberWithName("date")), local.GetChildMemberWithName("time")
            date = datetime.date(value >> 10, 1, 1) + datetime.timedelta(days=(value & 0x1FF) - 1)
            nanos = scalar(clock.GetChildMemberWithName("nanosecond"))
            secs = scalar(off.GetChildMemberWithName("hours")) * 3600 + scalar(off.GetChildMemberWithName("minutes")) * 60 + scalar(off.GetChildMemberWithName("seconds"))
            return "%sT%02d:%02d:%02d%s%s" % (date, scalar(clock.GetChildMemberWithName("hour")), scalar(clock.GetChildMemberWithName("minute")), scalar(clock.GetChildMemberWithName("second")), ".%09d" % nanos if nanos else "", "Z" if secs == 0 else "%s%02d:%02d" % ("+" if secs > 0 else "-", abs(secs) // 3600, abs(secs) // 60 % 60))
        if kind == "core::time::Duration":
            return "%gs" % (scalar(raw.GetChildMemberWithName("secs")) + scalar(raw.GetChildMemberWithName("nanos")) / 1e9)
        if re.match(r"^alloc::borrow::Cow<", kind):
            return None
        if re.match(r"^alloc::collections::btree::(map::BTreeMap|set::BTreeSet)<", kind):
            found, count = self.tree(v)
            if found is None:
                return None
            if depth <= 0:
                return "{%d entries}" % count
            return self.many(found, count, "{", "}", depth)
        if kind.startswith("serde_json::value::Value"):
            return self.json(v, kind, depth)
        return None

    def json(self, v, kind, depth):
        name = variant(kind)
        body = v.GetNonSyntheticValue().GetChildAtIndex(0)
        if name == "Null":
            return "null"
        if name == "Bool":
            return "true" if body.GetValueAsUnsigned() else "false"
        if name == "Number":
            n = body.GetChildMemberWithName("n").GetNonSyntheticValue()
            return str(n.GetChildAtIndex(0).GetValue() or n.GetChildAtIndex(0).GetNonSyntheticValue().GetValue())
        if name == "String":
            return self.show(body, depth)
        if name == "Array":
            return self.show(body.GetSyntheticValue(), depth)
        if name == "Object":
            found, count = self.tree(body.GetChildMemberWithName("map"))
            if found is None:
                return "{…}"
            return "{%d entries}" % count if depth <= 0 else self.many(found, count, "{", "}", depth)
        return None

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
        found = self.special(v, kind, depth)
        if found is not None:
            return found
        summary = v.GetSummary()
        tag = variant(kind)
        if kind.startswith("alloc::borrow::Cow<") and v.GetNumChildren():
            return self.show(v.GetChildAtIndex(0), depth)
        if tag and not summary:
            # A variant's own fields: the formatter's view folds a one-field variant into that field's children.
            fields = [self.view(v.GetNonSyntheticValue().GetChildAtIndex(i)) for i in range(v.GetNonSyntheticValue().GetNumChildren())]
            if not fields:
                return tag
            if depth <= 0:
                return tag + "(…)"
            if all((f.GetName() or "").isdigit() for f in fields):
                return "%s(%s)" % (tag, ", ".join(self.show(f, depth - 1) for f in fields[: self.width]))
            return "%s{%s}" % (tag, ", ".join("%s: %s" % (f.GetName(), self.show(f, depth - 1)) for f in fields[: self.width]))
        if depth > 0 and ("::Arc<" in kind or "::Rc<" in kind):
            # A shared pointer is shown by what it owns.
            raw = v.GetNonSyntheticValue()
            node = raw.GetChildMemberWithName("ptr").GetChildMemberWithName("pointer").Dereference()
            inner = node.GetChildMemberWithName("data")
            inner = inner if inner.IsValid() else node.GetChildMemberWithName("value")
            if inner.IsValid() and not inner.GetError().Fail():
                return self.show(inner, depth - 1)
        # "size=N" is a collection's count, not its value: show the entries.
        counted = bool(summary) and re.fullmatch(r"size=\d+", summary) is not None
        if summary and not counted:
            return guarded(clip(summary, self.size))
        n = v.GetNumChildren()
        if n == 0 and not counted:
            return guarded(clip(v.GetValue() or "?", self.size))
        if depth <= 0:
            return "[%d items]" % n if counted and "Map<" not in kind and "Set<" not in kind else "{…}"
        kids = [v.GetChildAtIndex(i) for i in range(min(n, self.width))]
        elem = v.GetType().GetTemplateArgumentType(0).GetCanonicalType()
        if counted and kind.startswith("alloc::vec::Vec<") and elem.IsValid() and elem.GetByteSize() and n:
            # The formatter types each element `T`, which no summary can read: type them from the Vec's own element type.
            first = v.GetChildAtIndex(0).GetLoadAddress()
            kids = [self.made(v, "[%d]" % i, first + i * elem.GetByteSize(), elem) for i in range(min(n, self.width))]
        if counted and ("Map<" in kind):
            return self.many([(c.GetChildAtIndex(0), c.GetChildAtIndex(1)) for c in kids], n, "{", "}", depth)
        if counted and "Set<" in kind:
            return self.many(kids, n, "{", "}", depth)
        if counted or "[" in (v.GetChildAtIndex(0).GetName() or ""):
            return self.many(kids, n, "[", "]", depth)
        if kids and all((c.GetName() or "").isdigit() for c in kids):
            return "%s(%s)" % ("" if kind.startswith("(") else short(kind), ", ".join(self.show(c, depth - 1) for c in kids)) + ("" if n <= self.width else " …")
        parts = ["%s: %s" % (c.GetName(), self.show(c, depth - 1)) for c in kids]
        if n > self.width:
            parts.append("… %d more" % (n - self.width))
        return "{%s}" % ", ".join(parts)


def formatters(pid, found=None):
    """The Rust pretty-printers of the toolchain that built the process, read through its own root."""
    found = found or sorted(glob.glob("/proc/%d/root/usr/local/rustup/toolchains/*/lib/rustlib/etc/lldb_lookup.py" % pid) + glob.glob(os.path.expanduser("~/.rustup/toolchains/*/lib/rustlib/etc/lldb_lookup.py")))
    if not found:
        return []
    etc = os.path.dirname(found[0])
    commands = os.path.join(etc, "lldb_commands")
    # Newer toolchains register their summaries when the module is imported; older ones (1.96) only ship the list
    # of `type summary add` commands, and importing the module alone prints every String as raw fields.
    registers = "__lldb_init_module" in open(found[0]).read()
    return ["command script import %s" % found[0]] + ([] if registers or not os.path.exists(commands) else ["command source %s" % commands])


def bound():
    """A local that was moved out or is not yet assigned holds garbage, and the toolchain's HashMap printer walks
    `capacity` slots: unbounded, one such local in a panicking frame hangs the debugger. Show it as empty instead."""
    providers = sys.modules.get("lldb_providers")
    if not providers:
        return
    cls = providers.StdHashMapSyntheticProvider
    walk = cls.update

    def update(self):
        table = self.table().GetChildMemberWithName("table")
        slots = table.GetChildMemberWithName("bucket_mask").GetValueAsUnsigned() + 1
        if slots > 1 << 20 or table.GetChildMemberWithName("items").GetValueAsUnsigned() > slots:
            self.size, self.valid_indices = 0, []
            return
        walk(self)

    cls.update = update


def absent(frame, cmd):
    """One line on why a frame shows no locals."""
    fn = frame.GetDisplayFunctionName() or frame.GetFunctionName() or "this function"
    err = cmd("frame variable").GetError() or ""
    if "no variable information" in err:
        return "no locals: the crate of %s was built with line tables only, so its variables are not in the debug info (give that crate debug = 2 in the workspace's profile.dev.package)" % fn
    if not frame.GetFunction().IsValid():
        return "no locals: %s has no debug info (a library or a stripped binary)" % fn
    if frame.IsInlined():
        return "no locals: %s was inlined into its caller and its variables were optimised out" % fn
    return "no locals: %s has no variable in scope on this line (the build is optimised, or the line comes before the first binding)" % fn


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
    # Breakpoints are set on the binary before attaching: reading its symbols takes seconds, and the service must keep running meanwhile.
    # --throw: every Rust panic passes through these, wherever it starts.
    marks = [target.BreakpointCreateByName(name) for name in ("rust_panic_with_hook", "rust_panic")] if cfg.get("throw") else [target.BreakpointCreateByLocation(spec["file"], spec["line"]) for spec in cfg["breakpoints"]]
    error = lldb.SBError()
    held = time.time()
    process = target.AttachToProcessWithID(dbg.GetListener(), cfg["pid"], error)
    if error.Fail():
        return emit(event="failed", error="attach: %s" % error.GetCString())
    for text in formatters(cfg["pid"]):
        res = cmd(text)
        if cfg.get("trace"):
            open(cfg["trace"], "a").write("%s -> ok=%s %s%s\n" % (text[:90], res.Succeeded(), res.GetOutput() or "", res.GetError() or ""))
    bound()
    emit(event="attached", seconds=round(time.time() - started, 2), threads=process.GetNumThreads())
    emit(event="breakpoints", rows=[{"id": b.GetID(), "locations": b.GetNumLocations()} for b in marks])
    # Signals the service handles itself (timers, child exits) must not stop it under the debugger.
    signals = process.GetUnixSignals()
    for i in range(signals.GetNumSignals()):
        number = signals.GetSignalAtIndex(i)
        if number != signal.SIGTRAP:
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
    emit(event="ready", seconds=round(time.time() - started, 2), held=round(time.time() - held, 2))
    result, finished, strays = "timeout", None, 0
    remaining = {b.GetID() for b in marks if b.GetNumLocations()}
    forks = {lldb.eStopReasonFork: "fork", lldb.eStopReasonVFork: "vfork",
             lldb.eStopReasonVForkDone: "vfork done"}
    last_fork = None
    while time.time() < limit:
        state = process.GetState()
        if state in (lldb.eStateExited, lldb.eStateCrashed, lldb.eStateDetached):
            result = "exited"
            break
        if os.path.exists(cfg["finish"]):
            finished = finished or time.time()
            if time.time() - finished > cfg["grace"]:
                result = "never_hit"
                break
        if state == lldb.eStateStopped:
            threads = [process.GetThreadAtIndex(i) for i in range(process.GetNumThreads())]
            stops = [(thread, thread.GetStopReason()) for thread in threads]
            thread = next((thread for thread, reason in stops if reason == lldb.eStopReasonBreakpoint), None)
            if thread is None:
                fork = next(((thread, forks[reason]) for thread, reason in stops if reason in forks), None)
                if fork is not None:
                    # LLDB detaches the child before resuming the parent. A competing continue takes the remote lock.
                    stop = process.GetStopID()
                    if stop != last_fork:
                        owner, reason = fork
                        emit(event="fork", reason=reason, tid=owner.GetThreadID())
                        last_fork = stop
                # Only continue a real SIGTRAP stop here. LLDB drives its internal stops itself.
                trapped = any(reason == lldb.eStopReasonSignal and owner.GetStopReasonDataAtIndex(0) == signal.SIGTRAP
                              for owner, reason in stops)
                if fork is None and trapped and process.GetState() == lldb.eStateStopped:
                    resume()
                time.sleep(0.01)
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
            # A later binding shadows an earlier one of the same name (a parameter, then `let role = parse(&role)`): show the one the code sees.
            named = {}
            for v in list(frame.GetVariables(True, False, False, True)) + list(frame.GetVariables(False, True, False, True)):
                if v.GetName() and not v.GetName().startswith(("_", "<")):
                    named.pop(v.GetName(), None)
                    named[v.GetName()] = v
            values = list(named.values())
            rows = [{"name": v.GetName(), "type": clip(v.GetTypeName(), 80), "value": reader.show(v)} for v in values[: cfg["locals"]]]
            why = None if values else absent(frame, cmd)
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
            emit(event="hit", file=line.GetFileSpec().fullpath, line=line.GetLine(), function=frame.GetDisplayFunctionName() or frame.GetFunctionName(), thread=thread.GetName(), stack=stack, library=library, locals=rows, why=why, more=max(0, len(values) - cfg["locals"]), exprs=exprs)
            if cfg.get("throw"):
                result = "hit"
                break
            for index in range(0, thread.GetStopReasonDataCount(), 2):
                mark = thread.GetStopReasonDataAtIndex(index)
                if mark in remaining:
                    target.FindBreakpointByID(mark).SetEnabled(False)
                    remaining.remove(mark)
            if not remaining:
                result = "hit"
                break
            resume()
        time.sleep(0.05)
    state = process.GetState()
    if state not in (lldb.eStateExited, lldb.eStateCrashed, lldb.eStateDetached):
        emit(event="detaching", state=lldb.SBDebugger.StateAsCString(state))
        if state != lldb.eStateStopped:
            error = process.Stop()
            if error.Fail():
                return emit(event="failed", error="stop for detach: %s" % error.GetCString())
        for b in marks:
            target.BreakpointDelete(b.GetID())
        error = process.Detach(False)
        if error.Fail():
            return emit(event="failed", error="detach: %s" % error.GetCString())
    emit(event="done", result=result, strays=strays, seconds=round(time.time() - started, 2))
    # The process is free; tearing down the loaded debug info of a very large binary would only make the caller wait.
    os._exit(0)
