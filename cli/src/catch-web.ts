import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { root } from "./core"
import { cfg } from "./config"
import { spawn, type Trigger } from "./catch-trigger"
import { decode, generated, inline, original, type SourceMap } from "./sourcemap"

/**
 * `catch FILE.ts:LINE -- COMMAND` for browser code: stop the running page on one line, read it, let it go.
 *
 * The page is whatever is already open: the desktop shell's own debug bridge (`frontend.bridge`) or any Chrome DevTools
 * Protocol endpoint (`--cdp http://127.0.0.1:PORT`, a debug browser or a Node inspector). Nothing is launched. The line
 * is found through the source map the dev server sent with the module, so FILE:LINE is the source line.
 */
type Event = { method: string; params: any }
export type Link = { urls: Map<string, string>; send(method: string, params?: object): Promise<any>; on(fn: (event: Event) => void): void; close(): void; early: Event[]; label: string }
type Remote = { type: string; subtype?: string; className?: string; value?: unknown; unserializableValue?: string; description?: string; objectId?: string }
type Prop = { name: string; value?: Remote; enumerable?: boolean }
type Row = { name: string; type: string; value: string }
type Location = { scriptId: string; lineNumber: number; columnNumber: number }
type Script = { scriptId: string; url: string; sourceMapURL?: string }
type Frame = { callFrameId: string; functionName: string; url: string; location: Location; scopeChain: { type: string; object: Remote }[] }
type Pause = { callFrames: Frame[]; hitBreakpoints?: string[]; data?: { breakpointId?: string; description?: string }; reason?: string }
type Hit = { error?: string; function: string; stack: string[]; locals: Row[]; more: number; exprs: { expr: string; value: string }[]; line: number; text: string }
type Mapped = { map: SourceMap; at: URL }

export class Refusal extends Error {
  constructor(readonly kind: string, message: string) {
    super(message)
  }
}

class ProtocolError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
  }
}

export type WebOptions = { plain?: boolean; wait?: boolean; service?: string; throw?: boolean; specs: string[]; exprs: string[]; match?: string; cdp?: string; target?: string; script?: string; when?: string; timeout: number; depth: number; cmd: string[]; trigger?: Trigger }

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

/**
 * Any DevTools-protocol endpoint: Chrome's remote debugging port, or a Node/Bun inspector. A `ws://` URL is the inspector's
 * socket itself. Bun lists no targets (its `/json/list` is empty), so a Bun inspector is reached by its socket path:
 * `--cdp ws://127.0.0.1:PORT/PATH` as Bun prints it when it starts, or `--cdp http://127.0.0.1:PORT/PATH` for a process
 * started with `bun --inspect=127.0.0.1:PORT/PATH` (a plain `bun --inspect` picks a random path and prints it on stderr).
 */
async function socket(endpoint: string, target: string | undefined, scripts: RegExp): Promise<Link> {
  const url = new URL(endpoint)
  if (url.protocol === "ws:" || url.protocol === "wss:") return open(url.href, url.href, scripts)
  const base = `${url.protocol}//${url.host}`
  const bun = url.pathname.length > 1
  if (bun) return open(`ws://${url.host}${url.pathname}`, endpoint, scripts)
  const list = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(3000) }).then(async (res) => (await res.text()).trim(), (err: unknown) => {
    throw new Refusal("unreachable", `${base} did not answer: ${err instanceof Error ? err.message : String(err)}`)
  })
  const rows = (list ? (JSON.parse(list) as { type: string; url: string; title: string; webSocketDebuggerUrl?: string }[] | null) : null) ?? []
  const page = rows.find((row) => row.webSocketDebuggerUrl && (target ? `${row.url} ${row.title}`.includes(target) : row.type === "page" || row.type === "node"))
  if (page?.webSocketDebuggerUrl) return open(page.webSocketDebuggerUrl, page.url, scripts)
  const version = (await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(3000) }).then((res) => res.json(), () => ({}))) as { Browser?: string }
  if (version.Browser === "Bun") throw new Refusal("unreachable", `${base} is a Bun inspector, which lists no targets and has a random socket path: pass the ws:// URL Bun printed when it started (--cdp ws://HOST:PORT/PATH), or start it with bun --inspect=HOST:PORT/PATH and pass --cdp ${base}/PATH`)
  throw new Refusal("unreachable", `${base} has no page${target ? ` matching ${target}` : ""} to debug (${rows.map((row) => row.url).join(", ") || "none open"})`)
}

