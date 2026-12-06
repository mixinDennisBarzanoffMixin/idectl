import { cfg } from "./config"
import { content, field, object, rows, rpc } from "./core"
import type { Endpoint, Json } from "./core"
import { native } from "./jetbrains"

/** Use the IDE's Stop button for configured Node launches, including its second-press termination. */
export async function stop(ide: Endpoint, args: Json) {
  const sessions = async () => rows(content(await rpc(ide.port, "tools/call", {
    name: "list_debug_sessions", arguments: { project_path: args.project_path },
  }, 5000)), "sessions")
  const selected = (await sessions()).find((row) => field(row, ["id", "sessionId"]) === args.session_id)
  if (!selected || !Object.values(cfg.services).some((item) => item.ide === "webstorm" && item.configuration === selected.runConfigurationName)) return
  const client = await native(ide)
  try {
    const executions = async () => rows(content(await client.call("idectl_run_status", { projectPath: args.project_path }, 5000)), "runs")
    const live = (await executions()).filter((row) => row.name === selected.runConfigurationName && row.cancellable === true)
    if (live.length !== 1 || typeof live[0]?.id !== "string")
      throw new Error("Select the verified IDE execution with idectl_run_status and idectl_run_stop; this debug session has no unique execution")
    const id = live[0].id
    const request = async () => {
      const value = content(await client.call("idectl_run_stop", { id, projectPath: args.project_path }, 5000))
      if (!object(value) || value.id !== id || value.phase !== "stopping") throw new Error("IDE did not accept the selected execution stop")
    }
    const finished = async () => {
      const [all, runs] = await Promise.all([sessions(), executions()])
      return !all.some((row) => field(row, ["id", "sessionId"]) === args.session_id && ["running", "paused"].includes(String(row.state)))
        && !runs.some((row) => row.id === id && ["running", "stopping", "starting"].includes(String(row.phase)))
    }
    for (const delay of [1000, 3000]) {
      await request()
      const end = Date.now() + delay
      while (Date.now() < end) {
        if (await finished()) return { sessionId: args.session_id, status: "stopped", message: "IDE execution terminated" }
        await Bun.sleep(100)
      }
    }
    throw new Error("The selected IDE execution is still stopping; inspect idectl_run_status before starting another launch")
  } finally {
    await client.close()
  }
}
