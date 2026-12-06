import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

test("a slow healthy frontend gets its requested probe budget", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    await Bun.sleep(700)
    return new Response("ready")
  } })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-health-"))
  const file = path.resolve(import.meta.dir, "../src/service.ts")
  fs.writeFileSync(path.join(dir, "idectl.json"), JSON.stringify({
    cli: "idectl", env: ".env", state: ".state", adapter: { type: "none" },
    services: { api: { project: ".", configuration: "Api", ide: "rustrover", binary: "target/api", container: "api", health: "/", port: "PORT" } },
    frontend: { project: ".", configuration: "Frontend", browser: "Browser", url: "URL", port: "PORT", health: "/", mounted: "true" },
  }))
  fs.writeFileSync(path.join(dir, ".env"), `PORT=${server.port}\n`)
  const code = `import { health } from ${JSON.stringify(file)};
    import { needFrontend } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/config.ts"))};
    console.log(JSON.stringify([await health(needFrontend()), await health(needFrontend(), 2000)]))`
  try {
    const proc = Bun.spawn(["bun", "-e", code], { cwd: dir, stdout: "pipe", stderr: "pipe" })
    const [text, err, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    expect(status, err).toBe(0)
    const out = JSON.parse(text)
    expect(out[0]).toMatchObject({ ok: false, status: 0 })
    expect(out[1]).toMatchObject({ ok: true, status: 200 })
  } finally {
    server.stop(true)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
