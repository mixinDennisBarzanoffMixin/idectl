import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { command, object, parse } from "../core"

export function connected(value: unknown, ctx: string, ns: string) {
  if (!object(value) || !object(value.user_daemon)) throw new Error("Telepresence returned no user daemon status; inspect telepresence status before reconnecting")
  const daemon = value.user_daemon
  if (daemon.status !== "Connected") return false
  if (daemon.kubernetes_context !== ctx || daemon.namespace !== ns)
    throw new Error(`Telepresence is connected to ${String(daemon.kubernetes_context)}/${String(daemon.namespace)}; connection preserved. Connect to ${ctx}/${ns} before debugging`)
  if (!Array.isArray(daemon.mapped_namespaces) || !daemon.mapped_namespaces.includes(ns))
    throw new Error(`Telepresence has no mapping for ${ns}; connection preserved. Inspect telepresence status`)
  if (!object(value.root_daemon) || value.root_daemon.running !== true || !object(value.traffic_manager) || !value.traffic_manager.version)
    throw new Error("Telepresence reports a connected user daemon without a ready root daemon and traffic manager; inspect telepresence status")
  if (object(value.root_daemon.dns) && typeof value.root_daemon.dns.error === "string" && value.root_daemon.dns.error)
    throw new Error("Telepresence DNS is not ready; connection preserved. Inspect telepresence status")
  return true
}

function phase() {
  const dir = path.join(os.homedir(), ".cache/telepresence/logs")
  return ["connector.log", "daemon.log"].flatMap((name) => {
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) return []
    const fd = fs.openSync(file, "r")
    try {
      const size = fs.fstatSync(fd).size
      const buf = Buffer.alloc(Math.min(size, 8192))
      fs.readSync(fd, buf, 0, buf.length, size - buf.length)
      return buf.toString().split("\n").flatMap((line) => {
        const match = line.match(/^(\S+ \S+).*?(Connecting to (?:k8s context|traffic manager|root daemon)|Connected to (?:context|OSS Traffic Manager|root daemon)|Configuring DNS IP)/)
        return match ? [{ at: match[1], text: match[2] }] : []
      })
    } finally {
      fs.closeSync(fd)
    }
  }).sort((a, b) => a.at.localeCompare(b.at)).at(-1)?.text
}

export function connection(root: string, ns: string) {
  const state: { pending?: Promise<{ context: string; namespace: string; reused: boolean; elapsed: number }> } = {}
  return (note: (text: string) => void = () => {}) => {
    if (state.pending) return state.pending
    const run = async () => {
      const start = Date.now()
      note("Checking persistent Telepresence connection")
      const [ctx, status] = await Promise.all([
        command(["kubectl", "config", "current-context"], root, 3000),
        command(["telepresence", "status", "--format", "json"], root, 5000).then(parse),
      ])
      if (!ctx) throw new Error("Select this machine's Kubernetes context before connecting")
      if (connected(status, ctx, ns)) {
        note(`Reusing Telepresence connection to ${ctx}/${ns} (${Date.now() - start}ms)`)
        return { context: ctx, namespace: ns, reused: true, elapsed: Date.now() - start }
      }
      note(`Connecting Telepresence to ${ctx}/${ns}; waiting for Kubernetes, traffic manager and root daemon/DNS`)
      const timer = setInterval(() => note(`Connecting Telepresence (${Date.now() - start}ms): ${phase() || "waiting for daemon startup"}`), 2000)
      try {
        // Cold root-daemon/DNS setup gets its own budget; healthy launches only run the fast status check.
        await command(["telepresence", "connect", "--context", ctx, "--namespace", ns, "--mapped-namespaces", ns, "--format", "json", "--progress", "quiet"], root, 25_000)
      } finally {
        clearInterval(timer)
      }
      if (!connected(parse(await command(["telepresence", "status", "--format", "json"], root, 5000)), ctx, ns))
        throw new Error("Telepresence connect returned without a healthy connection; inspect telepresence status")
      note(`Telepresence connected (${Date.now() - start}ms); connection stays up after debugging`)
      return { context: ctx, namespace: ns, reused: false, elapsed: Date.now() - start }
    }
    state.pending = run().finally(() => { state.pending = undefined })
    return state.pending
  }
}
