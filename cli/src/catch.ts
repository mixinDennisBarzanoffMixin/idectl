import fs from "node:fs"
import path from "node:path"
import { root, object, command, parse } from "./core"
import { cfg, service as find, known } from "./config"
import { adapter } from "./adapter"
import type { Service } from "./config"
import { spawn, type Trigger } from "./catch-trigger"

/**
 * `catch FILE:LINE -- COMMAND`: stop a running service on one line, read it, let it go.
 *
 * The service is the process the environment's own build supervisor already compiled and started in its pod, so
 * nothing is built, swapped or restarted: the debugger attaches to that process by its host PID (containers share
 * the kernel), reads the pod's own binary and its debug info from the host-mounted target directory, and detaches.
 */
const ansi = /\x1b\[[0-9;]*[A-Za-z]/g
const ns = cfg.adapter.type === "kubernetes" ? cfg.adapter.namespace : ""

type Hit = {
  file: string
  line: number
  function: string
  thread: string
  stack: string[]
  library: number
  locals: { name: string; type: string; value: string }[]
  why?: string
  more: number
  exprs: { expr: string; value: string }[]
}

class Refusal extends Error {
  constructor(readonly kind: string, message: string, readonly detail?: string) {
    super(message)
  }
}

function round(ms: number) {
  return `${(ms / 1000).toFixed(1)}s`
}

function runconfig(item: Service) {
  return fs.readFileSync(path.join(root, ".run", `${item.configuration.replaceAll(" ", "_")}.run.xml`), "utf8")
}

/** The `cargo run` a service's IDE run configuration performs: its binary name. */
function binary(item: Service) {
  const match = /--bin (\S+)/.exec(/name="command" value="([^"]*)"/.exec(runconfig(item))?.[1] || "")
  if (!match) throw new Error(`${item.configuration}: its run configuration names no binary`)
  return match[1].replace(/"/g, "")
}

/** The Cargo workspace a service is built from. */
function workspace(item: Service) {
  const match = /name="workingDirectory" value="file:\/\/\$PROJECT_DIR\$\/([^"]*)"/.exec(runconfig(item))
  if (!match) throw new Error(`${item.configuration}: its run configuration names no working directory`)
  return path.join(root, match[1])
}

async function pod(item: Service) {
  const list = parse(await command(["kubectl", "-n", ns, "get", "deployments,statefulsets", "-o", "json"], root, 8000))
  const found = (object(list) && Array.isArray(list.items) ? list.items.filter(object) : []).find((row) => object(row.metadata) && row.metadata.name === item.workload)
  if (!found || !object(found.spec) || !object(found.spec.template) || !object(found.spec.template.spec)) throw new Refusal("workload", `${item.workload} is not deployed in ${ns}`)
  const spec = found.spec.template.spec
  const containers = Array.isArray(spec.containers) ? spec.containers.filter(object) : []
  const container = containers.find((row) => row.name === item.container)
  if (!container || !Array.isArray(container.command)) throw new Refusal("workload", `${item.workload} has no ${item.container} container with a command`)
  const supervisor = String(container.command.at(-1))
  const mounts = Array.isArray(container.volumeMounts) ? container.volumeMounts.filter(object) : []
  const target = mounts.find((row) => row.mountPath === "/target")
  const volume = (Array.isArray(spec.volumes) ? spec.volumes.filter(object) : []).find((row) => target && row.name === target.name)
  const host = volume && object(volume.hostPath) && typeof volume.hostPath.path === "string" ? volume.hostPath.path : undefined
  if (!host) throw new Refusal("workload", `${item.workload} is not a development pod: it has no /target build directory on this machine`)
  if (!object(found.spec.selector) || !object(found.spec.selector.matchLabels)) throw new Refusal("workload", `${item.workload} has no pod selector`)
  const selector = Object.entries(found.spec.selector.matchLabels).map(([key, value]) => `${key}=${String(value)}`).join(",")
  const pods = parse(await command(["kubectl", "-n", ns, "get", "pods", "-l", selector, "-o", "json"], root, 8000))
  const live = (object(pods) && Array.isArray(pods.items) ? pods.items.filter(object) : []).filter((row) =>
    object(row.status) && row.status.phase === "Running" && object(row.metadata) && !row.metadata.deletionTimestamp && typeof row.metadata.name === "string" && typeof row.metadata.uid === "string")
  if (!live.length) throw new Refusal("pod", `${item.workload} has no running pod; check kubectl -n ${ns} get pods`)
  const meta = live[0].metadata as Record<string, string>
  return { name: meta.name, uid: meta.uid, container: item.container, supervisor, host }
}

