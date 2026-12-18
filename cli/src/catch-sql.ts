import fs from "node:fs"
import path from "node:path"
import { SQL } from "bun"
import { root, command } from "./core"
import { cfg } from "./config"
import { forward } from "./catch-node"
import { Refusal, type WebOptions } from "./catch-web"

/**
 * `catch FILE.sql:LINE -- COMMAND` for PL/pgSQL: stop the local cluster's Postgres inside a function on one line, read its
 * arguments and variables, let it go.
 *
 * The local Postgres image carries EDB's pldebugger (`plugin_debugger` is preloaded, `docker/Dockerfile.postgres-debug`). The
 * SQL file's line is mapped to the function that `CREATE [OR REPLACE] FUNCTION` defines there and to a line of its body, the
 * function is looked up in the database by name and body, and a global breakpoint on it stops the next session that runs the
 * line. The extension that talks to the stopped backend is created in the `postgres` database, never in the app's.
 */
type Row = { name: string; type: string; value: string }
type Hit = { function: string; stack: string[]; locals: Row[]; more: number; exprs: { expr: string; value: string }[]; line: number; text: string }
type Def = { name: string; first: number; last: number; body: string }

const round = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const secret = /(token|password|passwd|credential|cookie|secret|api[-_]?key|authorization|bearer)/i
const cut = (text: string, size: number) => (text.length > size ? `${text.slice(0, size)}…` : text)
const database = "veritly"

/** The functions a SQL file defines with a dollar-quoted body: where each body starts and ends in the file, and its text. */
export function defs(text: string) {
  const head = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+((?:"[^"]+"|\w+)(?:\s*\.\s*(?:"[^"]+"|\w+))?)\s*\(/gi
  return [...text.matchAll(head)].flatMap((match): Def[] => {
    const rest = text.slice(match.index)
    const open = /\bAS\s+(\$\w*\$)/i.exec(rest)
    // Another CREATE statement's `AS $$` is not this function's body: a function written with a quoted string ends at its `;`.
    if (!open || rest.slice(0, open.index).includes(";")) return []
    const start = match.index + open.index + open[0].length
    const end = text.indexOf(open[1], start)
    if (end < 0) return []
    const line = (at: number) => text.slice(0, at).split("\n").length
    return [{ name: match[1].replaceAll('"', "").replace(/\s+/g, "").split(".").at(-1)!, first: line(start), last: line(end), body: text.slice(start, end) }]
  })
}

/** pldebugger numbers the body's first statement -1, whatever line it is on; every other statement by its line. */
function first(def: Def, line: number) {
  const rows = def.body.split("\n")
  const begin = rows.findIndex((row) => /^\s*BEGIN\b/i.test(row))
  const next = rows.findIndex((row, at) => at > begin && begin >= 0 && row.trim() !== "" && !row.trim().startsWith("--"))
  return next + 1 === line ? -1 : line
}

async function password() {
  const out = await command(["kubectl", "-n", ns(), "get", "statefulset", "postgres", "-o", "jsonpath={.spec.template.spec.containers[?(@.name=='postgres')].env[?(@.name=='POSTGRES_PASSWORD')].value}"], root, 8000)
  if (!out) throw new Refusal("config", "the postgres StatefulSet has no POSTGRES_PASSWORD value")
  return out
}

function ns() {
  if (cfg.adapter.type !== "kubernetes") throw new Error("catch needs the kubernetes environment adapter")
  return cfg.adapter.namespace
}

