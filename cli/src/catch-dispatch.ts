import fs from "node:fs"
import path from "node:path"
import { root } from "./core"
import { cfg } from "./config"
import { together, type Trigger } from "./catch-trigger"
import type { WebOptions } from "./catch-web"

type Options = WebOptions & { ready: number }

export async function dispatch(opts: Options) {
  if (!opts.cmd.length) throw new Error("catch needs the command that makes the line run: catch FILE:LINE -- COMMAND ...")
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) throw new Error("catch --timeout requires positive seconds")
  const web = await import("./catch-web")
  const refused = (err: unknown) => ({ ok: false, text: `catch: ${err instanceof Error ? err.message : String(err)}` })
  if (opts.specs.some((spec) => /\.sql:\d+$/.test(spec))) {
    if (opts.specs.length !== 1) throw new Error("PL/pgSQL catch takes one FILE.sql:LINE")
    const sql = await import("./catch-sql")
    return sql.run(opts).then(sql.report, refused)
  }
  const combine = (rows: { ok: boolean; text: string }[]) => ({
    ok: rows.every((row) => row.ok), text: rows.map((row) => row.text).join("\n"),
  })
  const groups = new Map<string, { kind: string; specs: string[]; service?: string }>()
  const points = opts.throw ? [""] : [...new Set(opts.specs)]
  for (const spec of points) {
    const point = opts.throw ? "" : /^(.+):([1-9]\d*)$/.exec(spec)?.[1]
    if (point === undefined) throw new Error(`${spec} is not FILE:LINE`)
    const explicit = opts.service
    const script = /\.[cm]?[jt]sx?$/.test(point)
    const shell = point.endsWith(".sh") || (!path.extname(point) && point &&
      /^#![^\n]*[ /](?:ba)?sh(?:\s|$)/.test(fs.readFileSync(path.resolve(root, point), "utf8").slice(0, 256)))
    const node = script && !opts.cdp && (await import("./catch-node")).owners(point)
    const python = point.endsWith(".py") && cfg.python && path.resolve(root, point).startsWith(`${path.resolve(root, cfg.python.root)}${path.sep}`)
    const kind = shell ? "shell"
      : point.endsWith(".py") && !python ? "host-python"
      : python || opts.throw && explicit === "python" ? "python"
      : (script || opts.throw) && !opts.cdp && (explicit && cfg.node[explicit] || node && node.length) ? "node"
      : script || opts.throw && (!explicit || opts.cdp) ? "web" : "rust"
    const service = kind === "node" ? explicit && cfg.node[explicit] ? explicit : node && node.length === 1 ? node[0].id : undefined
      : kind === "rust" && !(explicit && cfg.node[explicit]) && explicit !== "python" ? explicit : undefined
    const key = kind === "python" ? spec : kind === "node" ? `node:${service || spec}` : kind
    const group = groups.get(key)
    if (group) group.specs.push(spec)
    else groups.set(key, { kind, specs: opts.throw ? [] : [spec], service })
  }

  if (opts.wait && (!opts.cdp || groups.size !== 1 || !groups.has("web"))) throw new Error("--wait requires one JavaScript inspector target via --cdp")
  const runs = [...groups.values()].map((group) => async (trigger?: Trigger) => {
    const args = { ...opts, specs: group.specs, service: group.service, trigger }
    if (group.kind === "shell") return (await import("./catch-shell")).shell(args)
    if (group.kind === "host-python") return (await import("./catch-host-py")).host(args)
    if (group.kind === "python") {
      const py = await import("./catch-py")
      return py.report(await py.run(args))
    }
    if (group.kind === "node") return combine((await (await import("./catch-node")).run(args)).map(web.report))
    if (group.kind === "web") return combine((await web.run(args)).map(web.report))
    const rust = await import("./catch")
    return await rust.run(args).then(rust.report, (err: unknown) => {
      if (!(err instanceof rust.Refusal)) throw err
      const kind = { build: "build failed", compiling: "still compiling", unreachable: "service not reachable" }[err.kind] || err.kind
      throw new Error(`${kind}: ${err.message}${err.detail ? `\n${err.detail}` : ""}`)
    })
  })
  if (runs.length === 1) return runs[0]().catch(refused)
  const results = (await together(opts.cmd, runs)).map((row) => row.status === "fulfilled" ? row.value : refused(row.reason))
  return combine(results)
}