/** The supervisor's own record of its build: phase, and the compiler errors when it failed. */
async function supervised(at: Awaited<ReturnType<typeof pod>>) {
  const text = await command(["kubectl", "-n", ns, "exec", at.name, "-c", at.container, "--", "cat", `/tmp/veritly-dev-${at.supervisor}/state.json`], root, 8000)
  const state = parse(text)
  if (!object(state)) throw new Refusal("supervisor", `${at.name} reports no build state`)
  return state
}

function start(pid: number) {
  const fields = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")
  return Number(fields[19])
}

/** The newest process running the pod's binary: containers are ordinary host processes, named by their command line. */
function running(bin: string) {
  const rows = fs.readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return []
    try {
      return fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0")[0] === `/target/debug/${bin}` ? [Number(name)] : []
    } catch {
      return []
    }
  })
  return rows.sort((a, b) => start(b) - start(a))[0]
}

/** Where a workload's build directory is on this machine, remembered so a catch needs no cluster query. */
async function where(item: Service) {
  const file = path.join(cfg.state, "catch-targets.json")
  const known: Record<string, { host: string; supervisor: string }> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
  const have = known[item.id]
  if (have && fs.existsSync(have.host)) return have
  const at = await pod(item)
  known[item.id] = { host: at.host, supervisor: at.supervisor }
  fs.mkdirSync(cfg.state, { recursive: true })
  fs.writeFileSync(file, JSON.stringify(known))
  return known[item.id]
}

/** Source files the pod's last build compiled, from Cargo's dependency file in the mounted target directory. */
function sources(host: string, bin: string) {
  const file = path.join(host, "debug", `${bin}.d`)
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, "utf8").replaceAll("\\\n", " ").split(/(?<!\\) +/).slice(1)
    .map((row) => row.replaceAll("\\ ", " ").trim().replace(/^\/workspace\//, `${root}/`))
    .filter((row) => row.startsWith(root) && !row.includes("/target/") && !row.includes("/node_modules/"))
}

function newest(files: string[]) {
  return files.reduce((max, file) => {
    try { return Math.max(max, fs.statSync(file).mtimeMs) } catch { return max }
  }, 0)
}

/** Which services' last builds compiled FILE. */
async function owners(file: string) {
  const target = path.resolve(root, file)
  const all = Object.values(cfg.services).filter((item) => item.ide === "rustrover")
  // The services built from the workspace that holds the file come first; a crate shared across workspaces needs every one.
  const near = all.filter((item) => target.startsWith(`${workspace(item)}${path.sep}`))
  const rust = near.length ? near : all
  const found: Service[] = []
  for (const item of rust) {
    const dir = await where(item).then((row) => row.host, () => undefined)
    if (!dir) continue
    const d = path.join(dir, "debug", `${binary(item)}.d`)
    if (fs.existsSync(d) && fs.readFileSync(d, "utf8").replaceAll("/workspace/", `${root}/`).includes(target)) found.push(item)
  }
  return found
}

/** Wait for the pod's supervisor to have the current source built and running, saying why it has not. */
async function ready(item: Service, bin: string, seconds: number, note: (text: string) => void) {
  const until = Date.now() + seconds * 1000
  const noted = { at: 0, text: "" }
  const home = await where(item)
  while (true) {
    const built = path.join(home.host, "debug", bin)
    const edited = newest(sources(home.host, bin)) > (fs.existsSync(built) ? fs.statSync(built).mtimeMs : 0) + 1000
    const pid = running(bin)
    // The files and the process answer the common case; the supervisor is asked only to explain why it is not.
    if (!edited && pid) return { pid, built }
    const at = await pod(item)
    const state = await supervised(at)
    const phase = String(state.phase)
    if (phase === "failed") {
      const errors = Array.isArray(state.errors) ? state.errors.map(String).join("\n") : ""
      throw new Refusal("build", `${item.id} does not compile`, (errors || String(state.reason || state.error || "")).replace(ansi, "").trim().slice(0, 3000))
    }
    const text = phase !== "ready" ? `${item.id} is ${phase}: ${String(state.reason || "")}` : edited ? `${item.id} was edited after its running build; waiting for the pod to rebuild` : `${item.id} has no running process yet`
    if (text !== noted.text || Date.now() - noted.at > 5000) {
      note(text)
      noted.text = text
      noted.at = Date.now()
    }
    if (Date.now() > until) throw new Refusal("compiling", `${item.id} is still not running the current source after ${seconds}s (${text})`)
    await Bun.sleep(1000)
  }
}

/** One request through the environment's own address: 5xx here is "not reachable", not "the line never ran". */
async function reach(item: Service) {
  // A service with no single HTTP Service of its own (a mutual-TLS pool) has no address to probe.
  const url = await adapter.url(item).then((row) => row, () => undefined)
  if (!url) return undefined
  const until = Date.now() + 10_000
  const last = { text: "no answer" }
  while (Date.now() < until) {
    const res = await fetch(`${url}${item.health}`, { signal: AbortSignal.timeout(3000) }).then(
      async (row) => ({ status: row.status, body: (await row.text()).slice(0, 300) }),
      (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }),
    )
    // A 5xx the service itself wrote (its own not-ready answer) reached it; the mesh's "upstream connect error" did not.
    if ("status" in res && (res.status < 500 || !/upstream connect error|no healthy upstream|connection refused|reset before headers/i.test(res.body))) return url
    last.text = "status" in res ? `HTTP ${res.status} ${res.body.slice(0, 80)}` : res.error
    await Bun.sleep(500)
  }
  throw new Refusal("unreachable", `${item.id} is running, but ${url}${item.health} through the environment answers ${last.text}; the line was not tried`)
}