export async function run(opts: WebOptions) {
  const clock = Date.now()
  const log = (text: string) => void Bun.write(Bun.stderr, `[+${round(Date.now() - clock)}] ${text}\n`)
  if (!opts.cmd.length) throw new Error("catch needs the command that makes the line run: catch FILE:LINE -- COMMAND ...")
  if (opts.throw) throw new Refusal("unsupported", "catch --throw does not apply to PL/pgSQL; name a FILE.sql:LINE inside a function")
  const match = /^(.+):(\d+)$/.exec(opts.specs[0] ?? "")
  if (opts.specs.length !== 1 || !match) throw new Error("a catch takes one FILE:LINE")
  const point = { file: path.resolve(root, match[1]), line: Number(match[2]) }
  const rel = path.relative(root, point.file)
  const lines = fs.readFileSync(point.file, "utf8")
  const def = defs(lines).find((row) => point.line >= row.first && point.line <= row.last)
  if (!def) throw new Refusal("no function", `${rel}:${point.line} is not inside the body of a CREATE FUNCTION in that file (a DO block or plain SQL has no function to stop in)`)
  // The body's first line is the line of its opening $$, whatever text follows it there.
  const line = point.line - def.first + 1
  const pod = "postgres-0"
  const fwd = await forward(pod, [5432])
  const pass = await password()
  const dsn = (name: string) => new SQL({ hostname: "127.0.0.1", port: fwd.local.get(5432)!, username: "veritly", password: pass, database: name, max: 1, connectionTimeout: 5, idleTimeout: 0 })
  const app = dsn(database)
  const dbg = dsn(database)
  const seen = { hit: undefined as Hit | undefined, pid: 0 }
  const out = { text: "" }
  try {
    const found = (await app`select p.oid::int8 as oid, p.oid::regprocedure::text as sig from pg_proc p where p.proname = ${def.name} and p.prosrc = ${def.body} and p.prolang = (select oid from pg_language where lanname = 'plpgsql')`) as { oid: string; sig: string }[]
    if (!found.length) {
      const live = (await app`select count(*)::int as n from pg_proc where proname = ${def.name}`) as { n: number }[]
      throw new Refusal("not deployed", `no PL/pgSQL function ${def.name} in the ${database} database has the body ${rel} defines at line ${def.first}${live[0].n ? ` (${live[0].n} named ${def.name} exist with another body: a later migration replaced it, or the file changed since it ran)` : ": the migration has not run"}`)
    }
    if (found.length > 1) throw new Refusal("ambiguous", `${found.length} functions named ${def.name} share that body: ${found.map((row) => row.sig).join(", ")}`)
    const fn = found[0]
    // pldebugger stops only sessions of the database its listener is in, so the API lives for the length of the catch in the app's own, in a schema of its own.
    await app`create schema if not exists pldebugger`
    await app`create extension if not exists pldbgapi schema pldebugger`
    await dbg`set search_path = pldebugger, public`
    seen.pid = ((await dbg`select pg_backend_pid() as pid`) as { pid: number }[])[0].pid
    const listener = (await dbg`select pldbg_create_listener() as id`) as { id: number }[]
    const id = listener[0].id
    const set = (await dbg`select pldbg_set_global_breakpoint(${id}::int, ${fn.oid}::oid, ${first(def, line)}::int, null) as ok`) as { ok: boolean }[]
    if (!set[0].ok) throw new Refusal("no code", `pldebugger would not set a breakpoint on ${fn.sig} line ${line} (file line ${point.line})`)
    log(`breakpoint armed on ${fn.sig} body line ${line}; running: ${opts.cmd.join(" ")}`)
    const argv = opts.cmd.length === 1 && /\s/.test(opts.cmd[0]) ? ["sh", "-c", opts.cmd[0]] : opts.cmd
    const child = Bun.spawn(argv, { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...(globalThis.process.env as Record<string, string>), IDECTL_SERVICE: "postgres" } })
    const decoder = new TextDecoder()
    const keep = async (stream: ReadableStream<Uint8Array>) => {
      for await (const part of stream) out.text = (out.text + decoder.decode(part)).slice(-4000)
    }
    void keep(child.stdout)
    void keep(child.stderr)
    const until = Date.now() + opts.timeout * 1000
    const gone = child.exited.then(() => Bun.sleep(3000)).then(() => "ended" as const)
    const stopped = async () => {
      // A global breakpoint stops any session; the listener session then becomes the one attached to that backend.
      await dbg`select pldbg_wait_for_target(${id}::int) as pid`
      return (await dbg`select func::int8 as func, linenumber as line, targetname as name from pldbg_wait_for_breakpoint(${id}::int)`) as { func: string; line: number; name: string }[]
    }
    const hit = await Promise.race([stopped(), Bun.sleep(Math.max(0, until - Date.now())).then(() => "timeout" as const), gone])
    if (typeof hit !== "string") {
      log("stopped on the line")
      seen.hit = await read(dbg, id, hit[0], fn.oid, def, opts)
    }
    if (seen.hit) {
      // Let go: drop the breakpoint so nothing else stops, resume the backend, then wait for the command.
      await dbg`select pldbg_drop_breakpoint(${id}::int, ${fn.oid}::oid, ${first(def, line)}::int)`.catch(() => undefined)
      await dbg`select * from pldbg_continue(${id}::int)`.catch(() => undefined)
    }
    const took = await Promise.race([child.exited, Bun.sleep(seen.hit ? 5000 : 0).then(() => "running" as const)])
    if (took === "running") child.kill()
    return { point, seen, took, clock, output: out.text, fn, line }
  } finally {
    // A backend waiting for a target never notices that its client left: end it, or it keeps the breakpoint for good.
    if (seen.pid) await app`select pg_terminate_backend(${seen.pid}::int)`.catch(() => undefined)
    await app`drop extension if exists pldbgapi`.catch(() => undefined)
    await app`drop schema if exists pldebugger`.catch(() => undefined)
    await app.close({ timeout: 0 }).catch(() => undefined)
    await dbg.close({ timeout: 0 }).catch(() => undefined)
    fwd.stop()
  }
}

