import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const example = path.resolve(import.meta.dir, "../../example")
const src = path.resolve(import.meta.dir, "../src/catch-web.ts")
const state = { dir: "", file: "", fixed: 0, plain: 0, ws: "", procs: [] as ReturnType<typeof Bun.spawn>[] }
const free = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  return port
}

/** Real Bun processes started directly on the host with their inspectors open: one at a fixed path, one at a random path. */
beforeAll(async () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-host-"))
  state.file = path.join(state.dir, "loop.ts")
  state.fixed = free()
  state.plain = free()
  fs.writeFileSync(state.file, `let n = 0\nsetInterval(() => {\n  n++\n  const doubled = n * 2\n  console.log(doubled)\n}, 100)\n`)
  const fixed = Bun.spawn(["bun", `--inspect=127.0.0.1:${state.fixed}/dbg`, state.file], { stdout: "ignore", stderr: "ignore" })
  const plain = Bun.spawn(["bun", `--inspect=127.0.0.1:${state.plain}`, state.file], { stdout: "ignore", stderr: "pipe" })
  state.procs.push(fixed, plain)
  const seen = { text: "" }
  const decoder = new TextDecoder()
  const until = Date.now() + 5000
  void (async () => {
    for await (const part of plain.stderr as ReadableStream<Uint8Array>) seen.text += decoder.decode(part)
  })()
  while (Date.now() < until && !/Listening:\s+(ws:\/\/\S+)/.test(seen.text)) await Bun.sleep(50)
  state.ws = /Listening:\s+(ws:\/\/\S+)/.exec(seen.text)?.[1] ?? ""
  if (!state.ws) throw new Error("Bun did not print its inspector URL")
}, 10_000)

afterAll(() => {
  state.procs.forEach((proc) => proc.kill())
  fs.rmSync(state.dir, { recursive: true, force: true })
})

async function catching(cdp: string) {
  const code = `
    import { run, report } from ${JSON.stringify(src)}
    const out = await run({ specs: [${JSON.stringify(`${state.file}:5`)}], exprs: ["doubled"], cdp: ${JSON.stringify(cdp)}, timeout: 8, depth: 2, cmd: ["sleep", "1"] }).then(([result]) => report(result), (err) => ({ ok: false, text: err.message }))
    console.log(out.text)
    process.exit(0)`
  const proc = Bun.spawn(["bun", "-e", code], { cwd: example, stdout: "pipe", stderr: "pipe" })
  const [out] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return out
}

test("a Bun started with bun --inspect=HOST:PORT/PATH is caught by its http address", async () => {
  const text = await catching(`http://127.0.0.1:${state.fixed}/dbg`)
  expect(text).toContain("HIT")
  expect(text).toMatch(/doubled = \d+/)
}, 15_000)

test("a plain bun --inspect is caught by the ws:// URL it printed", async () => {
  const text = await catching(state.ws)
  expect(text).toContain("HIT")
  expect(text).toMatch(/doubled: number = \d+/)
}, 15_000)

test("a plain bun --inspect's address without its path says to pass the ws:// URL", async () => {
  const text = await catching(`http://127.0.0.1:${state.plain}`)
  expect(text).toContain("ws://")
  expect(text).not.toContain("HIT")
}, 15_000)
