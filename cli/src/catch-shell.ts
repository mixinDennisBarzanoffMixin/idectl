import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { root } from "./core"
import { spawn, type Trigger } from "./catch-trigger"

const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"

export async function shell(opts: { specs: string[]; exprs: string[]; match?: string; timeout: number; cmd: string[]; trigger?: Trigger }) {
  const points = opts.specs.map((spec) => {
    const parts = /^(.+):(\d+)$/.exec(spec)
    if (!parts) throw new Error(`${spec} is not FILE:LINE`)
    const file = path.resolve(root, parts[1])
    const line = Number(parts[2])
    if (!fs.statSync(file).isFile() || line < 1 || line > fs.readFileSync(file, "utf8").split("\n").length) throw new Error(`no source line at ${spec}`)
    return { file, line }
  })
  // Read variable names only. Evaluating Bash expressions could change the debugged script.
  const exprs = opts.exprs.map((expr) => expr.replace(/^\$/, "")).filter((name) => /^(?:[A-Za-z_]\w*|\d+|\?)$/.test(name) && !name.startsWith("__idectl_"))
  if (!opts.trigger && exprs.length !== opts.exprs.length) throw new Error("shell --expr expects a variable name, positional parameter or $?")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-shell-"))
  try {
    const env = path.join(dir, "env")
    const previous = process.env.BASH_ENV
    fs.writeFileSync(env, [
      previous && `source ${quote(previous)}`,
      `__idectl_dir=${quote(dir)}`,
      `__idectl_files=(${points.map((point) => quote(point.file)).join(" ")})`,
      `__idectl_lines=(${points.map((point) => point.line).join(" ")})`,
      `__idectl_exprs=(${exprs.map(quote).join(" ")})`,
      `__idectl_match=${quote(opts.match || "")}`,
      `source ${quote(path.join(import.meta.dir, "catch-shell.sh"))}`,
    ].filter(Boolean).join("\n"), { mode: 0o600 })
    const child = opts.trigger ? await opts.trigger({ BASH_ENV: env }) : spawn(opts.cmd, { BASH_ENV: env }, true)
    const timer = AbortSignal.timeout(opts.timeout * 1000)
    const status = await Promise.race([child.exited, new Promise<"timeout">((resolve) => timer.addEventListener("abort", () => resolve("timeout"), { once: true }))])
    if (status === "timeout") child.kill()
    const rows = points.map((point, index) => {
      const file = path.join(dir, String(index))
      const where = `${path.relative(root, point.file)}:${point.line}`
      if (!fs.existsSync(file)) return { ok: false, text: `never hit: ${where} (command ${status}); use bash for the script owning this line` }
      return { ok: true, text: `HIT ${where} in bash\nexpressions:\n${fs.readFileSync(file, "utf8").trimEnd()}\nresumed; command ${status === "timeout" ? "timed out" : `exit ${status}`}` }
    })
    return { ok: status === 0 && rows.every((row) => row.ok), text: rows.map((row) => row.text).join("\n") }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
