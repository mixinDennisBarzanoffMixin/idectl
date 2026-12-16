import fs from "node:fs"
import os from "node:os"
import { DebugClient } from "@vscode/debugadapter-testsupport"

/**
 * The Debug Adapter Protocol side of idectl: start an OSS adapter headless (lldb-dap for Rust, vscode-js-debug for
 * browsers, Electron and Node), talk to it with Microsoft's DebugClient, and read a stopped thread as text.
 * Adapters are pinned and installed by machine/setup under ~/.local/opt.
 */
type Body = Record<string, any>
export type Adapter = { port: number; stop(): void; client: DebugClient; label: string }
export type Row = { name: string; type: string; value: string }
export type Read = { function: string; stack: string[]; library: number; locals: Row[]; more: number; exprs: { expr: string; value: string }[]; file: string; line: number; text: string }
export type Look = { depth: number; locals: number; frames: number; exprs: string[]; mark: (path: string) => string | undefined }

const SECRET = /secret|token|passw|credential|api[_-]?key|authorization|cookie|private[_-]?key|bearer|dsn|conn(ection)?[_-]?str|session[_-]?id|signing|cipher|\benv\b|environ/i
const LEAK = /eyJ[A-Za-z0-9_-]{10,}\.|:\/\/[^/\s:@]+:[^/\s@]+@|\b[A-Fa-f0-9]{40,}\b|\b[A-Za-z0-9+/_=-]{48,}\b/
const home = (rest: string) => `${os.homedir()}/.local/opt/${rest}`

/** Where machine/setup puts the pinned adapters. */
export const where = {
  lldbdap: "/usr/lib/llvm-19/bin/lldb-dap",
  jsdebug: home("js-debug/src/dapDebugServer.js"),
}

