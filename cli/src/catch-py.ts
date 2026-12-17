import fs from "node:fs"
import path from "node:path"
import { root, command } from "./core"
import { cfg } from "./config"
import { Refusal, type WebOptions } from "./catch-web"

/**
 * `catch FILE.py:LINE -- COMMAND` for the AI's Python (the Veritly SDK running in the runner's sandbox pods).
 *
 * A sandbox is a gVisor pod with no network but the runner's own connection, so nothing can attach to it. Instead the runner,
 * which the local chart starts with `catch` on, reads the asks this command leaves in the checkout's `.veritly/ide/catch`
 * directory and hands them to the next sandbox runs; the sandbox's Python traces only the asked file, reads the frame on
 * the line like a debugger would and carries the values back in the run's final frame, which the runner appends to
 * `ID.out`. Nothing is paused for longer than reading takes, and production values never turn it on.
 */
type Row = { name: string; type: string; value: string }
type Hit = { function: string; stack: string[]; locals: Row[]; more: number; exprs: { expr: string; value: string }[]; line: number; text: string; error?: string }
type Out = { hit?: Hit; strays?: number; failed?: string; landed?: number }

const round = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/** Where a repository file lives in the sandbox: the SDK is written under the sandbox's root, `sandbox/agent.py` as `agent.py`. */
function inside(file: string) {
  const cfgp = cfg.python
  if (!cfgp) throw new Refusal("config", "idectl.json has no python section")
  const base = path.join(root, cfgp.root)
  const rel = path.relative(base, file)
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Refusal("service", `${path.relative(root, file)} is not under ${cfgp.root}, the Python the runner sends to its sandboxes`)
  const prefix = Object.keys(cfgp.remap).find((from) => rel.startsWith(from))
  return path.posix.join(cfgp.sandbox, prefix === undefined ? rel : `${cfgp.remap[prefix]}${rel.slice(prefix.length)}`)
}

export async function run(opts: WebOptions) {
  const clock = Date.now()
  const log = (text: string) => void Bun.write(Bun.stderr, `[+${round(Date.now() - clock)}] ${text}\n`)
  if (cfg.adapter.type !== "kubernetes") throw new Error("catch needs the kubernetes environment adapter")
  if (!cfg.python) throw new Refusal("config", "idectl.json has no python section")
  if (!opts.cmd.length) throw new Error("catch needs the command that makes the line run: catch FILE:LINE -- COMMAND ...")
  const points = (opts.throw ? [] : opts.specs).map((spec) => {
    const match = /^(.+):(\d+)$/.exec(spec)
    if (!match) throw new Error(`${spec} is not FILE:LINE`)
    return { file: path.resolve(root, match[1]), line: Number(match[2]) }
  })
  if (!opts.throw && points.length !== 1) throw new Error("a catch takes one FILE:LINE")
  const point = points[0] ?? { file: root, line: 0 }
  const configured = await command(["kubectl", "-n", cfg.adapter.namespace, "get", "configmap", "veritly-runner", "-o", "jsonpath={.data.runner\\.json}"], root, 8000)
  if (!/"catch":\s*true/.test(configured)) throw new Refusal("not enabled", "the runner was not started with the local values' catch switch: run bun run local:k8s:env-sync")
  const dir = path.join(cfg.state, "catch")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const id = `py${crypto.randomUUID().slice(0, 8)}`
  const out = path.join(dir, `${id}.out`)
  const ask = path.join(dir, `${id}.ask.json`)
  fs.writeFileSync(ask, JSON.stringify({ id, file: opts.throw ? "" : inside(point.file), line: point.line, exprs: opts.exprs, match: opts.match, throw: opts.throw === true, depth: opts.depth }), { mode: 0o644 })
  const seen = { hit: undefined as Hit | undefined, strays: 0, runs: 0, landed: 0, failed: undefined as string | undefined }
  const poll = () => {
    if (!fs.existsSync(out)) return
    const rows = fs.readFileSync(out, "utf8").split("\n").filter(Boolean).map((row) => JSON.parse(row) as Out)
    seen.runs = rows.length
    seen.strays = rows.reduce((sum, row) => sum + (row.strays ?? 0), 0)
    seen.hit = rows.find((row) => row.hit)?.hit
    seen.landed = rows.find((row) => row.landed)?.landed ?? 0
    seen.failed = rows.find((row) => row.failed)?.failed
  }
  const output = { text: "" }
  const decoder = new TextDecoder()
  try {
    log(`breakpoint armed: ask ${id} left for the runner (${opts.throw ? "first exception" : `${inside(point.file)}:${point.line}`}); running: ${opts.cmd.join(" ")}`)
    const argv = opts.cmd.length === 1 && /\s/.test(opts.cmd[0]) ? ["sh", "-c", opts.cmd[0]] : opts.cmd
    const child = Bun.spawn(argv, { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...(globalThis.process.env as Record<string, string>), IDECTL_SERVICE: "python" } })
    const keep = async (stream: ReadableStream<Uint8Array>) => {
      for await (const part of stream) output.text = (output.text + decoder.decode(part)).slice(-4000)
    }
    void keep(child.stdout)
    void keep(child.stderr)
    const finished = child.exited.then(() => true)
    const until = Date.now() + opts.timeout * 1000
    // The run's final frame writes the row; after the command ends, the last run may still be reporting.
    const ended = { at: 0 }
    while (Date.now() < until && !seen.hit && !seen.failed) {
      poll()
      if (!ended.at && (await Promise.race([finished, Bun.sleep(100).then(() => false)]))) ended.at = Date.now()
      if (ended.at && Date.now() - ended.at > 4000) break
    }
    poll()
    if (seen.hit) log("stopped on the line")
    const took = await Promise.race([child.exited, Bun.sleep(seen.hit ? 5000 : 0).then(() => "running" as const)])
    if (took === "running") child.kill()
    return { point, seen, took, clock, output: output.text, id }
  } finally {
    fs.rmSync(ask, { force: true })
    fs.rmSync(out, { force: true })
  }
}

