import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { root } from "./core"
import { cfg } from "./config"
import { decode, generated, inline, original, type SourceMap } from "./sourcemap"

/**
 * `catch FILE.ts:LINE -- COMMAND` for browser code: stop the running page on one line, read it, let it go.
 *
 * The page is whatever is already open: the desktop shell's own debug bridge (`frontend.bridge`) or any Chrome DevTools
 * Protocol endpoint (`--cdp http://127.0.0.1:PORT`, a debug browser or a Node inspector). Nothing is launched. The line
 * is found through the source map the dev server sent with the module, so FILE:LINE is the source line.
 */
type Event = { method: string; params: any }
type Link = { urls: Map<string, string>; send(method: string, params?: object): Promise<any>; on(fn: (event: Event) => void): void; close(): void; early: Event[]; label: string }
type Remote = { type: string; subtype?: string; className?: string; value?: unknown; unserializableValue?: string; description?: string; objectId?: string }
type Prop = { name: string; value?: Remote; enumerable?: boolean }
type Row = { name: string; type: string; value: string }
type Frame = { callFrameId: string; functionName: string; url: string; location: { scriptId: string; lineNumber: number; columnNumber: number }; scopeChain: { type: string; object: Remote }[] }
type Hit = { error?: string; function: string; stack: string[]; locals: Row[]; more: number; exprs: { expr: string; value: string }[]; line: number; text: string }

export class Refusal extends Error {
  constructor(readonly kind: string, message: string) {
    super(message)
  }
}

export type WebOptions = { throw?: boolean; specs: string[]; exprs: string[]; match?: string; cdp?: string; target?: string; script?: string; when?: string; timeout: number; depth: number; cmd: string[] }

const secret = /(token|password|passwd|credential|cookie|secret|api[-_]?key|session[-_]?id|authorization|bearer)/i
const credential = /(eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*|\bBearer\s+\S{8,}|[A-Za-z0-9+/_=]{40,})/
const hidden = "<redacted>"
const round = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const cut = (text: string, size: number) => (text.length > size ? `${text.slice(0, size)}…` : text)
const home = (file: string) => (file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file)

/** The URL path the dev server serves a source file at: the app's root, a mounted app's prefix, or Vite's /@fs. */
function served(file: string) {
  const rel = path.relative(root, file)
  const front = cfg.frontend
  const mounts = [...(front ? [{ project: front.project, path: "" }] : []), ...(front?.mounts ?? [])]
  const mount = mounts.find((item) => rel.startsWith(`${item.project}${path.sep}`))
  return mount ? `${mount.path}/${rel.slice(mount.project.length + 1)}` : `/@fs/workspace/${rel}`
}

function escape(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
}

async function lines(body: ReadableStream<Uint8Array>, each: (row: any) => void) {
  const decoder = new TextDecoder()
  const buffer = { text: "" }
  for await (const part of body) {
    buffer.text += decoder.decode(part)
    const rows = buffer.text.split("\n")
    buffer.text = rows.pop() || ""
    rows.filter(Boolean).forEach((row) => each(JSON.parse(row)))
  }
}

