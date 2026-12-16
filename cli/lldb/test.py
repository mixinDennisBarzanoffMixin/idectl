"""Run inside LLDB by test.sh: stops the fixture on its STOP lines and prints every local as catch would read it."""
import glob
import os
import sys

import lldb

sys.path.insert(0, os.path.dirname(__file__))
import catch


def say(text):
    os.write(1, (text + "\n").encode())

here = os.path.dirname(os.path.abspath(__file__))
dbg = lldb.debugger
dbg.SetAsync(False)
target = dbg.CreateTarget(os.path.join(here, "fixture/target/debug/values"))
lookup = os.environ.get("LOOKUP") or glob.glob(os.path.expanduser("~/.rustup/toolchains/*/lib/rustlib/etc/lldb_lookup.py"))[0]
for text in catch.formatters(0, [lookup]):
    dbg.HandleCommand(text)
for marker in ("STOP main", "STOP"):
    line = next(i + 1 for i, text in enumerate(open(os.path.join(here, "fixture/src/main.rs"))) if text.rstrip().endswith("// " + marker))
    target.BreakpointCreateByLocation("main.rs", line)
def dump(v, depth, pad=""):
    say("%s%s : %s = %s" % (pad, v.GetName(), (v.GetTypeName() or "")[:70], v.GetValue() or v.GetSummary() or ""))
    if depth:
        for i in range(min(v.GetNumChildren(), 6)):
            dump(v.GetChildAtIndex(i), depth - 1, pad + "  ")


process = target.LaunchSimple(None, None, os.getcwd())
reader = catch.Reader(3, 8, 160)
# What each local of the fixture must read as: text where the type is text, entries where it is a collection.
want = {
    "owned": '"user_owned"', "slice": '"user_slice"', "boxed": '"user_boxed"', "arc": '"user_arc"', "rc": '"user_rc"',
    "arcstring": '"user_arc_string"', "borrowed": '"cow_borrowed"', "cowed": '"cow_owned"', "bytes": '"user_bytes"',
    "binary": "0x00ff1020 (4 bytes)", "vecu8": '"user_vecu8"', "path": '"/tmp/a/b"',
    "uuid": "67e55044-10b1-426f-9247-bb680e5fe0c8", "utc": "2026-12-16T10:20:30Z", "naive": "2026-12-16",
    "odt": "2026-12-16T22:14:35Z", "dur": "1.5s",
    "json": '{"inner": {"ok": true}, "list": [1, "two", null], "n": 3, "name": "x"}', "jstr": '"json_string"',
    "bmap": '{"k": Some("v"), "z": None}', "set": '{"s1"}', "bset": "{1, 2, 3}",
    "some": 'Some("some_text")', "none": "None", "ok": "Ok(7)", "err": 'Err("failed")',
    "unit": "Unit", "pair": 'Pair(4, "four")', "named": 'Named{a: 1, b: Some("b")}',
    "principal": '{kind: User, id: "user_01ABC"}', "wrapped": 'Wrapped("user_wrapped")', "tuple": '(1, "t")',
    "list": '["one", "two"]', "caps": 'Some(["read", "write"])', "ids": '["id_a", "id_b"]', "kind": "Machine", "empty": '"\u00e9"', "role": 'Some("viewer")',
}
failed = 0
for _ in range(2):
    frame = process.GetSelectedThread().GetFrameAtIndex(0)
    say("== %s" % frame.GetFunctionName())
    for v in frame.GetVariables(True, True, False, True):
        if os.environ.get('DUMP') == v.GetName():
            say('--synthetic'); dump(v, int(os.environ.get('DEPTH', '3'))); say('--raw'); dump(v.GetNonSyntheticValue(), int(os.environ.get('DEPTH', '3')))
        got = reader.show(v)
        say("%s: %s = %s" % (v.GetName(), v.GetTypeName()[:60], got))
        if v.GetName() in want and got != want[v.GetName()] and not got.startswith("&") and v.GetName() != "map":
            say("FAIL %s: wanted %s" % (v.GetName(), want[v.GetName()]))
            failed += 1
    process.Continue()
say('FAIL' if failed else 'values ok')
os._exit(0)
