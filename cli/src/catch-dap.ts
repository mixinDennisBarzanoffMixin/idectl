import path from "node:path"
import { lldbdap, read, type Look } from "./dap"

type Emit = (row: Record<string, unknown>) => void
export type Rust = { pid: number; binary: string; root: string; file: string; line: number; exprs: string[]; match?: string; timeout: number; grace: number; depth: number; formatters: string[] }

/**
 * Attach lldb-dap (over DAP) to a running Rust process, catch one line, read it, let go. It reports through the same
 * rows the LLDB script printed (attached, breakpoints, ready, hit, done), so the caller's output does not change.
 */
export async function engine(cfg: Rust, emit: Emit, ended: Promise<void>) {
  const started = Date.now()
  const secs = () => Math.round((Date.now() - started) / 10) / 100
  const adapter = await lldbdap(cfg.pid, cfg.timeout + 60)
  const client = adapter.client
  const mark = (file: string) => (file.startsWith("/workspace/") ? file.slice(11) : file.startsWith(`${cfg.root}/`) ? file.slice(cfg.root.length + 1) : undefined)
  const look: Look = { depth: cfg.depth, locals: 30, frames: 8, exprs: cfg.exprs, mark }
  const state = { strays: 0, result: undefined as string | undefined, chain: Promise.resolve() }
  const wake: { fire: (result: string) => void } = { fire: () => {} }
  const finish = new Promise<string>((resolve) => (wake.fire = (result) => (state.result ??= (resolve(result), result))))
  try {
    await client.initializeRequest({ adapterID: "lldb-dap", linesStartAt1: true, columnsStartAt1: true, pathFormat: "path" })
    const initialized = client.waitForEvent("initialized", 30_000)
    // The attach answer comes after configurationDone, so it is awaited last.
    const attached = client.send("attach", {
      pid: cfg.pid,
      program: cfg.binary,
      sourceMap: [["/workspace", cfg.root]],
      initCommands: ["settings set symbols.enable-lldb-index-cache true", "settings set target.preload-symbols false"],
      // Imported once the target exists: in initCommands the import crashes lldb-dap.
      postRunCommands: cfg.formatters,
    })
    if (process.env.IDECTL_TRACE) client.on("output", (event) => console.error("out", JSON.stringify(event.body.output).slice(0, 300)))
    await initialized
    // LLDB matches a breakpoint's file against the paths in the debug info as a suffix: the checkout's absolute path does not match.
    const rel = path.relative(cfg.root, cfg.file)
    const set = await client.setBreakpointsRequest({ source: { path: rel }, breakpoints: [{ line: cfg.line }] })
    // One stop is reported as one event per thread (the interrupted ones say SIGSTOP, the one that ran the line says
    // breakpoint): resuming on the first would let the process go before the line's thread is read, so they are gathered.
    // The answer to a continue can wait on the next stop; the process is already running by then.
    const go = (thread: number) => Promise.race([client.continueRequest({ threadId: thread }).catch(() => undefined), Bun.sleep(1500)])
    const gathered: { reason: string; threadId: number }[] = []
    client.on("stopped", (event) => {
      gathered.push(event.body as { reason: string; threadId: number })
      if (gathered.length > 1) return
      state.chain = state.chain.then(async () => {
        await Bun.sleep(60)
        const batch = gathered.splice(0)
        const line = batch.find((row) => row.reason === "breakpoint")
        const thread = (line ?? batch[0]).threadId
        // Signals and the attach stop are not the line: let the process go on.
        if (!line) return void (await go(thread))
        // A paused process is a frozen service: reading is bounded, and what was not read in time is left out.
        const hit = await Promise.race([read(client, thread, look), Bun.sleep(5000).then(() => undefined)])
        if (!hit) {
          await go(thread)
          emit({ event: "failed", error: "reading the stopped thread took more than 5 s; the process was let go" })
          return void wake.fire("exited")
        }
        if (cfg.match && !JSON.stringify([hit.locals, hit.exprs]).includes(cfg.match)) {
          state.strays++
          return void (await go(thread))
        }
        emit({ event: "hit", file: hit.file, line: cfg.line, function: hit.function, thread: String(thread), stack: hit.stack, library: hit.library, locals: hit.locals, more: hit.more, exprs: hit.exprs })
        await go(thread)
        wake.fire("hit")
      })
    })
    client.on("terminated", () => wake.fire("exited"))
    client.on("exited", () => wake.fire("exited"))
    await client.configurationDoneRequest()
    await attached
    emit({ event: "attached", seconds: secs() })
    emit({ event: "breakpoints", rows: (set.body.breakpoints ?? []).map((row, id) => ({ id, locations: row.verified ? 1 : 0 })) })
    emit({ event: "ready", seconds: secs() })
    const limit = Bun.sleep(cfg.timeout * 1000).then(() => "timeout")
    const never = ended.then(() => Bun.sleep(cfg.grace * 1000)).then(() => "never_hit")
    await Promise.race([finish, limit, never]).then((result) => wake.fire(result))
    await state.chain
  } finally {
    await client.setBreakpointsRequest({ source: { path: path.relative(cfg.root, cfg.file) }, breakpoints: [] }).catch(() => undefined)
    // Detaching lets the process run on; the adapter is then only a process to stop.
    await client.send("disconnect", { terminateDebuggee: false }).catch(() => undefined)
    adapter.stop()
    // However it ended, a process left in a stop is let go.
    Bun.spawnSync(["sudo", "-n", "kill", "-CONT", String(cfg.pid)], { stdout: "ignore", stderr: "ignore" })
    emit({ event: "done", result: state.result ?? "timeout", strays: state.strays, seconds: secs() })
  }
}
