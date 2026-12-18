import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const cli = path.resolve(import.meta.dir, "../src/cli.ts")
const cwd = path.resolve(import.meta.dir, "../../example")

async function run(source: string, lines: number[], args: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-python-"))
  try {
    const file = path.join(dir, "run.py")
    fs.writeFileSync(file, source)
    const child = Bun.spawn(["bun", cli, "catch", ...lines.map((line) => `${file}:${line}`), "--expr", "count", "--expr", "password", "--timeout", "3", "--", "python3", ...args, file], { cwd, stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code, out, err }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test("host Python catches two lines, reads locals, redacts secrets and lets the script finish", async () => {
  const result = await run('def work():\n    count = 7\n    password = "private-test-value"\n    print(count)\n    count += 1\n    print(count)\nwork()\n', [4, 6])
  expect(result.code).toBe(0)
  expect(result.out).toContain("run.py:4 in work")
  expect(result.out).toContain("run.py:6 in work")
  expect(result.out).toContain("count = 7")
  expect(result.out).toContain("count = 8")
  expect(result.out).toContain("password = <redacted>")
  expect(result.out + result.err).not.toContain("private-test-value")
  expect(result.out).toContain("command exit 0")
}, 5000)

test("an unreached host Python line fails even when the script exits successfully", async () => {
  const result = await run('if False:\n    print("missed")\nprint("done")\n', [2])
  expect(result.code).toBe(1)
  expect(result.out).toContain("never hit:")
  expect(result.out).not.toContain("HIT ")
}, 5000)

test("Python without site initialization fails clearly instead of certifying a hit", async () => {
  const result = await run('count = 7\nprint(count)\n', [2], ["-S"])
  expect(result.code).toBe(1)
  expect(result.out).toContain("must load sitecustomize")
}, 5000)

test("a Python failure after a hit still fails the command", async () => {
  const result = await run('count = 7\nraise RuntimeError("failed")\n', [2])
  expect(result.code).toBe(1)
  expect(result.out).toContain("HIT ")
  expect(result.out).toContain("command exit 1")
}, 5000)

test("timeout stops a Python subprocess tree instead of waiting for inherited pipes", async () => {
  const result = await run('import subprocess\ncount = 7\nsubprocess.run(["python3", "-c", "import time; time.sleep(30)"])\n', [3])
  expect(result.code).toBe(1)
  expect(result.out).toContain("HIT ")
  expect(result.out).toContain("command timed out")
}, 5000)
