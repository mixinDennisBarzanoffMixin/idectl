import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { root } from "./core"
import { spawn } from "./catch-trigger"
import type { WebOptions } from "./catch-web"

type Hit = {
  function: string
  stack: string[]
  locals: { name: string; type: string; value: string }[]
  exprs: { expr: string; value: string }[]
  text: string
}

/** Host Python inherits a one-shot trace hook through its normal site initialization. */
export async function host(opts: WebOptions) {
  const points = opts.specs.map((spec) => {
    const match = /^(.+):([1-9]\d*)$/.exec(spec)
    if (!match) throw new Error(`${spec} is not FILE:LINE`)
    const file = fs.realpathSync(path.resolve(root, match[1]))
    const line = Number(match[2])
    if (line > fs.readFileSync(file, "utf8").split("\n").length) throw new Error(`no source line at ${spec}`)
    return { file, line }
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-python-"))
  const hits = new Map<number, Hit>()
  try {
    fs.copyFileSync(path.join(import.meta.dir, "catch-host-py.py"), path.join(dir, "sitecustomize.py"))
    fs.writeFileSync(path.join(dir, "ask.json"), JSON.stringify({ points, exprs: opts.exprs, match: opts.match, depth: opts.depth }), { mode: 0o600 })
    const env = { PYTHONPATH: [dir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) }
    const child = opts.trigger ? await opts.trigger(env) : spawn(opts.cmd, env, false, true)
    const read = () => points.forEach((point, index) => {
      if (hits.has(index)) return
      const file = path.join(dir, `${index}.hit`)
      if (!fs.existsSync(file)) return
      const hit = JSON.parse(fs.readFileSync(file, "utf8")) as Hit
      hits.set(index, hit)
      fs.writeFileSync(path.join(dir, `${index}.resume`), "")
    })
    const end = Date.now() + opts.timeout * 1000
    const state = { done: false, code: 0 }
    void child.exited.then((code) => { state.done = true; state.code = code })
    while (!state.done && Date.now() < end) {
      read()
      await Bun.sleep(10)
    }
    read()
    const expired = !state.done
    if (expired) child.kill()
    await child.exited
    const rows = points.map((point, index) => {
      const where = `${path.relative(root, point.file)}:${point.line}`
      const hit = hits.get(index)
      if (!hit) return { ok: false, text: `never hit: ${where}; host Python must load sitecustomize (no -S or isolated mode); command ${expired ? "timed out" : `exit ${state.code}`}` }
      return {
        ok: true,
        text: [
          `HIT ${where} in ${hit.function}`,
          `  ${hit.text}`,
          "stack:", ...hit.stack.map((row, index) => `  #${index} ${row}`),
          "locals:", ...hit.locals.map((row) => `  ${row.name}: ${row.type} = ${row.value}`),
          "expressions:", ...hit.exprs.map((row) => `  ${row.expr} = ${row.value}`),
          `resumed; command ${expired ? "timed out" : `exit ${state.code}`}`,
        ].join("\n"),
      }
    })
    return { ok: !expired && state.code === 0 && rows.every((row) => row.ok), text: rows.map((row) => row.text).join("\n") }
  } finally {
    // Also release a child if reporting failed or this process was interrupted.
    points.forEach((_, index) => fs.writeFileSync(path.join(dir, `${index}.resume`), ""))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
