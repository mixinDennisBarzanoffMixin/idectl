import fs from "node:fs"
import path from "node:path"
import { cfg } from "./config"
import type { Target, Service, Frontend } from "./config"
import { object, command, sockets } from "./core"
import { adapter } from "./adapter"

export function vars() {
  if (!fs.existsSync(cfg.env)) throw new Error(`${cfg.env} is required`)
  return fs
    .readFileSync(cfg.env, "utf8")
    .split("\n")
    .reduce<Record<string, string>>((all, line) => {
      const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/)
      if (!match) return all
      const raw = match[2].trim()
      all[match[1]] = raw.length > 1 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
        ? raw.slice(1, -1)
        : raw
      return all
    }, {})
}

export function port(item: Target) {
  if (!item.port) throw new Error(`${item.id} has no "port" in idectl.json`)
  const value = Number(vars()[item.port])
  if (!Number.isInteger(value) || value < 1 || value > 65_535) throw new Error(`${item.port} in ${cfg.env} must be 1..65535`)
  return value
}

export async function preflight() {
  if (cfg.preflight) await command(cfg.preflight, cfg.root, 30_000)
}

export async function health(item: Target, timeout = 500) {
  if (!item.health) throw new Error(`${item.id} has no "health" path in idectl.json`)
  const url = `http://127.0.0.1:${port(item)}${item.health}`
  const hit = await fetch(url, { signal: AbortSignal.timeout(timeout) }).then(
    (res) => ({ ok: res.ok, status: res.status }),
    () => ({ ok: false, status: 0 }),
  )
  return { ...hit, url }
}

export function kill(pid: number) {
  try {
    process.kill(-pid, "SIGTERM")
  } catch (err) {
    if (!object(err) || err.code !== "ESRCH") throw err
  }
}

async function owned(item: Service) {
  const listener = (await sockets()).find((row) => row.port === port(item))
  if (!listener?.pid) return false
  if (item.binary) {
    const target = path.join(cfg.root, item.binary)
    if (!fs.existsSync(target) || !fs.existsSync(`/proc/${listener.pid}/exe`)) return false
    return fs.realpathSync(`/proc/${listener.pid}/exe`) === fs.realpathSync(target)
  }
  // A WebStorm service has no binary of its own: its process runs from the service's project directory.
  const cwd = `/proc/${listener.pid}/cwd`
  if (!fs.existsSync(cwd)) return false
  const dir = fs.realpathSync(path.join(cfg.root, item.project))
  const at = fs.realpathSync(cwd)
  return at === dir || at.startsWith(`${dir}${path.sep}`)
}

export async function local(item: Service) {
  if (!(await owned(item))) return { ok: false, owner: false }
  return { ...(await health(item)), owner: true }
}

export async function detach(item: Target, note: (text: string) => void = () => {}) {
  await preflight()
  await adapter.connect(note)
  return { ok: true, ...(await adapter.detach(item, port(item), note)) }
}

export async function attach(item: Service | Frontend, note: (text: string) => void = () => {}) {
  await preflight()
  await adapter.connect(note)
  if (item.mode === "intercept" && "ide" in item && !(await owned(item)))
    throw new Error(`The local ${item.id} process is not listening on port ${port(item)}; run debug start ${item.id}, then wait ${item.id} --service ${item.id}`)
  // A dev server's first request can compile for longer than one probe allows; ready is judged over a few seconds, not one attempt.
  const settled = async () => {
    const until = Date.now() + 5000
    while (Date.now() < until) {
      if ((await health(item, Math.max(1, until - Date.now()))).ok) return true
      await Bun.sleep(Math.max(0, Math.min(300, until - Date.now())))
    }
    return false
  }
  if (item.mode === "intercept" && !(await settled()))
    throw new Error(`Local ${item.id} is not ready on port ${port(item)}; wait for it before routing`)
  return { ok: true, ...(await adapter.attach(item, port(item), note)) }
}
