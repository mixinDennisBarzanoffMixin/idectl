import { tab } from "./browser"
import { object } from "./core"
import type { Json } from "./core"

function describe(data: Json, location: Json, file: string, source: string, evidence: Json) {
  if (typeof location.lineNumber !== "number" || typeof location.columnNumber !== "number")
    throw new Error("Browser pause location is invalid")
  const line = source.split("\n")[location.lineNumber]
  const statement = typeof line === "string" && /^debugger(?=\s*(?:;|}|$))/.test(line.slice(location.columnNumber))
  const reason = evidence.pausedReason === "exception" || object(evidence.breakpointHit) && evidence.breakpointHit.type === "exception" ? "exception"
    : object(evidence.breakpointHit) ? "breakpoint"
    : statement ? "debugger_statement"
    : data.reason === "Break on start" ? "startup"
    : "unknown"
  return {
    reason, protocolReason: data.reason,
    breakpoint: object(evidence.breakpointHit) ? evidence.breakpointHit.breakpointId : undefined,
    observation: "Replayed pause from a temporary inspector. Chrome does not preserve the original reason or other clients' breakpoint IDs in this event; IDE breakpoint and exception evidence takes precedence.",
    location: { file: file ? file.split(/[?#]/)[0] : "<anonymous>", line: location.lineNumber + 1, column: location.columnNumber + 1 },
    hint: reason === "breakpoint" ? "Remove the matching IDE breakpoint, then resume."
      : reason === "debugger_statement" ? "Remove the debugger statement in its owning source, then resume; removing line breakpoints does not disable debugger statements."
      : reason === "exception" ? "Inspect the exception and the IDE exception-breakpoint settings, then resume."
      : reason === "startup" ? "Disable pause on start in the owning debugger configuration, then resume."
      : "Chrome did not identify a breakpoint, exception, or debugger statement. Inspect the stack and other debugger clients; do not infer a step from this reason.",
  }
}

/** Inspect an already paused target without pausing, resuming, or retaining a debugger client. */
export async function pause(endpoint: string, url: string, evidence: Json) {
  const ws = new WebSocket(await tab(endpoint, url))
  const scripts = new Map<string, string>()
  const pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>()
  const state = { id: 0 }
  const event = Promise.withResolvers<Json>()
  const opened = Promise.withResolvers<void>()
  const fail = (error: Error) => {
    opened.reject(error)
    event.reject(error)
    pending.forEach((item) => item.reject(error))
  }
  const ready = Promise.all([opened.promise, event.promise])
  // Install the rejection handler before a connection error can arrive.
  void ready.catch(() => {})
  const timer = setTimeout(() => fail(new Error("Browser pause inspection timed out")), 3000)
  ws.onopen = () => opened.resolve()
  ws.onerror = () => fail(new Error("Browser pause inspection connection failed"))
  ws.onclose = () => fail(new Error("Browser pause inspection disconnected"))
  ws.onmessage = (message) => {
    const data: unknown = JSON.parse(String(message.data))
    if (!object(data)) return
    if (typeof data.id === "number") {
      const item = pending.get(data.id)
      if (!item) return
      pending.delete(data.id)
      if (data.error) item.reject(new Error("Browser rejected pause inspection"))
      else if (object(data.result)) item.resolve(data.result)
      return
    }
    if (!object(data.params)) return
    if (data.method === "Debugger.scriptParsed" && typeof data.params.scriptId === "string" && typeof data.params.url === "string")
      scripts.set(data.params.scriptId, data.params.url)
    if (data.method === "Debugger.paused") event.resolve(data.params)
  }
  const send = (method: string, params: Json = {}) => new Promise<Json>((resolve, reject) => {
    const id = ++state.id
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  try {
    await opened.promise
    await send("Debugger.enable")
    const [, data] = await ready
    const frame = Array.isArray(data.callFrames) ? data.callFrames.find(object) : undefined
    if (!frame || !object(frame.location)) throw new Error("Browser pause has no location")
    const location = frame.location
    if (typeof location.scriptId !== "string" || typeof location.lineNumber !== "number" || typeof location.columnNumber !== "number")
      throw new Error("Browser pause location is invalid")
    const source = await send("Debugger.getScriptSource", { scriptId: location.scriptId })
    if (typeof source.scriptSource !== "string") throw new Error("Paused script source is unavailable")
    const file = scripts.get(location.scriptId)
    if (file === undefined) throw new Error("Paused script URL is unavailable")
    return describe(data, location, file, source.scriptSource, evidence)
  } finally {
    clearTimeout(timer)
    ws.onclose = null
    ws.close()
  }
}