/** The process's id in its own PID namespace: a container's, when it has one. */
function inside(pid: number) {
  const match = /^NSpid:\s+(.+)$/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))
  if (!match) throw new Error(`/proc/${pid}/status has no NSpid`)
  return Number(match[1].trim().split(/\s+/).at(-1))
}

function status(pid: number) {
  try {
    return fs.readFileSync(`/proc/${pid}/status`, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw error
  }
}

function tracer(pid: number) {
  const match = /^TracerPid:\s+(\d+)/m.exec(status(pid))
  return match ? Number(match[1]) : 0
}

/** True while a process with this pid exists. */
function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * A `catch` that was killed (SIGKILL, a closed terminal) cannot clean up: its LLDB keeps the service attached until its own
 * timeout, and every later catch says "busy". Each catch writes its owner and target into a config file; a config whose owner
 * is gone and whose target is this one is a dead session, so its whole process tree is stopped and the target resumed.
 * Whatever else traces the target (a person's IDE) is left alone and reported as busy.
 */
function reap(target: number, tracing: number) {
  const dir = path.join(cfg.state, "catch")
  const dead = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      const file = path.join(dir, name)
      const row = (() => {
        try {
          return JSON.parse(fs.readFileSync(file, "utf8")) as { owner?: number; host?: number }
        } catch {
          return undefined
        }
      })()
      return row && row.host === target && typeof row.owner === "number" && !alive(row.owner) ? [file] : []
    })
  if (!dead.length) return false
  const pids = debuggerPids(dead)
  Bun.spawnSync(["sudo", "-n", "kill", "-KILL", String(tracing), ...pids])
  Bun.spawnSync(["sudo", "-n", "kill", "-CONT", String(target)])
  dead.forEach((file) => {
    fs.rmSync(file, { force: true })
    fs.rmSync(file.replace(/\.json$/, ".finish"), { force: true })
  })
  return true
}

function debuggerPids(configs: string[]) {
  return fs.readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return []
    try {
      const line = fs.readFileSync(`/proc/${name}/cmdline`, "utf8")
      return configs.some((file) => line.includes(file)) ? [name] : []
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT" || code === "ESRCH" || code === "EACCES" || code === "EPERM") return []
      throw error
    }
  })
}

export type Options = { throw?: boolean; specs: string[]; exprs: string[]; match?: string; service?: string; timeout: number; ready: number; depth: number; cmd: string[]; trigger?: Trigger }

