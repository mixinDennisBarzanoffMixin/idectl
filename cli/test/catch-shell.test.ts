import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const cli = path.resolve(import.meta.dir, "../src/cli.ts")
const cwd = path.resolve(import.meta.dir, "../../example")

test("shell catch reads both function and script variables and leaves the command running", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl bash "))
  try {
    const file = path.join(dir, "run.sh")
    fs.writeFileSync(file, '#!/bin/sh\nset -eu\nwork() {\n  local count=$1\n  printf "work %s\\n" "$count"\n}\nwork 7\nprintf "done\\n"\n', { mode: 0o700 })
    const child = Bun.spawn(["bun", cli, "catch", `${file}:5`, `${file}:8`, "--expr", "count", "--", file], { cwd, stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code).toBe(0)
    expect(out).toContain("run.sh:5 in bash")
    expect(out).toContain("count = 7")
    expect(out).toContain("run.sh:8 in bash")
    expect(err).toContain("work 7\ndone")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}, 5_000)

test("a missed shell line fails even if the script finishes successfully", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-shell-"))
  try {
    const file = path.join(dir, "run.sh")
    fs.writeFileSync(file, '#!/bin/bash\nif false; then\n  echo missed\nfi\necho done\n', { mode: 0o700 })
    const child = Bun.spawn(["bun", cli, "catch", `${file}:3`, `${file}:5`, "--", file], { cwd, stdout: "pipe", stderr: "ignore" })
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()])
    expect(code).toBe(1)
    expect(out).toContain("never hit:")
    expect(out).toContain("run.sh:5 in bash")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}, 5_000)