/**
 * The sandbox resolves the asked line in its own copy of the file, and a sandbox that was warm before an edit has the
 * file from before it: the same number is then other code. Says so, unless the line it stopped on is the checkout's.
 */
function stale(file: string, line: number, ran: string) {
  const here = fs.readFileSync(file, "utf8").split("\n")[line - 1]?.trim()
  if (here === ran) return
  const name = `${path.relative(root, file)}:${line}`
  return `catch: not a hit. ${name} is ${here === undefined ? "past the end of the file" : `\`${here}\``} here and \`${ran}\` in the sandbox that ran: it got the file before your last edit. Wait a few seconds and run the command again.`
}

export function report(res: Awaited<ReturnType<typeof run>>) {
  const where = res.point.line === 0 ? "an uncaught exception" : `${path.relative(root, res.point.file)}:${res.point.line}`
  const elapsed = round(Date.now() - res.clock)
  const status = res.took === "running" ? "still running (stopped by catch)" : `exit ${String(res.took)}`
  if (res.seen.failed) return { ok: false, text: `catch: ${res.seen.failed}` }
  const old = res.seen.hit && res.point.line !== 0 ? stale(res.point.file, res.seen.landed || res.seen.hit.line, res.seen.hit.text) : undefined
  if (old) return { ok: false, text: old }
  if (res.seen.hit) {
    const hit = res.seen.hit
    const head = res.point.line === 0 ? `THROWN ${hit.error || "an exception"} in ${hit.function} after ${elapsed}` : `HIT ${path.relative(root, res.point.file)}:${res.seen.landed || hit.line} in ${hit.function} after ${elapsed}`
    const lines = [head]
    if (hit.text) lines.push(`  ${hit.text}`)
    lines.push("stack:", ...hit.stack.map((row, index) => `  #${index} ${row}`), "locals:", ...hit.locals.map((row) => `  ${row.name}: ${row.type} = ${row.value}`))
    if (hit.more) lines.push(`  … ${hit.more} more`)
    if (hit.exprs.length) lines.push("expressions:", ...hit.exprs.map((row) => `  ${row.expr} = ${row.value}`))
    lines.push(`resumed; command ${status}`)
    return { ok: true, text: lines.join("\n") }
  }
  if (!res.seen.runs) return { ok: false, text: `never hit: the command finished (${status}) without the runner starting a Python run for the ask (the command made no python call, or it reached another runner). Output tail:\n${res.output.trim().split("\n").slice(-6).join("\n")}` }
  return { ok: false, text: `never hit: ${res.seen.strays ? `the line ran ${res.seen.strays} time${res.seen.strays === 1 ? "" : "s"} for other work, none carrying the --match text; ` : ""}${res.seen.runs} Python run${res.seen.runs === 1 ? "" : "s"} finished (${status}) and ${where} did not run. Output tail:\n${res.output.trim().split("\n").slice(-6).join("\n")}` }
}
