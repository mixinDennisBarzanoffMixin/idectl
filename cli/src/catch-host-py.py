"""One-shot host Python frame capture, loaded as sitecustomize only by catch."""
import json
import linecache
import os
import re
import sys
import tempfile
import threading
import time

_dir = os.path.dirname(__file__)
with open(os.path.join(_dir, "ask.json")) as _file:
    _ask = json.load(_file)
_secret = re.compile(r"token|password|passwd|credential|cookie|secret|key|session.?id|authorization|bearer|(?:^|_)env(?:$|_)|headers", re.I)
_value = re.compile(r"eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*|\bBearer\s+\S{8,}|[A-Za-z0-9+/_=]{40,}")
_seen = set()
_files = {}
_paths = {point["file"] for point in _ask["points"]}
_names = {os.path.basename(file) for file in _paths}


def _clean(value):
    return _value.sub("<redacted>", str(value))[:240]


def _render(value, depth):
    if value is None or type(value) in (str, int, float, bool):
        return _clean(repr(value))
    if depth <= 0:
        return "<" + type(value).__name__ + ">"
    if type(value) is dict:
        return "{" + ", ".join(_clean(repr(key)) + ": " + ("<redacted>" if _secret.search(str(key)) else _render(item, depth - 1)) for key, item in list(value.items())[:8]) + "}"
    if type(value) in (list, tuple):
        return "[" + ", ".join(_render(item, depth - 1) for item in value[:8]) + "]"
    return "<" + type(value).__name__ + ">"


def _trace(frame, event, arg):
    if event == "call":
        if frame.f_code.co_filename.rsplit(os.sep, 1)[-1] not in _names:
            return None
        file = os.path.realpath(frame.f_code.co_filename)
        if file not in _paths:
            return None
        _files[frame.f_code] = file
        return _trace
    if event != "line":
        return _trace
    file = _files.get(frame.f_code)
    if file is None:
        return None
    for index, point in enumerate(_ask["points"]):
        if index in _seen or file != point["file"] or frame.f_lineno != point["line"]:
            continue
        rows = [{"name": name, "type": type(value).__name__, "value": "<redacted>" if _secret.search(name) else _render(value, _ask["depth"])} for name, value in list(frame.f_locals.items())[:30] if not name.startswith("__")]
        exprs = []
        for expr in _ask["exprs"]:
            try:
                value = "<redacted>" if _secret.search(expr) else _render(eval(expr, frame.f_globals, frame.f_locals), _ask["depth"])
            except Exception as err:
                value = "error: " + type(err).__name__
            exprs.append({"expr": expr, "value": value})
        if _ask.get("match") and _ask["match"] not in json.dumps([rows, exprs]):
            continue
        _seen.add(index)
        stack = []
        caller = frame
        while caller is not None and len(stack) < 8:
            stack.append(caller.f_code.co_name + "  " + caller.f_code.co_filename + ":" + str(caller.f_lineno))
            caller = caller.f_back
        hit = {"function": frame.f_code.co_name, "stack": stack, "locals": rows, "exprs": exprs, "text": _clean(linecache.getline(file, frame.f_lineno).strip())}
        handle, temp = tempfile.mkstemp(dir=_dir)
        try:
            with os.fdopen(handle, "w") as output:
                json.dump(hit, output)
            try:
                os.link(temp, os.path.join(_dir, str(index) + ".hit"))
            except FileExistsError:
                continue
        finally:
            os.unlink(temp)
        # Bounded suspension: a dead controller never leaves this process paused.
        end = time.monotonic() + 5
        while not os.path.exists(os.path.join(_dir, str(index) + ".resume")) and time.monotonic() < end:
            time.sleep(0.01)
    return _trace


sys.settrace(_trace)
threading.settrace(_trace)