/** The desktop shell's bridge: commands are POSTs, events one long response of JSON lines. */
async function bridge(file: string, target: string | undefined, scripts: RegExp): Promise<Link> {
  if (!fs.existsSync(file)) throw new Refusal("unreachable", `${file} does not exist: the desktop app is not running with its debug bridge`)
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as { url: string; token: string }
  const post = (body: object, signal?: AbortSignal) =>
    fetch(meta.url, { method: "POST", headers: { authorization: `Bearer ${meta.token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal })
  const abort = new AbortController()
  const res = await post({ action: "events", scripts: scripts.source, ...(target && { target }) }, abort.signal).catch((err: unknown) => {
    throw new Refusal("unreachable", `the desktop debug bridge at ${meta.url} did not answer: ${err instanceof Error ? err.message : String(err)}`)
  })
  if (!res.ok || !res.body) throw new Refusal("unreachable", `the desktop debug bridge refused the debugger: ${(await res.text()).slice(0, 200)}`)
  const early: Event[] = []
  const urls = new Map<string, string>()
  const listeners: ((event: Event) => void)[] = []
  const state = { ready: undefined as undefined | (() => void), failed: undefined as undefined | string }
  const ready = new Promise<void>((resolve) => (state.ready = resolve))
  void lines(res.body, (row) => {
    if (row.ready) return state.ready?.()
    if (row.failed) {
      state.failed = String(row.failed)
      return state.ready?.()
    }
    if (row.method === undefined) return
    if (row.method === "Debugger.scriptParsed") {
      urls.set(row.params.scriptId, row.params.url)
      if (!scripts.test(row.params.url)) return
    }
    if (listeners.length) listeners.forEach((fn) => fn(row))
    else early.push(row)
  }).catch(() => undefined)
  await Promise.race([ready, Bun.sleep(10_000)])
  if (state.failed) throw new Refusal("unreachable", `the page's debugger did not start: ${state.failed}`)
  return {
    early,
    urls,
    label: `desktop bridge ${meta.url}`,
    on: (fn) => listeners.push(fn),
    async send(method, params = {}) {
      const answer = (await (await post({ action: "call", method, params, ...(target && { target }) })).json()) as { ok?: boolean; value?: unknown; error?: string }
      if (!answer.ok) throw new Error(`${method}: ${answer.error}`)
      return answer.value
    },
    close: () => abort.abort(),
  }
}

/** Any DevTools-protocol endpoint: Chrome's remote debugging port, or a Node/Bun inspector. */
async function socket(endpoint: string, target: string | undefined, scripts: RegExp): Promise<Link> {
  const base = endpoint.replace(/\/$/, "")
  const list = (await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(3000) }).then((res) => res.json(), (err: unknown) => {
    throw new Refusal("unreachable", `${base} did not answer: ${err instanceof Error ? err.message : String(err)}`)
  })) as { type: string; url: string; title: string; webSocketDebuggerUrl?: string }[]
  const page = list.find((row) => row.webSocketDebuggerUrl && (target ? `${row.url} ${row.title}`.includes(target) : row.type === "page" || row.type === "node"))
  if (!page?.webSocketDebuggerUrl) throw new Refusal("unreachable", `${base} has no page${target ? ` matching ${target}` : ""} to debug (${list.map((row) => row.url).join(", ") || "none open"})`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Refusal("unreachable", `${page.webSocketDebuggerUrl} refused the connection; another debugger may be attached`))
  })
  const early: Event[] = []
  const listeners: ((event: Event) => void)[] = []
  const urls = new Map<string, string>()
  const pending = new Map<number, { ok: (value: any) => void; fail: (err: Error) => void }>()
  const next = { id: 0 }
  ws.onmessage = (message) => {
    const row = JSON.parse(String(message.data))
    if (row.id !== undefined) {
      const wait = pending.get(row.id)
      pending.delete(row.id)
      return row.error ? wait?.fail(new Error(row.error.message)) : wait?.ok(row.result)
    }
    if (row.method === "Debugger.scriptParsed") {
      urls.set(row.params.scriptId, row.params.url)
      if (!scripts.test(row.params.url)) return
    }
    if (listeners.length) listeners.forEach((fn) => fn(row))
    else early.push(row)
  }
  const send = (method: string, params: object = {}) =>
    new Promise<any>((ok, fail) => {
      const id = ++next.id
      pending.set(id, { ok, fail })
      ws.send(JSON.stringify({ id, method, params }))
    })
  await send("Debugger.disable").catch(() => undefined)
  await send("Debugger.enable")
  return { early, urls, label: page.url, on: (fn) => listeners.push(fn), send, close: () => ws.close() }
}

async function props(link: Link, id: string) {
  const out = (await link.send("Runtime.getProperties", { objectId: id, ownProperties: true })) as { result: Prop[] }
  return out.result.filter((row) => row.enumerable && row.value && row.name !== "__proto__")
}