export const clip = (text: string, size: number) => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= size ? flat : `${flat.slice(0, size - 1)}…`
}
/** A Rust type or symbol as a person writes it: no module paths, allocator parameters, addresses or legacy-mangling escapes. */
export const tidy = (text: string) =>
  text
    .replace(/\$u([0-9a-f]+)\$/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\$LT\$/g, "<").replace(/\$GT\$/g, ">").replace(/\$LP\$/g, "(").replace(/\$RP\$/g, ")").replace(/\$C\$/g, ",").replace(/\$RF\$/g, "&")
    .replace(/::h[0-9a-f]{16}$/, "")
    .replace(/, alloc::alloc::Global/g, "")
    .replace(/ @ 0x[0-9a-f…]+/g, "")
    .replace(/\b(?:[a-z_][a-z0-9_]*::)+(?=[A-Za-z_{<(&\[])/g, "")
    .replace(/(^|[^A-Za-z0-9])_\{/g, "$1{")
export const guard = (text: string) => (LEAK.test(text) ? "<redacted>" : text)
export const secret = (...names: string[]) => names.some((name) => SECRET.test(name))

/** Whether something listens on the port, read from the kernel's table: a connection would use up an adapter that takes only one. */
function listening(port: number) {
  const hex = port.toString(16).toUpperCase().padStart(4, "0")
  return fs.readFileSync("/proc/net/tcp", "utf8").split("\n").some((row) => row.includes(`:${hex} `) && /\s0A\s/.test(row))
}

/** Start an adapter that serves DAP on a TCP port and connect to it. */
export async function start(label: string, argv: (port: number) => string[], type: string): Promise<Adapter> {
  const port = 30000 + Math.floor(Math.random() * 20000)
  const proc = Bun.spawn(argv(port), { stdin: "ignore", stdout: "ignore", stderr: "pipe" })
  const until = Date.now() + 10_000
  while (!listening(port)) {
    if (Date.now() > until || proc.exitCode !== null) {
      proc.kill()
      throw new Error(`the ${label} adapter did not start listening: ${(await new Response(proc.stderr).text()).trim().split("\n").slice(-2).join(" ")}`)
    }
    await Bun.sleep(25)
  }
  const client = new DebugClient("", "", type)
  await client.start(port)
  return { port, label, client, stop: () => proc.kill() }
}

/**
 * lldb-dap (LLVM) runs as root: the pod's process belongs to another user. Whatever happens to idectl, the adapter is
 * ended after `seconds` and the process is then let go (SIGCONT), so a stop can never outlive the session.
 */
export const lldbdap = (pid: number, seconds: number) =>
  start("lldb-dap", (port) => ["sudo", "-n", "sh", "-c", `timeout ${Math.ceil(seconds)} ${where.lldbdap} --port ${port}; kill -CONT ${pid}`], "lldb")

/** A variable as text: the adapter's own rendering, children to `depth` levels, never a bare address. */
async function text(client: DebugClient, item: Body, depth: number, budget: { left: number }): Promise<string> {
  if (secret(item.name ?? "", item.type ?? "")) return "<redacted>"
  const value = tidy(String(item.value ?? ""))
  if (!item.variablesReference || depth <= 0 || budget.left <= 0) return guard(clip(value, 160))
  budget.left--
  const kids = ((await client.send("variables", { variablesReference: item.variablesReference, count: 9 }).catch(() => undefined))?.body.variables ?? []) as Body[]
  if (!kids.length) return guard(clip(value, 160))
  const shown = await Promise.all(kids.slice(0, 8).map(async (kid) => `${/^\[\d+\]$/.test(kid.name) ? "" : `${kid.name}: `}${await text(client, kid, depth - 1, budget)}`))
  // A value that only repeats the type has nothing to add to its children.
  const summary = value && value !== tidy(String(item.type ?? "")) && !/^\{.*\}$|^\(.*\)$|^\[.*\]$/.test(value) ? `${clip(value, 80)} ` : ""
  return `${summary}{${shown.join(", ")}${kids.length > 8 ? ", …" : ""}}`
}

/** Everything the caller prints about a stop. */
export async function read(client: DebugClient, thread: number, look: Look): Promise<Read> {
  const frames = ((await client.stackTraceRequest({ threadId: thread, levels: 40 })).body.stackFrames ?? []) as Body[]
  const own = frames.filter((frame) => frame.source?.path && look.mark(frame.source.path))
  const top = frames[0]
  const budget = { left: 60 }
  const scopes = ((await client.scopesRequest({ frameId: top.id })).body.scopes ?? []) as Body[]
  const local = scopes.find((row) => /local/i.test(row.name)) ?? scopes[0]
  const vars = local ? (((await client.variablesRequest({ variablesReference: local.variablesReference })).body.variables ?? []) as Body[]).filter((row) => !/^[_<]/.test(row.name)) : []
  const locals = await Promise.all(vars.slice(0, look.locals).map(async (row) => ({ name: row.name, type: clip(tidy(String(row.type ?? "")), 80), value: await text(client, row, look.depth, budget) })))
  const exprs = await Promise.all(look.exprs.map(async (expr) => {
    const out = await client.evaluateRequest({ expression: expr, frameId: top.id, context: "watch" }).then((row) => row.body as Body, (err: Error) => ({ error: err.message }))
    if ("error" in out) return { expr, value: `<${clip(String(out.error), 120)}>` }
    return { expr, value: secret(expr) ? "<redacted>" : await text(client, { name: expr, value: out.result, variablesReference: out.variablesReference }, look.depth, budget) }
  }))
  return {
    function: clip(tidy(String(top.name)), 120),
    stack: own.slice(0, look.frames).map((frame) => `${look.mark(frame.source.path)}:${frame.line} ${clip(tidy(String(frame.name)), 120)}`),
    library: frames.length - own.length,
    locals,
    more: Math.max(0, vars.length - look.locals),
    exprs,
    file: top.source?.path ?? "",
    line: top.line,
    text: "",
  }
}
