import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { tab } from "../src/browser"
import { pause } from "../src/pause"
import { object } from "../src/core"
import type { Json } from "../src/core"

async function client(endpoint: string, url: string) {
  const ws = new WebSocket(await tab(endpoint, url))
  const opened = Promise.withResolvers<void>()
  const pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>()
  const state = { id: 0, paused: Promise.withResolvers<void>() }
  ws.onopen = () => opened.resolve()
  ws.onerror = () => opened.reject(new Error("Test debugger connection failed"))
  ws.onmessage = (event) => {
    const data: unknown = JSON.parse(String(event.data))
    if (!object(data)) return
    if (data.method === "Debugger.paused") state.paused.resolve()
    if (typeof data.id !== "number") return
    const item = pending.get(data.id)
    if (!item) return
    pending.delete(data.id)
    if (data.error) item.reject(new Error(JSON.stringify(data.error)))
    else if (object(data.result)) item.resolve(data.result)
  }
  await opened.promise
  const send = (method: string, params: Json = {}) => new Promise<Json>((resolve, reject) => {
    const id = ++state.id
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send("Debugger.enable")
  return { ws, send, state }
}

test.skipIf(!Bun.which("chromium"))("diagnoses a real debugger statement without resuming or retaining the inspector", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response("<!doctype html><script>window.ready=true</script>", { headers: { "Content-Type": "text/html" } }),
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-pause-"))
  const url = `http://127.0.0.1:${server.port}/`
  const proc = Bun.spawn([Bun.which("chromium")!, "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", `--user-data-dir=${dir}`, url], { stdout: "ignore", stderr: "ignore" })
  const state: { ws?: WebSocket } = {}
  try {
    const file = path.join(dir, "DevToolsActivePort")
    const until = Date.now() + 3000
    while (!fs.existsSync(file) && Date.now() < until) await Bun.sleep(25)
    if (!fs.existsSync(file)) throw new Error("Test browser did not start")
    const endpoint = `http://127.0.0.1:${fs.readFileSync(file, "utf8").split("\n")[0]}`
    const control = await client(endpoint, url)
    state.ws = control.ws
    const evaluation = control.send("Runtime.evaluate", { expression: `debugger; window.completed=true\n//# sourceURL=${url}pause.js?secret=hidden` })
    await control.state.paused.promise
    const report = await pause(endpoint, url, {})
    expect(report.reason).toBe("debugger_statement")
    expect(report.location).toEqual({ file: `${url}pause.js`, line: 1, column: 1 })
    expect(JSON.stringify(report)).not.toContain("hidden")
    // A second observation must still find the same pause; the first did not resume it.
    expect((await pause(endpoint, url, {})).reason).toBe("debugger_statement")
    const evidence = await pause(endpoint, url, { breakpointHit: { breakpointId: "ide-owned" } })
    expect(evidence.reason).toBe("breakpoint")
    expect(evidence.breakpoint).toBe("ide-owned")
    expect((await pause(endpoint, url, { breakpointHit: { type: "exception", breakpointId: "exception-owned" } })).reason).toBe("exception")
    await control.send("Debugger.resume")
    await evaluation
    const completed = await control.send("Runtime.evaluate", { expression: "window.completed", returnByValue: true })
    expect(object(completed.result) && completed.result.value).toBe(true)
  } finally {
    state.ws?.close()
    proc.kill()
    await proc.exited
    server.stop(true)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}, 10000)