/** A value as text: primitives whole, objects to `depth` levels, at most 8 children each and a budget of protocol calls. */
async function render(link: Link, item: Remote, depth: number, budget: { left: number }): Promise<string> {
  if (item.subtype === "null") return "null"
  if (item.type === "string") return JSON.stringify(cut(String(item.value), 160))
  if (item.type === "undefined") return "undefined"
  if (item.type === "number" || item.type === "boolean") return String(item.unserializableValue ?? item.value)
  // A function's source is noise in a list of values: its name says what it is.
  if (item.type === "function") return `ƒ ${/^(?:async\s+)?(?:function\s*\*?\s*)?([\w$]+)\s*\(/.exec(item.description ?? "")?.[1] ?? ""}`.trimEnd()
  if (item.type !== "object" || !item.objectId || depth <= 0 || budget.left <= 0) return cut((item.description ?? item.type).split("\n")[0], 120)
  budget.left--
  const rows = await props(link, item.objectId).catch(() => [])
  const array = item.subtype === "array"
  const shown = await Promise.all(rows.filter((row) => !array || row.name !== "length").slice(0, 8).map(async (row) => `${array ? "" : `${row.name}: `}${secret.test(row.name) ? hidden : await render(link, row.value!, depth - 1, budget)}`))
  const more = rows.length - 8 > 0 ? `, … ${rows.length - 8} more` : ""
  return array ? `[${shown.join(", ")}${more}]` : `${item.className && item.className !== "Object" ? `${item.className} ` : ""}{${shown.join(", ")}${more}}`
}

const kind = (item: Remote) => item.subtype || item.className || item.type
const clean = (text: string) => (credential.test(text) ? hidden : text)

/** A script's source map: inline in the module (Vite), or the file or URL the script names (a bundle's linked map). */
async function load(link: Link, script: { scriptId: string; url: string; sourceMapURL?: string }) {
  const named = script.sourceMapURL
  const base = script.url || "file:///"
  const text = !named || named.startsWith("data:")
    ? undefined
    : await (async () => {
        const at = new URL(named, base)
        return at.protocol === "file:" ? fs.readFileSync(at, "utf8") : await (await fetch(at)).text()
      })()
  if (text) return { map: JSON.parse(text) as SourceMap, at: new URL(named!, base) }
  const code = ((await link.send("Debugger.getScriptSource", { scriptId: script.scriptId })) as { scriptSource: string }).scriptSource
  const map = inline(code)
  return map ? { map, at: new URL(base) } : undefined
}

/** Which of a map's sources is FILE: the same path when the map says where its sources are, else the same file name. */
function which(map: SourceMap, at: URL, file: string) {
  const exact = map.sources.findIndex((row) => {
    try {
      const url = new URL(row, at)
      return url.protocol === "file:" && path.resolve(decodeURIComponent(url.pathname)) === file
    } catch {
      return false
    }
  })
  return exact >= 0 ? exact : map.sources.findIndex((row) => path.basename(row) === path.basename(file))
}

/** The source maps of the scripts a stack passes through; the wanted script's own entry is already known. */
function mapper(link: Link, known: Map<string, { scriptId: string; url: string; sourceMapURL?: string }>) {
  const made = new Map<string, Promise<{ map: SourceMap; at: URL; rows: ReturnType<typeof decode> } | undefined>>()
  return (scriptId: string) => {
    const have = made.get(scriptId)
    if (have) return have
    const next = load(link, known.get(scriptId) ?? { scriptId, url: link.urls.get(scriptId) ?? "" }).then((got) => (got ? { ...got, rows: decode(got.map) } : undefined), () => undefined)
    made.set(scriptId, next)
    return next
  }
}

