import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { root, object, command, parse } from "./core"
import { cfg } from "./config"
import type { Inspected } from "./config"
import { open, sessions, Refusal, type WebOptions } from "./catch-web"
import { inline } from "./sourcemap"

/**
 * `catch FILE.ts:LINE -- COMMAND` for a Node or Bun service in a development pod (the Python runner, the MCP server, the
 * data-pool's driver workers). The pod's process is already running the mounted source; the chart starts Bun with its
 * inspector on the pod's loopback and Node workers with `--inspect-port`, which a SIGUSR1 opens on demand. `kubectl
 * port-forward` reaches the pod's loopback, so nothing is built, swapped or published, and the same stop-read-resume
 * session as for browser code runs against it.
 */
const ns = cfg.adapter.type === "kubernetes" ? cfg.adapter.namespace : ""
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")

/** The processes whose source path is the longest prefix of a file; more than one is a tie `--service` settles. */
export function owners(file: string) {
  const rel = path.relative(root, path.resolve(root, file))
  const rows = Object.values(cfg.node).flatMap((item) => item.paths.filter((dir) => rel === dir || rel.startsWith(`${dir}/`)).map((dir) => ({ item, size: dir.length })))
  const best = Math.max(0, ...rows.map((row) => row.size))
  return rows.filter((row) => row.size === best).map((row) => row.item)
}

/** The process a file runs in: `--service`, else the one that owns it. */
function find(file: string, service?: string) {
  if (service) return cfg.node[service]
  const near = owners(file)
  if (near.length > 1) throw new Refusal("service", `${path.relative(root, file)} runs in ${near.map((item) => item.id).join(" and ")}; pass --service NAME`)
  return near[0]
}

// A worker can load its piece only after a job starts. Arm the breakpoint using the
// source map from the checkout-mounted bundle before asking the worker to run the job.
async function bundles(paths: string[]) {
  const contents = await Promise.all(paths.map(async (name) => {
    const at = pathToFileURL(path.resolve(root, name))
    const js = Bun.file(at)
    if (!(await js.exists())) return
    const map = inline(await js.text())
    return map && { at, map, name }
  }))
  return contents.filter((row) => row !== undefined)
}

async function bundled(contents: Awaited<ReturnType<typeof bundles>>, file: string, script?: string) {
  const text = await Bun.file(file).text()
  const bundles = contents.flatMap((bundle) => {
    const source = bundle.map.sources.findIndex((source) => {
      const url = new URL(source, bundle.at)
      return url.protocol === "file:" && fileURLToPath(url) === file
    })
    if (source < 0) return []
    if (bundle.map.sourcesContent?.[source] !== text) {
      throw new Refusal("stale bundle", `${bundle.name} was built from different source; wait for its development build`)
    }
    return [bundle]
  })
  const pattern = script && new RegExp(script)
  const matches = bundles.length > 1 && pattern ? bundles.filter((bundle) => pattern.test(`/workspace/${bundle.name}`)) : bundles
  if (matches.length > 1) throw new Refusal("source map", `${path.relative(root, file)} runs in several bundles; select one with --script URL_REGEX`)
  if (!matches.length) throw new Refusal("source map", `no built bundle maps ${path.relative(root, file)}; check the local piece build`)
  return matches[0]
}

async function pod(item: Inspected) {
  const list = parse(await command(["kubectl", "-n", ns, "get", "pods", "-l", `app.kubernetes.io/name=${item.workload}`, "-o", "json"], root, 8000))
  const live = (object(list) && Array.isArray(list.items) ? list.items.filter(object) : []).filter(
    (row) => object(row.status) && row.status.phase === "Running" && object(row.metadata) && !row.metadata.deletionTimestamp && typeof row.metadata.name === "string" && typeof row.metadata.uid === "string",
  )
  if (!live.length) throw new Refusal("pod", `${item.workload} has no running pod; check kubectl -n ${ns} get pods`)
  const meta = live[0].metadata as Record<string, string>
  return { name: meta.name, uid: meta.uid }
}

/** The pod's processes on this host (containers are ordinary processes) whose command line holds the item's `match`. */
function running(item: Inspected, uid: string) {
  return fs.readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return []
    try {
      const args = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0")
      if (!/(^|\/)(bun|node)$/.test(args[0]) || !args.join(" ").includes(item.match)) return []
      const groups = fs.readFileSync(`/proc/${name}/cgroup`, "utf8")
      if (!groups.includes(uid) && !groups.includes(uid.replaceAll("-", "_"))) return []
      return [{ pid: Number(name), args }]
    } catch {
      return []
    }
  })
}

