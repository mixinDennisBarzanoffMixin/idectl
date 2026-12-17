import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const cli = path.resolve(import.meta.dir, "../src/cli.ts")
const example = path.resolve(import.meta.dir, "../../example")
const file = path.join(example, "web/src/total.ts")
const state = { server: undefined as ReturnType<typeof Bun.serve> | undefined, browser: undefined as ReturnType<typeof Bun.spawn> | undefined, dir: "", port: 0 }

/** A real Chromium with a debugging port, showing a page whose module is served with an inline source map. */
beforeAll(async () => {
  const built = await Bun.build({ entrypoints: [file], sourcemap: "inline", target: "browser", minify: false })
  const code = await built.outputs[0].text()
  state.server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/src/total.ts") return new Response(code, { headers: { "content-type": "text/javascript" } })
      return new Response('<script type="module">import { total } from "/src/total.ts"; window.run = (n) => total([{ name: "a", price: n }, { name: "b", price: 2 }], "hunter2")</script>', { headers: { "content-type": "text/html" } })
    },
  })
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-chromium-"))
  state.port = 20000 + Math.floor(Math.random() * 20000)
  state.browser = Bun.spawn(["chromium", "--headless=new", "--no-sandbox", `--user-data-dir=${state.dir}`, `--remote-debugging-port=${state.port}`, `http://127.0.0.1:${state.server.port}/`], { stdout: "ignore", stderr: "ignore" })
  const until = Date.now() + 15_000
  while (Date.now() < until) {
    const list = await fetch(`http://127.0.0.1:${state.port}/json/list`).then((res) => res.json() as Promise<{ url: string }[]>, () => [])
    if (list.some((row) => row.url.startsWith(`http://127.0.0.1:${state.server!.port}`)) && (await evaluate("typeof window.run").catch(() => "")) === "function") return
    await Bun.sleep(200)
  }
  throw new Error("Chromium did not open the test page")
}, 30_000)

afterAll(() => {
  state.browser?.kill()
  state.server?.stop(true)
  fs.rmSync(state.dir, { recursive: true, force: true })
})

async function evaluate(code: string) {
  const list = (await (await fetch(`http://127.0.0.1:${state.port}/json/list`)).json()) as { url: string; webSocketDebuggerUrl: string }[]
  const ws = new WebSocket(list.find((row) => row.url.startsWith(`http://127.0.0.1:${state.server!.port}`))!.webSocketDebuggerUrl)
  await new Promise((resolve) => (ws.onopen = resolve))
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: code } }))
  const answer = await new Promise<{ data: string }>((resolve) => (ws.onmessage = resolve as never))
  ws.close()
  return JSON.parse(answer.data).result.result.value as string
}

async function catching(args: string[], command: string) {
  const proc = Bun.spawn(["bun", cli, "catch", file + ":" + args[0], ...args.slice(1), "--cdp", `http://127.0.0.1:${state.port}`, "--", "bun", "-e", command], { cwd: example, stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code: proc.exitCode }
}

const trigger = (n: number) => `await fetch("http://127.0.0.1:${state.port}/json/list").then((r) => r.json()).then(async (l) => { const ws = new WebSocket(l.find((x) => x.url.startsWith("http://127.0.0.1:${state.server?.port}")).webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r)); ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "window.run(${n})" } })); await new Promise((r) => setTimeout(r, 400)); ws.close() })`

test("catch stops a running page on a source line and reads real values, then lets go", async () => {
  const line = fs.readFileSync(file, "utf8").split("\n").findIndex((row) => row.includes("sum += line.price")) + 1
  const run = await catching([String(line), "--expr", "line.price", "--expr", "lines.length", "--timeout", "10"], trigger(40))
  expect(run.out).toContain(`HIT web/src/total.ts:${line} in total`)
  expect(run.out).toContain("sum += line.price")
  expect(run.out).toMatch(/sum: number = 0/)
  expect(run.out).toContain("line.price = 40")
  expect(run.out).toContain("lines.length = 2")
  expect(run.out).toContain("resumed; breakpoint removed")
  // The names and values of credentials are never printed.
  expect(run.out).toContain("password: string = <redacted>")
  expect(run.out).not.toContain("hunter2")
  // The page runs again: nothing is left paused or armed.
  await evaluate("window.run(1)")
  expect(run.code).toBe(0)
}, 30_000)

test("--when is a condition the page evaluates, so only the wanted run stops", async () => {
  const line = fs.readFileSync(file, "utf8").split("\n").findIndex((row) => row.includes("sum += line.price")) + 1
  const run = await catching([String(line), "--when", "line.name === 'b'", "--expr", "line.price", "--expr", "sum", "--timeout", "10"], trigger(40))
  expect(run.out).toContain(`HIT web/src/total.ts:${line} in total`)
  // The first line (price 40) did not stop; the second did, with the first already added.
  expect(run.out).toContain("line.price = 2")
  expect(run.out).toContain("sum = 40")
}, 30_000)

test("--match skips a hit that does not carry the text, and says so when none does", async () => {
  const line = fs.readFileSync(file, "utf8").split("\n").findIndex((row) => row.includes("sum += line.price")) + 1
  const run = await catching([String(line), "--expr", "line.price", "--match", "nothing-like-this", "--timeout", "10"], trigger(5))
  expect(run.code).toBe(1)
  expect(run.out).toContain("never hit")
  expect(run.out).toContain("none carrying the --match text")
}, 30_000)

test("a line the command never reaches is reported as never hit", async () => {
  const line = fs.readFileSync(file, "utf8").split("\n").findIndex((row) => row.includes("const label")) + 1
  const run = await catching([String(line), "--timeout", "10"], "1")
  expect(run.code).toBe(1)
  expect(run.out).toContain("never hit")
}, 30_000)

test("a module the page has not loaded says so", async () => {
  const proc = Bun.spawn(["bun", cli, "catch", path.join(example, "web/src/index.ts") + ":1", "--cdp", `http://127.0.0.1:${state.port}`, "--", "true"], { cwd: example, stdout: "pipe", stderr: "pipe" })
  const out = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(1)
  expect(out).toContain("web/src/index.ts is not loaded in http://127.0.0.1")
}, 30_000)