async function read(link: Link, params: { callFrames: Frame[] }, opts: WebOptions, maps: ReturnType<typeof mapper>): Promise<Hit> {
  const top = params.callFrames[0]
  const budget = { left: 60 }
  const name = (frame: Frame) => frame.functionName || "(anonymous)"
  const where = async (frame: Frame) => {
    // Code the page evaluated from outside (a console, a test driver) has no URL.
    const raw = link.urls.get(frame.location.scriptId) || frame.url
    const url = raw ? new URL(raw).pathname : "(evaluated code)"
    const got = await maps(frame.location.scriptId)
    const at = got && original(got.rows, frame.location.lineNumber, frame.location.columnNumber)
    // A source inside the checkout is named by its path there; otherwise by the URL the page served it at.
    const own = (() => {
      if (!got || !at) return undefined
      try {
        const found = new URL(got.map.sources[at.source], got.at)
        const file = decodeURIComponent(found.pathname)
        return found.protocol === "file:" && file.startsWith(`${root}/`) ? path.relative(root, file) : undefined
      } catch {
        return undefined
      }
    })()
    return { text: `${name(frame)}  ${own ?? url}:${at ? at.line : `${frame.location.lineNumber + 1} (generated)`}`, line: at?.line, source: at && got ? got.map.sourcesContent?.[at.source] : undefined }
  }
  const frames = await Promise.all(params.callFrames.slice(0, 8).map(where))
  const scopes = top.scopeChain.filter((row) => ["local", "block", "catch", "closure", "with"].includes(row.type) && row.object.objectId).slice(0, 4)
  const found = await Promise.all(scopes.map((row) => props(link, row.object.objectId!).catch(() => [])))
  const all = found.flat()
  const locals = await Promise.all(all.slice(0, 30).map(async (row) => ({ name: row.name, type: kind(row.value!), value: secret.test(row.name) ? hidden : clean(await render(link, row.value!, opts.depth, budget)) })))
  const exprs = await Promise.all(opts.exprs.map(async (expr) => {
    const out = await link.send("Debugger.evaluateOnCallFrame", { callFrameId: top.callFrameId, expression: expr, silent: true }).catch((err: Error) => ({ exceptionDetails: { text: err.message } }))
    if (out.exceptionDetails) return { expr, value: `error: ${out.exceptionDetails.exception?.description?.split("\n")[0] ?? out.exceptionDetails.text}` }
    return { expr, value: secret.test(expr) ? hidden : clean(await render(link, out.result, opts.depth, budget)) }
  }))
  return { function: name(top), stack: frames.map((row) => row.text), locals, more: Math.max(0, all.length - 30), exprs, line: frames[0].line ?? top.location.lineNumber + 1, text: (frames[0].source ?? "").split("\n")[(frames[0].line ?? 1) - 1]?.trim() ?? "" }
}