export async function run(opts: Options) {
  if (cfg.adapter.type !== "kubernetes") throw new Error("catch needs the kubernetes environment adapter")
  const lldb = "/usr/local/bin/veritly-lldb"
  if (!fs.existsSync(lldb)) throw new Refusal("debugger", "Rust LLDB is not installed; run machine/setup lldb")
  const clock = Date.now()
  const log = (text: string) => process_stderr(`[+${round(Date.now() - clock)}] ${text}`)
  if (opts.throw && !opts.service) throw new Error("catch --throw needs --service NAME: a panic has no file to find the service by")
  const points = (opts.throw ? [] : opts.specs).map((spec) => {
    const match = /^(.+):(\d+)$/.exec(spec)
    if (!match) throw new Error(`${spec} is not FILE:LINE`)
    return { file: path.resolve(root, match[1]), line: Number(match[2]) }
  })
  if (!opts.cmd.length) throw new Error("catch needs the command that makes the line run: catch FILE:LINE -- COMMAND ...")
  const item = await (async () => {
    if (opts.service) {
      if (!known(opts.service)) throw new Error(`Unknown service ${opts.service}`)
      return find(opts.service)
    }
    const found = await owners(points[0].file)
    // A crate shared by several services belongs, for this purpose, to the one built from the workspace that holds the file.
    const home = found.filter((row) => points[0].file.startsWith(`${workspace(row)}${path.sep}`))
    if (found.length === 1) return found[0]
    if (home.length === 1) return home[0]
    if (!found.length) throw new Refusal("service", `No running service compiled ${points[0].file}; pass --service NAME (${Object.values(cfg.services).filter((row) => row.ide === "rustrover").map((row) => row.id).join(", ")})`)
    throw new Refusal("service", `${points[0].file} is compiled into ${found.map((row) => row.id).join(" and ")}; pass --service NAME`)
  })()
  const bin = binary(item)
  log(`${item.id}: waiting for ${item.workload} to run the current source`)
  const target = await ready(item, bin, opts.ready, log)
  const url = await reach(item)
  const other = await (async () => {
    const first = tracer(target.pid)
    if (!first || !reap(target.pid, first)) return first
    log(`${item.id}: stopped the debugger a killed catch left attached (pid ${first})`)
    // The kernel releases the target when its tracer is gone; give it a moment.
    const until = Date.now() + 3000
    while (tracer(target.pid) && Date.now() < until) await Bun.sleep(100)
    return tracer(target.pid)
  })()
  if (other) throw new Refusal("busy", `${item.id} (pid ${target.pid}) is already being debugged by pid ${other}; finish or stop that session first`)
  log(`${item.id}: pid ${target.pid}, attaching`)

  const dir = path.join(cfg.state, "catch")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const id = crypto.randomUUID().slice(0, 8)
  const config = path.join(dir, `${id}.json`)
  const finish = path.join(dir, `${id}.finish`)
  const deps = `${target.built}.d`
  const canonical = fs.existsSync(deps) && fs.readFileSync(deps, "utf8").replaceAll("\\ ", " ").includes(`${root}/`)
  const settings = [
    "settings set symbols.enable-lldb-index-cache true",
    "settings set target.preload-symbols false",
    // LLDB reverses this mapping during breakpoint lookup. Canonical source paths already match.
    ...(canonical ? [] : [`settings set target.source-map /workspace ${root}`]),
    // Keep the CLI's event thread out of Python formatters while catch reads a stop.
    "settings set frame-format ${function.name}",
    "settings set thread-format ${thread.id}",
    "settings set thread-stop-format ${thread.id}",
  ]
  fs.writeFileSync(config, JSON.stringify({
    owner: process.pid, host: target.pid, pid: inside(target.pid), root, binary: target.built, breakpoints: points, exprs: opts.exprs, match: opts.match, finish, timeout: opts.timeout, grace: 2,
    trace: process_env().IDECTL_TRACE, throw: opts.throw === true, depth: opts.depth, width: 8, size: 160, frames: 8, locals: 30,
    settings,
  }), { mode: 0o600 })
  const helper = path.join(import.meta.dir, "..", "lldb")
  // LLDB runs inside the target's PID namespace, with a /proc of that namespace. lldb-server recognises the SIGSTOPs
  // it stops threads with by their sender's pid, and the kernel reports a sender from outside the namespace as pid 0:
  // from the host, every one of its own stops looks like a new signal, and the first stop it must resume from (a
  // service forking a child) becomes an endless loop of SIGSTOP stops.
  const enter = `nsenter -t ${target.pid} -p unshare -m sh -c 'mount -t proc proc /proc && exec "$@"' lldb "$0" -b -o "$1"`
  const proc = Bun.spawn(["sudo", "-n", "sh", "-c", `timeout ${Math.ceil(opts.timeout + 60)} ${enter}; kill -CONT ${target.pid}`, lldb, `script import sys; sys.path.insert(0, ${JSON.stringify(helper)}); import catch; catch.run(${JSON.stringify(config)})`], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const err = new Response(proc.stderr).text()
  const state: { hits: Hit[]; command?: ReturnType<typeof spawn>; result?: string; strays?: number; failed?: string; stalled?: string; breakpoints: { id: number; locations: number }[]; timing: Record<string, number> } = { hits: [], breakpoints: [], timing: {} }
  let watchdog: ReturnType<typeof setTimeout> | undefined
  const decoder = new TextDecoder()
  const buffer = { text: "" }
  const handle = async (row: Record<string, unknown>) => {
    if (row.event === "attached") { state.timing.attach = Number(row.seconds); log(`attached in ${row.seconds}s`) }
    if (row.event === "breakpoints" && Array.isArray(row.rows)) {
      state.breakpoints = row.rows.filter(object).map((item) => ({ id: Number(item.id), locations: Number(item.locations) }))
      log(`breakpoints: ${state.breakpoints.map((item) => `${item.locations} location${item.locations === 1 ? "" : "s"}`).join(", ")}`)
    }
    if (row.event === "failed") state.failed = String(row.error)
    if (row.event === "exited") state.result = "exited"
    if (row.event === "fork") log(`letting LLDB handle ${row.reason} on thread ${row.tid}`)
    if (row.event === "hit") { state.hits.push(row as unknown as Hit); log("stopped on the line") }
    if (row.event === "detaching") log(`detaching from ${row.state} target`)
    if (row.event === "done") { state.result = String(row.result); state.strays = Number(row.strays); log("process released") }
    if (row.event === "ready") {
      state.timing.ready = Date.now() - clock
      log(`breakpoint armed (service held ${row.held}s); running: ${opts.cmd.join(" ")}`)
      const env = { IDECTL_URL: url || "", IDECTL_HEALTH: item.health || "", IDECTL_SERVICE: item.id }
      const child = opts.trigger ? await opts.trigger(env) : spawn(opts.cmd, env)
      state.command = child
      void child.exited.then(() => {
        fs.writeFileSync(finish, "")
        watchdog = setTimeout(() => {
          if (state.result || state.failed || !fs.existsSync(config)) return
          const stat = status(target.pid).split("\n").filter((row) => /^(State|TracerPid):/.test(row)).join(" ").replace(/\s+/g, " ")
          state.stalled = `the debugger did not finish within 14 s of the command ending (target: ${stat})`
          const pids = debuggerPids([config])
          const tracing = tracer(target.pid)
          if (tracing > 0) pids.push(String(tracing))
          if (pids.length) Bun.spawnSync(["sudo", "-n", "kill", "-KILL", ...pids])
          if (tracing > 0) Bun.spawnSync(["sudo", "-n", "kill", "-CONT", String(target.pid)])
        }, 14_000).unref()
      })
    }
  }
  try {
    for await (const part of proc.stdout) {
      buffer.text += decoder.decode(part)
      const lines = buffer.text.split("\n")
      buffer.text = lines.pop() || ""
      for (const line of lines) {
        if (!line.startsWith("{")) continue
        const row: unknown = JSON.parse(line)
        if (object(row)) await handle(row)
      }
    }
    const code = await proc.exited
    const stderr = (await err).trim()
    const took = await Promise.race([state.command ? state.command.exited : Promise.resolve(undefined), Bun.sleep(15_000).then(() => "running" as const)])
    if (took === "running") state.command?.kill()
    return { item, point: points[0] ?? { file: root, line: 0 }, points, state, code, stderr, took, clock, url, panic: opts.throw === true }
  } finally {
    fs.writeFileSync(finish, "")
    await proc.exited
    clearTimeout(watchdog)
    fs.rmSync(config, { force: true })
    fs.rmSync(finish, { force: true })
  }
}

const process_stderr = (text: string) => void Bun.write(Bun.stderr, `${text}\n`)
const process_env = () => globalThis.process.env as Record<string, string>

export function report(out: Awaited<ReturnType<typeof run>>) {
  const where = out.panic ? "a panic" : `${path.relative(root, out.point.file)}:${out.point.line}`
  const elapsed = round(Date.now() - out.clock)
  const status = out.took === "running" ? "still running (stopped by catch)" : `exit ${String(out.took)}`
  const lines: string[] = []
  if (out.state.failed && out.state.timing.ready) return { ok: false, text: `catch failed: ${out.state.failed}; command ${status}` }
  if (!out.state.timing.ready) {
    const why = out.state.failed || out.stderr.split("\n").filter(Boolean).slice(-3).join(" ")
    lines.push(`catch failed: the debugger could not attach to ${out.item.id}: ${why || `lldb exited ${out.code}`}`)
    if (/sudo/.test(out.stderr)) lines.push("The pod's process belongs to another user; attaching needs passwordless sudo (machine/setup).")
    return { ok: false, text: lines.join("\n") }
  }
  if (out.state.stalled) return { ok: false, text: `catch failed: ${out.state.stalled}; command ${status}` }
  const unresolved = out.state.breakpoints.filter((row) => row.locations === 0)
  if (out.state.hits.length) {
    out.state.hits.forEach((hit) => {
      lines.push(`${out.panic ? "PANIC at" : "HIT"} ${path.relative(root, hit.file)}:${hit.line} in ${hit.function} (thread ${hit.thread}) after ${elapsed}`)
      lines.push("stack:")
      hit.stack.forEach((row, index) => lines.push(`  #${index} ${row.replace("/workspace/", "").replace(`${root}/`, "")}`))
      if (hit.library) lines.push(`  (+ ${hit.library} library frames in the top 40)`)
      lines.push("locals:")
      if (hit.why) lines.push(`  (${hit.why})`)
      hit.locals.forEach((row) => lines.push(`  ${row.name}: ${row.type} = ${row.value}`))
      if (hit.more) lines.push(`  … ${hit.more} more`)
      if (hit.exprs.length) {
        lines.push("expressions:")
        hit.exprs.forEach((row) => lines.push(`  ${row.expr} = ${row.value}`))
      }
      lines.push(`resumed; breakpoint removed; command ${status}`)
    })
    const ok = out.panic || out.state.result === "hit" && !unresolved.length
    if (!ok) lines.push(`catch: hit ${out.state.hits.length} of ${out.points.length} Rust breakpoints`)
    return { ok, text: lines.join("\n") }
  }
  if (out.state.result === "exited") return { ok: false, text: `${out.item.id} exited while waiting for ${where}` }
  // --throw arms one name per toolchain generation: only none of them resolving means there is nothing to stop on.
  if (out.panic ? unresolved.length === out.state.breakpoints.length && unresolved.length : unresolved.length)
    return { ok: false, text: `no code at ${where} in the running ${out.item.id} binary: the line is not executable code, or belongs to a crate that binary does not use. Nothing was caught; command ${status}.` }
  if (out.state.result === "never_hit")
    return { ok: false, text: `never hit: ${out.state.strays ? `the line ran ${out.state.strays} time${out.state.strays === 1 ? "" : "s"} for other requests, none carrying the --match text; ` : ""}the command finished (${status}) and ${where} did not run in ${out.item.id} (the breakpoint was armed on ${out.state.breakpoints.length} location set${out.state.breakpoints.length === 1 ? "" : "s"}; ${out.url ? `${out.url} was reachable` : "no HTTP address to probe"}). Output tail:\n${(out.state.command?.output.text || "").trim().split("\n").slice(-6).join("\n")}` }
  return { ok: false, text: `timed out after ${elapsed}: ${where} did not run while the command ran (command ${status})` }
}

export { Refusal }
