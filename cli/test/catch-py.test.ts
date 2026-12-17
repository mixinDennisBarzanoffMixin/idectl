import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { report } from "../src/catch-py"

// A warm sandbox got its copy of the file before four lines were added above the target.
const now = ["def run():", "    # one", "    # two", "    # three", "    # four", "    reset()", "    out = None", "    a = 1", "    b = 2", "    simplefilter()", ""]
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "catch-py-")), "run.py")
fs.writeFileSync(file, now.join("\n"))
const result = (line: number, text: string) => ({
  point: { file, line },
  seen: { hit: { function: "run", stack: [], locals: [], more: 0, exprs: [], line, text }, strays: 0, runs: 1, landed: line, failed: undefined },
  took: 0,
  clock: Date.now(),
  output: "",
  id: "py00000000",
})

test("a stop in a copy of the file from before an edit is not reported as a hit on that line", () => {
  const out = report(result(6, "simplefilter()"))
  expect(out.ok).toBe(false)
  expect(out.text).not.toContain("HIT ")
  expect(out.text).toContain("is `reset()` here and `simplefilter()` in the sandbox that ran")
  expect(out.text).toContain("run the command again")
})

test("a stop on the checkout's own line is a hit", () => {
  const out = report(result(6, "reset()"))
  expect(out.ok).toBe(true)
  expect(out.text).toContain("run.py:6 in run")
})

test("a line that is past the end of the checkout's file is not a hit either", () => {
  const out = report(result(40, "simplefilter()"))
  expect(out.ok).toBe(false)
})