export async function run(opts: WebOptions) {
  const clock = Date.now()
  const log = (text: string) => void Bun.write(Bun.stderr, `[+${round(Date.now() - clock)}] ${text}\n`)
  if (!opts.cmd.length) throw new Error("catch needs the command that makes the line run: catch FILE:LINE -- COMMAND ...")
  const points = (opts.throw ? [] : opts.specs).map((spec) => {
    const match = /^(.+):(\d+)$/.exec(spec)
    if (!match) throw new Error(`${spec} is not FILE:LINE`)
    return { file: path.resolve(root, match[1]), line: Number(match[2]) }
  })
  if (!opts.throw && points.length !== 1) throw new Error("a browser catch takes one FILE:LINE")
  const point = points[0] ?? { file: root, line: 0 }
  const pattern = opts.throw ? /^$/ : opts.script ? new RegExp(opts.script) : new RegExp(`^https?://[^/]+${escape(served(point.file))}(\\?.*)?$`)
  const file = cfg.frontend?.bridge ? home(cfg.frontend.bridge) : undefined
  const link = await (opts.cdp ? socket(opts.cdp, opts.target, pattern) : file ? bridge(file, opts.target, pattern) : Promise.reject(new Refusal("unreachable", "no page to attach to: pass --cdp http://127.0.0.1:PORT, or set frontend.bridge in idectl.json")))
  const state = { hit: undefined as Hit | undefined, strays: 0, ids: [] as string[], paused: undefined as ((hit: Hit) => void) | undefined, command: undefined as ReturnType<typeof Bun.spawn> | undefined, output: "", landed: 0, trail: [] as string[] }
  const maps = mapper(link, new Map(link.early.filter((row) => row.method === "Debugger.scriptParsed").map((row) => [row.params.scriptId as string, row.params])))
  try {
    log(`attached to ${link.label}`)
    if (opts.throw) {
      // The first exception nobody catches, or a promise rejection nobody handles: stop where it is thrown.
      await link.send("Debugger.setPauseOnExceptions", { state: "uncaught" })
      log("stopping on the first uncaught exception")
    } else {
      const parsed = link.early.filter((row) => row.method === "Debugger.scriptParsed")
      if (!parsed.length) throw new Refusal("not loaded", `${path.relative(root, point.file)} is not loaded in the page (looked for ${opts.script ? pattern.source : served(point.file)}): open the screen that uses it, then catch again`)
      // The page can hold several copies of a module (hot reloads); the newest is the one that runs.
      const script = parsed[parsed.length - 1].params as { scriptId: string; url: string; sourceMapURL?: string }
      const loaded = await load(link, script)
      if (!loaded) throw new Refusal("no source map", `${script.url} carries no source map, so ${point.line} cannot be mapped to the code the page runs`)
      const index = Math.max(0, which(loaded.map, loaded.at, point.file))
      const spot = generated(loaded.map, index, point.line)
      if (!spot) throw new Refusal("no code", `no code at ${path.relative(root, point.file)}:${point.line} or after it in the page's ${path.basename(point.file)}`)
      state.landed = spot.source
      const set = (await link.send("Debugger.setBreakpointByUrl", { urlRegex: pattern.source, lineNumber: spot.line, columnNumber: spot.column, ...(opts.when && { condition: opts.when }) })) as { breakpointId: string; locations: unknown[] }
      state.ids.push(set.breakpointId)
      if (!set.locations.length) throw new Refusal("no code", `the page's debugger found no code at ${path.relative(root, point.file)}:${point.line}`)
      if (process.env.IDECTL_TRACE) log(`generated ${spot.line}:${spot.column}; locations ${JSON.stringify(set.locations)}`)
      log(`breakpoint on source line ${spot.source}${spot.source === point.line ? "" : ` (the first line with code after ${point.line})`}`)
    }
    const done = new Promise<void>((resolve) => {
      link.on((event) => {
        state.trail.push(`[+${round(Date.now() - clock)}] event ${event.method} ${JSON.stringify(event.params).slice(0, 160)}`)
        if (event.method !== "Debugger.paused") return
        const params = event.params as { callFrames: Frame[]; hitBreakpoints?: string[] }
        const reason = (event.params as { reason?: string }).reason
        const ours = opts.throw ? reason === "exception" || reason === "promiseRejection" : state.ids.some((id) => params.hitBreakpoints?.includes(id))
        // Read it, then let go at once: a paused page is a frozen app.
        const reading = ours ? read(link, params, opts, maps).then((row) => (opts.throw ? { ...row, error: String((event.params as { data?: { description?: string } }).data?.description ?? "").split("\n").slice(0, 4).map((row) => row.trim()).join(" | ") } : row)) : Promise.resolve(undefined)
        void reading.then(async (hit) => {
          if (hit && opts.match && !JSON.stringify([hit.locals, hit.exprs]).includes(opts.match)) {
            state.strays++
            return await link.send("Debugger.resume")
          }
          await link.send("Debugger.resume")
          if (hit && !state.hit) {
            state.hit = hit
            log("stopped on the line")
            resolve()
          }
        }, async (err: unknown) => {
          log(`could not read the stop: ${err instanceof Error ? err.message : String(err)} (${link.urls.size} scripts known; frame script ${params.callFrames[0].location.scriptId} ${link.urls.get(params.callFrames[0].location.scriptId)})`)
          await link.send("Debugger.resume").catch(() => undefined)
        })
      })
    })
    const url = cfg.frontend ? (await Bun.file(cfg.env).text()).match(new RegExp(`^${cfg.frontend.url}=(.+)$`, "m"))?.[1]?.replace(/^["']|["']$/g, "") : undefined
    log(`breakpoint armed; running: ${opts.cmd.join(" ")}`)
    const argv = opts.cmd.length === 1 && /\s/.test(opts.cmd[0]) ? ["sh", "-c", opts.cmd[0]] : opts.cmd
    const env = { ...(globalThis.process.env as Record<string, string>), IDECTL_URL: url ?? "", IDECTL_SERVICE: "frontend" }
    const child = Bun.spawn(argv, { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env })
    state.command = child
    const decoder = new TextDecoder()
    const keep = async (stream: ReadableStream<Uint8Array>) => {
      for await (const part of stream) state.output = (state.output + decoder.decode(part)).slice(-4000)
    }
    void keep(child.stdout)
    void keep(child.stderr)
    const finished = child.exited.then((code) => code)
    // The line may run after the command returns (an event, a timer): wait 5 s for it, within --timeout.
    const outcome = await Promise.race([done.then(() => "hit" as const), finished.then(async () => (await Promise.race([done.then(() => "hit" as const), Bun.sleep(5000).then(() => "never" as const)]))), Bun.sleep(opts.timeout * 1000).then(() => "timeout" as const)])
    const took = await Promise.race([child.exited, Bun.sleep(outcome === "hit" ? 5_000 : 0).then(() => "running" as const)])
    if (took === "running") child.kill()
    return { point, state, outcome, took, clock, link: link.label }
  } finally {
    await Promise.all(state.ids.map((id) => link.send("Debugger.removeBreakpoint", { breakpointId: id }).catch(() => undefined)))
    // Switching the debugger off also resumes a page that is somehow still stopped.
    await link.send("Debugger.disable").catch(() => undefined)
    link.close()
  }
}

export function report(out: Awaited<ReturnType<typeof run>>) {
  const where = out.point.line === 0 ? "an uncaught exception" : `${path.relative(root, out.point.file)}:${out.point.line}`
  const elapsed = round(Date.now() - out.clock)
  const status = out.took === "running" ? "still running (stopped by catch)" : `exit ${String(out.took)}`
  if (out.state.hit) {
    const hit = out.state.hit
    const lines = [out.point.line === 0 ? `THROWN ${hit.error || "an exception"} in ${hit.function} after ${elapsed}` : `HIT ${path.relative(root, out.point.file)}:${out.state.landed} in ${hit.function} after ${elapsed}`]
    if (hit.text) lines.push(`  ${hit.text}`)
    lines.push("stack:", ...hit.stack.map((row, index) => `  #${index} ${row}`), "locals:", ...hit.locals.map((row) => `  ${row.name}: ${row.type} = ${row.value}`))
    if (hit.more) lines.push(`  … ${hit.more} more`)
    if (hit.exprs.length) lines.push("expressions:", ...hit.exprs.map((row) => `  ${row.expr} = ${row.value}`))
    lines.push(`resumed; breakpoint removed; command ${status}`)
    return { ok: true, text: lines.join("\n") }
  }
  if (out.outcome !== "hit") out.state.output += `\nlast debugger events:\n${out.state.trail.slice(-8).join("\n")}`
  if (out.outcome === "never")
    return { ok: false, text: `never hit: ${out.state.strays ? `the line ran ${out.state.strays} time${out.state.strays === 1 ? "" : "s"} for other work, none carrying the --match text; ` : ""}the command finished (${status}) and ${where} did not run in ${out.link}. Output tail:\n${out.state.output.trim().split("\n").slice(-6).join("\n")}` }
  return { ok: false, text: `timed out after ${elapsed}: ${where} did not run while the command ran (command ${status})` }
}
