import fs from "node:fs"
import path from "node:path"
import { root } from "./core"

export type Trigger = (env: Record<string, string>) => Promise<ReturnType<typeof spawn>>

export function spawn(cmd: string[], env: Record<string, string>, live = false, group = false) {
  const argv = cmd.length === 1 && /\s/.test(cmd[0]) && !fs.existsSync(path.resolve(root, cmd[0])) ? ["sh", "-c", cmd[0]] : cmd
  // Keep the command's argv when using Bash to trace a directly invoked POSIX script.
  const file = path.resolve(root, argv[0])
  const script = env.BASH_ENV && fs.existsSync(file) && fs.statSync(file).isFile() &&
    /^#![ \t]*(?:[^\s]+\/sh|\/usr\/bin\/env[ \t]+sh)(?:[ \t]+([^\r\n]+))?\r?\n/.exec(fs.readFileSync(file, "utf8").slice(0, 256))
  const child = Bun.spawn(script ? ["bash", ...script.slice(1).filter(Boolean).map((arg) => arg.trim()), "--", ...argv] : argv, { cwd: root, detached: group, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } })
  const output = { text: "" }
  const keep = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const part of stream) {
      output.text = (output.text + decoder.decode(part, { stream: true })).slice(-4000)
      if (live) await Bun.stderr.write(part)
    }
  }
  const exited = Promise.all([child.exited, keep(child.stdout), keep(child.stderr)]).then(([code]) => code)
  return { exited, output, kill: () => {
    if (!group) return void child.kill()
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err
    }
  } }
}

// Every backend arms before the command starts. Its own completion must not kill a shared command.
export async function together<T>(cmd: string[], runs: ((trigger: Trigger) => Promise<T>)[]) {
  const armed = new Map<number, Record<string, string>>()
  const gate = Promise.withResolvers<ReturnType<typeof spawn>>()
  void gate.promise.catch(() => undefined)
  let child: ReturnType<typeof spawn> | undefined
  const results = await Promise.allSettled(runs.map(async (run, index) => {
    try {
      const result = await run(async (env) => {
        armed.set(index, env)
        if (armed.size === runs.length) {
          // Keep the first breakpoint's service context. Other backends can contribute independent settings.
          const combined = Object.assign({}, ...Array.from(armed).sort(([a], [b]) => b - a).map(([, row]) => row))
          child = spawn(cmd, combined, Boolean(combined.BASH_ENV), Boolean(combined.PYTHONPATH))
          gate.resolve(child)
        }
        return await gate.promise.then((row) => ({ ...row, kill: () => {} }))
      })
      if (!armed.has(index)) gate.reject(new Error("a debugger failed before the command could start"))
      return result
    } catch (err) {
      gate.reject(err)
      throw err
    }
  }))
  if (child) child.kill()
  return results
}