/** One inspector WebSocket. Bun's has no listing and sends plain file paths as script URLs; they are made file: URLs here. */
export async function open(url: string, label: string, scripts: RegExp): Promise<Link> {
  const ws = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Refusal("unreachable", `${url} refused the connection; another debugger may be attached`))
  })
  const early: Event[] = []
  const listeners: ((event: Event) => void)[] = []
  const urls = new Map<string, string>()
  const pending = new Map<number, { ok: (value: any) => void; fail: (err: Error) => void }>()
  const next = { id: 0 }
  ws.onclose = () => {
    const error = new Error(`inspector at ${label} closed`)
    for (const wait of pending.values()) wait.fail(error)
    pending.clear()
  }
  ws.onmessage = (message) => {
    const row = JSON.parse(String(message.data))
    if (row.id !== undefined) {
      const wait = pending.get(row.id)
      pending.delete(row.id)
      return row.error ? wait?.fail(new ProtocolError(row.error.code, row.error.message)) : wait?.ok(row.result)
    }
    if (row.method === "Debugger.scriptParsed") {
      if (row.params.url.startsWith("/")) row.params.url = `file://${row.params.url}`
      urls.set(row.params.scriptId, row.params.url)
      if (!scripts.test(row.params.url)) return
    }
    if (listeners.length) listeners.forEach((fn) => fn(row))
    else early.push(row)
  }
  const send = (method: string, params: object = {}) =>
    new Promise<any>((ok, fail) => {
      if (ws.readyState !== WebSocket.OPEN) return fail(new Error(`inspector at ${label} closed`))
      const id = ++next.id
      pending.set(id, { ok, fail })
      ws.send(JSON.stringify({ id, method, params }))
    })
  await send("Debugger.disable").catch(() => undefined)
  await send("Debugger.enable")
  // Bun's inspector (WebKit's protocol) starts with breakpoints off.
  await send("Debugger.setBreakpointsActive", { active: true })
  return { early, urls, label, on: (fn) => listeners.push(fn), send, close: () => ws.close() }
}

