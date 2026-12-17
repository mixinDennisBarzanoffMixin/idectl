import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const example = path.resolve(import.meta.dir, "../../example")
const src = path.resolve(import.meta.dir, "../src/catch-web.ts")
const state = { dir: "", file: "", port: 0, http: 0, proc: undefined as ReturnType<typeof Bun.spawn> | undefined }
const free = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port!
  probe.stop(true)
  return port
}

/** A real Bun process with its inspector open, as a development pod runs one. */
beforeAll(async () => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-bun-"))
  state.file = path.join(state.dir, "service.ts")
  state.port = free()
  state.http = free()
  fs.writeFileSync(state.file, `function add(n: number) {\n  const sum = n + 1\n  return sum\n}\nBun.serve({ port: ${state.http}, fetch: (req) => new Response(String(add(Number(new URL(req.url).pathname.slice(1))))) })\n`)
  state.proc = Bun.spawn(["bun", `--inspect=127.0.0.1:${state.port}/dbg`, state.file], { stdout: "ignore", stderr: "ignore" })
  const until = Date.now() + 5000
  while (Date.now() < until) {
    if (await fetch(`http://127.0.0.1:${state.http}/0`).then(() => true, () => false)) return
    await Bun.sleep(100)
  }
  throw new Error("Bun did not start the test service")
}, 10_000)

afterAll(() => {
  state.proc?.kill()
  fs.rmSync(state.dir, { recursive: true, force: true })
})

async function catching(opts: object, calls: number[]) {
  const code = `
    import { open, session, report } from ${JSON.stringify(src)}
    const pattern = /service\\.ts$/
    const link = await open("ws://127.0.0.1:${state.port}/dbg", "bun", pattern)
    await Bun.sleep(300)
    const out = await session(
      { links: [link], pattern, env: {}, label: "bun" },
      { specs: [], exprs: ["n"], timeout: 8, depth: 2, cmd: ["bun", "-e", ${JSON.stringify(`for (const n of ${JSON.stringify(calls)}) { await fetch("http://127.0.0.1:${state.http}/" + n); await Bun.sleep(400) }`)}], ...${JSON.stringify(opts)} },
      { file: ${JSON.stringify(state.file)}, line: 3 }, Date.now())
    console.log(report(out).text)
    process.exit(0)`
  const proc = Bun.spawn(["bun", "-e", code], { cwd: example, stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return out + err
}

test("without --when a Bun process stops on the first run of the line", async () => {
  expect(await catching({}, [40, 2])).toContain("n = 40")
}, 15_000)

test("--when is evaluated by Bun's inspector, so only the wanted run stops", async () => {
  const out = await catching({ when: "n === 2" }, [40, 41, 2])
  expect(out).toContain("HIT")
  expect(out).toContain("n = 2")
}, 15_000)

test("--when that no run satisfies is a never hit, not a stop on other work", async () => {
  expect(await catching({ when: "n === 999" }, [40, 2])).toContain("never hit")
}, 20_000)
