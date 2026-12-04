import fs from "node:fs"
import { content, field, object, projects, quote, record, rows, rpc } from "./core"
import type { Endpoint } from "./core"

/** A second IDE session can keep pausing the same browser after this project's breakpoints are removed. */
export async function owner(ide: Endpoint, project: string, configuration: string) {
  const file = record(project)
  const state: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined
  const peers = projects(ide).filter((peer) => {
    if (peer === project) return true
    const file = record(peer)
    const other: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined
    return object(state) && typeof state.endpoint === "string" && object(other) && other.closed === false && other.endpoint === state.endpoint
  })
  const results = await Promise.all(peers.map(async (peer) => ({
    project: peer,
    sessions: rows(content(await rpc(ide.port, "tools/call", {
      name: "list_debug_sessions", arguments: { project_path: peer },
    }, 5000)), "sessions").filter((row) => ["running", "paused"].includes(String(row.state)) && row.runConfigurationName === configuration),
  })))
  const active = results.flatMap((result) => result.sessions.map((session) => ({ project: result.project, session })))
  if (!active.length) return
  const selected = active[0]
  const id = field(selected.session, ["id", "sessionId"])
  throw new Error(`This browser already has an active ${configuration} session in ${selected.project} (${id}, ${selected.session.state}). Reuse it with --ide ${ide.id} --project ${quote(selected.project)} --session ${id}. Do not start a second debugger client; remove breakpoints or stop the owning session there.`)
}