/** An object's own properties; a scope's variables count even when not enumerable (WebKit marks `let` and `const` so). */
async function props(link: Link, id: string, scope = false) {
  // CDP answers `result`, WebKit's protocol (Bun) `properties`.
  const out = (await link.send("Runtime.getProperties", { objectId: id, ownProperties: true })) as { result?: Prop[]; properties?: Prop[] }
  const rows = Array.isArray(out.result) ? out.result : Array.isArray(out.properties) ? out.properties : []
  return rows.filter((row) => (scope || row.enumerable) && row.value && row.name !== "__proto__")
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
async function load(link: Link, script: Script) {
  const named = script.sourceMapURL
  const base = script.url || "file:///"
  const text = !named || named.startsWith("data:")
    ? undefined
    : await (async () => {
        const at = new URL(named, base)
        return at.protocol === "file:" ? fs.readFileSync(at, "utf8") : await (await fetch(at)).text()
      })()
  if (text) return { map: JSON.parse(text) as SourceMap, at: new URL(named!, base) }
  // Bun names an inline map in the script's own `sourceMapURL`.
  const bun = named?.startsWith("data:") ? inline(`//# sourceMappingURL=${named}`) : undefined
  if (bun) return { map: bun, at: new URL(base) }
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
function mapper(link: Link, known: Map<string, Script>, points: Point[]) {
  const made = new Map<string, Promise<{ map: SourceMap; at: URL; rows: ReturnType<typeof decode> } | undefined>>()
  return (scriptId: string) => {
    const have = made.get(scriptId)
    if (have) return have
    const url = link.urls.get(scriptId) ?? ""
    const bundle = points.find((point) => point.bundle && point.pattern.test(url))?.bundle
    const mapped = bundle ? Promise.resolve(bundle) : load(link, known.get(scriptId) ?? { scriptId, url })
    const next = mapped.then((got) => (got ? { ...got, rows: decode(got.map) } : undefined), () => undefined)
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
    const url = raw && URL.canParse(raw) ? new URL(raw).pathname : raw || "(evaluated code)"
    // A pod's checkout is /workspace: name its files as the checkout does.
    const inside = url.startsWith("/workspace/") ? url.slice("/workspace/".length) : raw?.startsWith("file:") && url.startsWith(`${root}/`) ? path.relative(root, decodeURIComponent(url)) : undefined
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
    // Node runs TypeScript by blanking its types, so a script without a map still has its source's own lines.
    const line = at ? at.line : opts.plain ? frame.location.lineNumber + 1 : undefined
    const source = at && got ? got.map.sourcesContent?.[at.source] : inside && opts.plain ? fs.readFileSync(path.join(root, inside), "utf8") : undefined
    return { text: `${name(frame)}  ${own ?? inside ?? url}:${line ?? `${frame.location.lineNumber + 1} (generated)`}`, line, source }
  }
  const frames = await Promise.all(params.callFrames.slice(0, 8).map(where))
  const scopes = top.scopeChain.filter((row) => ["local", "block", "catch", "closure", "with", "nestedLexical"].includes(row.type) && row.object.objectId).slice(0, 4)
  const found = await Promise.all(scopes.map((row) => props(link, row.object.objectId!, true).catch(() => [])))
  // Functions and classes are the module around the line, not its values; Bun's numbered slots are its own.
  const all = found.flat().filter((row) => row.value?.type !== "function" && !/^\d+$/.test(row.name))
  const locals = await Promise.all(all.slice(0, 30).map(async (row) => ({ name: row.name, type: kind(row.value!), value: secret.test(row.name) ? hidden : clean(await render(link, row.value!, opts.depth, budget)) })))
  const exprs = await Promise.all(opts.exprs.map(async (expr) => {
    const out = await link.send("Debugger.evaluateOnCallFrame", { callFrameId: top.callFrameId, expression: expr, silent: true }).catch((err: Error) => ({ exceptionDetails: { text: err.message } }))
    if (out.exceptionDetails) return { expr, value: `error: ${out.exceptionDetails.exception?.description?.split("\n")[0] ?? out.exceptionDetails.text}` }
    // WebKit answers a throw with the exception as the result.
    if (out.wasThrown) return { expr, value: `error: ${String(out.result.description).split("\n")[0]}` }
    return { expr, value: secret.test(expr) ? hidden : clean(await render(link, out.result, opts.depth, budget)) }
  }))
  return { function: name(top), stack: frames.map((row) => row.text), locals, more: Math.max(0, all.length - 30), exprs, line: frames[0].line ?? top.location.lineNumber + 1, text: (frames[0].source ?? "").split("\n")[(frames[0].line ?? 1) - 1]?.trim() ?? "" }
}

export async function run(opts: WebOptions) {
  const clock = Date.now()
  if (!opts.cmd.length) throw new Error("catch needs the command that makes the line run: catch FILE:LINE -- COMMAND ...")
  const points = (opts.throw ? [] : opts.specs).map((spec) => {
    const match = /^(.+):(\d+)$/.exec(spec)
    if (!match) throw new Error(`${spec} is not FILE:LINE`)
    return { file: path.resolve(root, match[1]), line: Number(match[2]) }
  })
  const endpoint = opts.cdp && new URL(opts.cdp)
  const plain = Boolean(endpoint && (/^wss?:$/.test(endpoint.protocol) || endpoint.pathname.length > 1 || opts.script?.includes("file:")))
  if (opts.wait && !plain) throw new Error("--wait requires a direct inspector URL")
  const marks = (opts.throw ? [{ file: root, line: 0 }] : points).map((point) => ({
    ...point,
    pattern: opts.throw ? /^$/ : opts.script ? new RegExp(opts.script)
      : plain ? new RegExp(`^(?:file://)?${escape(point.file)}$`)
      : new RegExp(`^https?://[^/]+${escape(served(point.file))}(\\?.*)?$`),
  }))
  const pattern = new RegExp(marks.map((mark) => mark.pattern.source).join("|"))
  const file = cfg.frontend?.bridge ? home(cfg.frontend.bridge) : undefined
  const link = await (opts.cdp
    ? socket(opts.cdp, opts.target, pattern)
    : file ? bridge(file, opts.target, pattern)
    : Promise.reject(new Refusal("unreachable", "no page to attach to: pass --cdp http://127.0.0.1:PORT, or set frontend.bridge in idectl.json")))
  const url = cfg.frontend ? (await Bun.file(cfg.env).text()).match(new RegExp(`^${cfg.frontend.url}=(.+)$`, "m"))?.[1]?.replace(/^["']|["']$/g, "") : undefined
  return sessions({ links: [link], env: { IDECTL_URL: url ?? "", IDECTL_SERVICE: "frontend" }, label: link.label }, { ...opts, plain }, marks, clock)
}

type Target = { links: Link[]; env: Record<string, string>; label: string }
type Point = { file: string; line: number; pattern: RegExp; bundle?: Mapped }

export async function session(target: Target & { pattern: RegExp }, opts: WebOptions, point: Omit<Point, "pattern">, clock: number) {
  return (await sessions(target, opts, [{ ...point, pattern: target.pattern }], clock))[0]
}

/** Arm all lines on each inspector before the command starts. Read each line once and immediately resume. */
export async function sessions(target: Target, opts: WebOptions, points: Point[], clock: number) {
  const log = (text: string) => void Bun.write(Bun.stderr, `[+${round(Date.now() - clock)}] ${text}\n`)
  const marks = points.map((point) => ({
    point, hit: undefined as Hit | undefined, strays: 0, ids: [] as { link: Link; id: string }[],
    landed: 0, trail: [] as string[], output: "",
  }))
  const scripts = new Map(target.links.map((link) => [link, new Map<string, Script>(link.early.filter((event) => event.method === "Debugger.scriptParsed").map((event) => [event.params.scriptId, event.params]))]))
  const maps = new Map(target.links.map((link) => [link, mapper(link, scripts.get(link)!, points)]))
  type Mark = typeof marks[number]
  type Entry = { id: string; marks: Mark[] }
  const entries = new Map(target.links.map((link) => [link, new Map<string, Promise<Entry>>()]))
  const arm = async (link: Link, state: Mark, script?: Script, entry = false) => {
    const point = state.point
    const loaded = point.bundle || (script && await load(link, script))
    if (!loaded && !opts.plain) throw new Refusal("no source map", `${script?.url} carries no source map, so ${point.line} cannot be mapped to the code the page runs`)
    const spot = loaded ? generated(loaded.map, Math.max(0, which(loaded.map, loaded.at, point.file)), point.line) : { line: point.line - 1, column: 0, source: point.line }
    if (!spot) throw new Refusal("no code", `no code at ${path.relative(root, point.file)}:${point.line} or after it in the page's ${path.basename(point.file)}`)
    state.landed = spot.source
    const position = { lineNumber: spot.line, columnNumber: spot.column }
    const condition = opts.when && { condition: opts.when, options: { condition: opts.when } }
    const started = entry && script
    const set = started
      ? await link.send("Debugger.setBreakpoint", { location: { scriptId: started.scriptId, ...position }, ...condition })
      : await link.send("Debugger.setBreakpointByUrl", { urlRegex: point.pattern.source, ...position, ...condition })
    const locations: Location[] = started ? [set.actualLocation] : set.locations
    state.ids.push({ link, id: set.breakpointId })
    if (!locations.length && (script || !point.bundle)) throw new Refusal("no code", `the debugger of ${link.label} found no code at ${path.relative(root, point.file)}:${point.line}`)
    if (process.env.IDECTL_TRACE) log(`generated ${spot.line}:${spot.column}; locations ${JSON.stringify(locations)}`)
    log(`breakpoint on source line ${spot.source}${spot.source === point.line ? "" : ` (the first line with code after ${point.line})`}`)
    return locations
  }

  async function queue(link: Link, state: Mark) {
    if (opts.throw) {
      await link.send("Debugger.setPauseOnExceptions", { state: "uncaught" })
      return
    }
    const { pattern, file } = state.point
    const parsed = link.early.findLast((event) => event.method === "Debugger.scriptParsed" && pattern.test(event.params.url))
    if (parsed || state.point.bundle) {
      await arm(link, state, parsed?.params as Script | undefined)
      return
    }
    if (!opts.wait) throw new Refusal("not loaded", `${path.relative(root, file)} is not loaded in ${link.label} (looked for ${opts.script || opts.plain ? pattern.source : served(file)}): ${opts.plain ? "use --wait for a process started with --inspect-wait" : "open the screen that uses it, then catch again"}`)
    const queued = entries.get(link)!
    if (!queued.has(pattern.source)) {
      // Stop at module entry so the runtime's source map is available before its first statement.
      const pending = link.send("Debugger.setBreakpointByUrl", { urlRegex: pattern.source, lineNumber: 0, columnNumber: 0 })
        .then((set) => ({ id: String(set.breakpointId), marks: [] }))
      queued.set(pattern.source, pending)
      log(`pending entry breakpoint for ${path.relative(root, file)}`)
    }
    const start = await queued.get(pattern.source)!
    start.marks.push(state)
  }

  function reached(params: Pause, id: string) {
    return params.hitBreakpoints?.includes(id) || params.data?.breakpointId === id
  }

  async function armedAtEntry(link: Link, params: Pause) {
    const stopped: Mark[] = []
    const queued = entries.get(link)!
    for (const [pattern, pending] of queued) {
      const start = await pending
      if (!reached(params, start.id)) continue
      queued.delete(pattern)
      await link.send("Debugger.removeBreakpoint", { breakpointId: start.id })
      const { scriptId, lineNumber, columnNumber } = params.callFrames[0].location
      const script = scripts.get(link)!.get(scriptId)
      if (!script) throw new Error("the inspector did not name the paused script")
      for (const mark of start.marks) {
        const locations = await arm(link, mark, script, true)
        if (locations.some((place) => place.scriptId === scriptId && place.lineNumber === lineNumber && place.columnNumber === columnNumber)) stopped.push(mark)
      }
    }
    if (stopped.length && opts.when) {
      const answer = await link.send("Debugger.evaluateOnCallFrame", { callFrameId: params.callFrames[0].callFrameId, expression: `Boolean(${opts.when})`, returnByValue: true })
      if (answer.result?.value !== true) return []
    }
    return stopped
  }

  async function start(link: Link) {
    try {
      await link.send("Runtime.runIfWaitingForDebugger")
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.code !== -32601) throw error
      await link.send("Inspector.initialized")
    }
  }

  let command: ReturnType<typeof spawn> | undefined
  try {
    log(`attached to ${target.label}`)
    const armed = await Promise.allSettled(marks.map(async (mark) => {
      const workers = await Promise.allSettled(target.links.map((link) => queue(link, mark)))
      if (workers.every((row) => row.status === "rejected")) throw workers[0].reason
    }))
    const failed = armed.find((row) => row.status === "rejected")
    if (failed) throw failed.reason
    if (opts.throw) log("stopping on the first uncaught exception")
    const failure = Promise.withResolvers<Error>()
    const done = new Promise<void>((resolve) => {
      target.links.forEach((link) => link.on((event) => {
        if (event.method === "Debugger.scriptParsed") scripts.get(link)!.set(event.params.scriptId, event.params)
        if (event.method !== "Debugger.paused") return
        marks.forEach((mark) => {
          mark.trail.push(`[+${round(Date.now() - clock)}] ${event.method}`)
          if (mark.trail.length > 8) mark.trail.shift()
        })
        const params = event.params as Pause
        const stopped = marks.filter((mark) => !mark.hit && (opts.throw ? /^(exception|promiserejection)$/i.test(String(params.reason)) :
          mark.ids.some((row) => row.link === link && reached(params, row.id))))
        const reading = (async () => {
          if (opts.wait) stopped.push(...await armedAtEntry(link, params))
          if (stopped.length) return read(link, params, opts, maps.get(link)!)
        })()
        void reading.then(async (hit) => {
          if (hit && opts.match && !JSON.stringify([hit.locals, hit.exprs]).includes(opts.match)) {
            stopped.forEach((mark) => mark.strays++)
          } else if (hit) {
            stopped.forEach((mark) => {
              if (mark.hit) return
              mark.hit = opts.throw ? { ...hit, error: String(params.data?.description || "").split("\n").slice(0, 4).map((row) => row.trim()).join(" | ") } : hit
              log("stopped on the line")
            })
          }
          await link.send("Debugger.resume")
          if (marks.every((mark) => mark.hit)) resolve()
        }, async (err: unknown) => {
          log(`could not read the stop: ${err instanceof Error ? err.message : String(err)}`)
          if (opts.wait) failure.resolve(err instanceof Error ? err : new Error(String(err)))
          await link.send("Debugger.resume").catch(() => undefined)
        }).catch(() => undefined)
      }))
    })
    log(`breakpoint armed; running: ${opts.cmd.join(" ")}`)
    const child = opts.trigger ? await opts.trigger(target.env) : spawn(opts.cmd, target.env)
    command = child
    if (opts.wait) void Promise.all(target.links.map(start)).catch((error: unknown) => {
      failure.resolve(error instanceof Error ? error : new Error(String(error)))
    })
    const all = await Promise.race([
      failure.promise,
      done.then(() => "hit" as const),
      child.exited.then(() => Promise.race([done.then(() => "hit" as const), Bun.sleep(5000).then(() => "never" as const)])),
      Bun.sleep(opts.timeout * 1000).then(() => "timeout" as const),
    ])
    if (all instanceof Error) throw all
    const took = await Promise.race([child.exited, Bun.sleep(all === "hit" ? 5_000 : 0).then(() => "running" as const)])
    if (took === "running") child.kill()
    command = undefined
    return marks.map((state) => ({
      point: state.point, state: { ...state, output: child.output.text },
      outcome: state.hit ? "hit" as const : all, took, clock, link: target.label,
    }))
  } finally {
    command?.kill()
    const release = async () => {
      await Promise.allSettled(target.links.flatMap((link) => [...entries.get(link)!.values()].map(async (pending) => {
        const queued = await pending
        await link.send("Debugger.removeBreakpoint", { breakpointId: queued.id })
      })))
      await Promise.allSettled(marks.flatMap((mark) => mark.ids.map((row) => row.link.send("Debugger.removeBreakpoint", { breakpointId: row.id }))))
      await Promise.allSettled(target.links.map((link) => link.send("Debugger.disable")))
    }
    if (opts.wait) await Promise.race([release(), Bun.sleep(1000)])
    else await release()
    target.links.forEach((link) => link.close())
  }
}

export function report(out: Awaited<ReturnType<typeof sessions>>[number]) {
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