async function read(dbg: SQL, id: number, at: { func: string; line: number; name: string }, oid: string, def: Def, opts: WebOptions): Promise<Hit> {
  const stack = (await dbg`select level, targetname, func::int8 as func, linenumber as line, args from pldbg_get_stack(${id}::int)`) as { level: number; targetname: string; func: string; line: number; args: string }[]
  const vars = (await dbg`select v.name, v.varclass, v.dtype::regtype::text as type, v.value, v.linenumber from pldbg_get_variables(${id}::int) v`) as { name: string; varclass: string; type: string; value: string | null }[]
  const text = (await dbg`select pldbg_get_source(${id}::int, ${oid}::oid) as src`) as { src: string }[]
  // The stopped frame's own line is the body line; the reported one is one past it.
  const body = stack[0]?.line ?? at.line - 1
  const source = text[0].src.split("\n")[body - 1]?.trim() ?? ""
  const shown = (row: { name: string; value: string | null }) => (secret.test(row.name) ? "<redacted>" : cut(row.value ?? "NULL", 160))
  const rows = vars.map((row) => ({ name: `${row.varclass === "A" ? "arg " : ""}${row.name}`, type: row.type, value: shown(row) }))
  return {
    function: at.name,
    line: body - 1 + def.first,
    text: source,
    stack: stack.map((row) => `${row.targetname}(${cut(row.args ?? "", 120)}) line ${row.line}`),
    locals: rows.slice(0, 30),
    more: Math.max(0, rows.length - 30),
    exprs: opts.exprs.map((expr) => ({ expr, value: shown(vars.find((row) => row.name === expr) ?? { name: expr, value: "no such variable or argument" }) })),
  }
}

export function report(res: Awaited<ReturnType<typeof run>>) {
  const elapsed = round(Date.now() - res.clock)
  const status = res.took === "running" ? "still running (stopped by catch)" : `exit ${String(res.took)}`
  const where = `${path.relative(root, res.point.file)}:${res.point.line}`
  if (!res.seen.hit) return { ok: false, text: `never hit: ${res.fn.sig} body line ${res.line} (${where}) did not run while the command ran (${status}). Output tail:\n${res.output.trim().split("\n").slice(-6).join("\n")}` }
  const hit = res.seen.hit
  const lines = [`HIT ${path.relative(root, res.point.file)}:${hit.line} in ${hit.function} after ${elapsed}`, `  ${hit.text}`, "stack:", ...hit.stack.map((row, index) => `  #${index} ${row}`), "locals:", ...hit.locals.map((row) => `  ${row.name}: ${row.type} = ${row.value}`)]
  if (hit.more) lines.push(`  … ${hit.more} more`)
  if (hit.exprs.length) lines.push("expressions:", ...hit.exprs.map((row) => `  ${row.expr} = ${row.value}`))
  lines.push(`resumed; command ${status}`)
  return { ok: true, text: lines.join("\n") }
}