/** `kubectl port-forward` to the pod's loopback ports; it resolves once every local port is known. */
export async function forward(name: string, ports: number[]) {
  const proc = Bun.spawn(["kubectl", "-n", ns, "port-forward", `pod/${name}`, ...ports.map((port) => `:${port}`)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const local = new Map<number, number>()
  const decoder = new TextDecoder()
  const ready = new Promise<void>((resolve) => {
    const text = { value: "" }
    // kubectl logs every forwarded connection to stdout and exits when the pipe closes: keep reading until stopped.
    void (async () => {
      for await (const part of proc.stdout) {
        text.value += decoder.decode(part)
        for (const row of text.value.matchAll(/127\.0\.0\.1:(\d+) -> (\d+)/g)) local.set(Number(row[2]), Number(row[1]))
        if (local.size === ports.length) resolve()
        text.value = text.value.slice(-400)
      }
    })()
  })
  const err = new Response(proc.stderr).text()
  await Promise.race([ready, proc.exited.then(async () => { throw new Refusal("unreachable", `kubectl port-forward to ${name} failed: ${(await err).trim().slice(0, 200)}`) }), Bun.sleep(8000).then(() => { throw new Refusal("unreachable", `kubectl port-forward to ${name} did not start in 8 s`) })])
  return { local, stop: () => proc.kill() }
}

/** The inspector's WebSocket on a local port: Node lists it (it has a random id), Bun serves the fixed path the chart gave it. */
async function socket(item: Inspected, port: number, scripts: RegExp, label: string) {
  if (item.runtime === "bun") return open(`ws://127.0.0.1:${port}/dbg`, label, scripts)
  const list = (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) }).then((res) => res.json())) as { webSocketDebuggerUrl?: string }[]
  const url = list.find((row) => row.webSocketDebuggerUrl)?.webSocketDebuggerUrl
  if (!url) throw new Error("no inspector target")
  return open(url.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${port}`), label, scripts)
}

async function listen(pid: number, port: number, label: string, until: number) {
  const address = port.toString(16).toUpperCase().padStart(4, "0")
  const rows = new RegExp(`^\\s*\\d+: [0-9A-F]{8}:${address} [0-9A-F:]+ 0A\\b`, "m")
  let again = 0
  // Connecting before the inspector listens tears down kubectl's entire port-forward.
  while (Date.now() < until) {
    if (rows.test(fs.readFileSync(`/proc/${pid}/net/tcp`, "utf8"))) return
    if (Date.now() >= again) {
      const sent = Bun.spawnSync(["sudo", "-n", "kill", "-USR1", String(pid)])
      if (sent.exitCode !== 0) throw new Refusal("unreachable", `could not signal ${label}: sudo -n kill -USR1 failed; machine/setup gives passwordless sudo`)
      again = Date.now() + 5000
    }
    await Bun.sleep(100)
  }
  throw new Refusal("unreachable", `${label}: its inspector did not listen within 15 s of SIGUSR1`)
}

async function attach(item: Inspected, port: number, scripts: RegExp, label: string, until: number) {
  while (true) {
    const next = await socket(item, port, scripts, label).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
    if (!(next instanceof Error)) return next
    if (Date.now() > until) throw new Refusal("unreachable", `${label}: its inspector did not answer: ${next.message}`)
    await Bun.sleep(100)
  }
}

export async function run(opts: WebOptions) {
  const clock = Date.now()
  if (cfg.adapter.type !== "kubernetes") throw new Error("catch needs the kubernetes environment adapter")
  if (!opts.cmd.length) throw new Error("catch needs the command that makes the line run: catch FILE:LINE -- COMMAND ...")
  const points = (opts.throw ? [] : opts.specs).map((spec) => {
    const match = /^(.+):(\d+)$/.exec(spec)
    if (!match) throw new Error(`${spec} is not FILE:LINE`)
    return { file: path.resolve(root, match[1]), line: Number(match[2]) }
  })
  const point = points[0] ?? { file: root, line: 0 }
  const item = opts.throw ? (opts.service ? cfg.node[opts.service] : undefined) : find(point.file, opts.service)
  if (!item) throw new Refusal("service", `no Node or Bun service runs ${opts.throw ? "that" : path.relative(root, point.file)}; pass --service ${Object.keys(cfg.node).join("|")}`)
  const at = await pod(item)
  const procs = running(item, at.uid)
  if (!procs.length) throw new Refusal("not running", `${item.workload} (${at.name}) has no ${item.runtime} process running ${item.match}`)
  const ports = procs.map((row) => {
    if (item.runtime === "bun") {
      if (!row.args.some((arg) => arg.startsWith("--inspect="))) throw new Refusal("no inspector", `${item.workload} was started without --inspect: run bun run local:k8s:env-sync so the local chart restarts it with one`)
      return { pid: row.pid, port: item.port! }
    }
    const given = row.args.map((arg) => /^--inspect-port=(?:[\d.]+:)?(\d+)$/.exec(arg)?.[1]).find(Boolean)
    if (!given) throw new Refusal("no inspector", `${item.workload}'s process ${row.pid} has no --inspect-port: it is not running the current build yet (bun run local:k8s:ready --json)`)
    return { pid: row.pid, port: Number(given) }
  })
  const contents = !opts.throw && item.bundles?.length ? await bundles(item.bundles) : undefined
  const marks = await Promise.all((opts.throw ? [point] : points).map(async (point) => {
    const bundle = contents ? await bundled(contents, point.file, opts.script) : undefined
    const pattern = opts.throw ? /^$/ : !bundle && opts.script ? new RegExp(opts.script)
      : new RegExp(`^(?:file://)?/workspace/${escape(bundle?.name ?? path.relative(root, point.file))}$`)
    return { ...point, pattern, bundle }
  }))
  const pattern = new RegExp(marks.map((mark) => mark.pattern.source).join("|"))
  const label = `${item.id} in ${at.name}`
  const target = (pid: number) => `${label} (pid ${pid})`
  void Bun.write(Bun.stderr, `[+${((Date.now() - clock) / 1000).toFixed(1)}s] ${item.id}: ${ports.length} ${item.runtime} process${ports.length === 1 ? "" : "es"} in ${at.name}, attaching\n`)
  const until = Date.now() + 15_000
  if (item.runtime === "node") await Promise.all(ports.map(({ pid, port }) => listen(pid, port, target(pid), until)))
  const fwd = await forward(at.name, [...new Set(ports.map((row) => row.port))])
  try {
    const end = item.runtime === "node" ? until : Date.now() + 15_000
    const links = await Promise.all(ports.map(({ pid, port }) => attach(item, fwd.local.get(port)!, pattern, target(pid), end)))
    return await sessions({ links, env: { IDECTL_URL: "", IDECTL_SERVICE: item.id }, label }, { ...opts, plain: item.runtime === "node" }, marks, clock)
  } finally {
    fwd.stop()
  }
}
