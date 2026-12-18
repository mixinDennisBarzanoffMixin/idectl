import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const example = path.resolve(import.meta.dir, "../../example")
const catcher = path.resolve(import.meta.dir, "../src/catch-web.ts")
const sourcemap = path.resolve(import.meta.dir, "../src/sourcemap.ts")

test("a Node bundle can be caught the first time a job imports it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "idectl-node-bundle-"))
  const file = path.join(dir, "piece.ts")
  const js = path.join(dir, "piece.mjs")
  const gate = path.join(dir, "run")
  const log = path.join(dir, "inspector")
  await Bun.write(file, "export function deadline(ms: number) {\n  const seconds = ms / 1_000\n  return seconds\n}\n")
  const build = await Bun.build({ entrypoints: [file], sourcemap: "inline", target: "node" })
  expect(build.success).toBe(true)
  await Bun.write(js, build.outputs[0])
  const worker = Bun.spawn(["node", "--inspect=127.0.0.1:0", "-e", `
    const timer = setInterval(async () => {
      if (!require("node:fs").existsSync(${JSON.stringify(gate)})) return
      clearInterval(timer)
      const { deadline } = await import(${JSON.stringify(pathToFileURL(js).href)})
      console.log(deadline(60_000))
      setTimeout(() => {}, 800)
    }, 25)
  `], { stdout: "ignore", stderr: Bun.file(log) })
  try {
    let url: string | undefined
    const end = Date.now() + 3000
    while (!url && Date.now() < end) {
      url = (await Bun.file(log).text()).match(/ws:\/\/127\.0\.0\.1:[^\s]+/)?.[0]
      if (!url) await Bun.sleep(25)
    }
    expect(url).toBeDefined()
    const cmd = Bun.spawn(["bun", "-e", `
      import { open, session, report } from ${JSON.stringify(catcher)}
      import { inline } from ${JSON.stringify(sourcemap)}
      const js = ${JSON.stringify(js)}
      const pattern = /piece\\.mjs$/
      const link = await open(${JSON.stringify(url)}, "node", pattern)
      const out = await session(
        { links: [link], pattern, label: "node", env: {} },
        { specs: [], exprs: ["ms", "seconds"], timeout: 5, depth: 0,
          cmd: ["touch", ${JSON.stringify(gate)}] },
        { file: ${JSON.stringify(file)}, line: 3, bundle: { map: inline(await Bun.file(js).text()), at: Bun.pathToFileURL(js) } }, Date.now())
      console.log(report(out).text)
    `], { cwd: example, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(cmd.stdout).text(), new Response(cmd.stderr).text(), cmd.exited])
    expect(code).toBe(0)
    expect(err + out).toContain("ms = 60000")
    expect(out).toContain("seconds = 60")
    expect(out).toContain("return seconds")
  } finally {
    worker.kill()
    await worker.exited
    await rm(dir, { recursive: true, force: true })
  }
}, 10_000)
