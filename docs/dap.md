# Catching Rust over the Debug Adapter Protocol (parked)

`catch --dap` runs the one-shot catch on lldb-dap (LLVM) over DAP instead of the LLDB script (`cli/lldb/catch.py`). It is
opt-in and parked: the default stays the LLDB script. Pinned for now: lldb-dap from Debian's `lldb-19` (`/usr/lib/llvm-19/bin/lldb-dap`).

## What works

- `catch --dap packages/veritly-edge/server/src/health.rs:20 --service edge`: attach to the pod's process (1–2 s), breakpoint
  hit on a real request, stack, locals and expressions with the Rust printers (`strong=77, weak=0 {data: …}`), release.
  `check-debugger.ts --no-app` passed every service but `veritly-server` cold (data 5.6 s never-hit, gateway/host/governor 1.3–2.8 s).
- Rules learned (all in `cli/src/catch-dap.ts`):
  - the breakpoint path must be repo-relative: lldb matches it against debug-info paths as a suffix, an absolute path unresolved;
  - `attach` is answered after `configurationDone`; breakpoints go after the `initialized` event;
  - one stop arrives as one `stopped` event per thread (SIGSTOP ones and the one with `reason: "breakpoint"`): resuming on the
    first lets the process go before the line's thread is read, so the batch is gathered for 60 ms;
  - the Rust printers are imported in `postRunCommands` (in `initCommands` the import crashes lldb-dap), then the `lldb_commands`
    registrations of the pod's toolchain are run;
  - `settings set target.preload-symbols false`, or the attach freezes a big service long enough for its probe to kill it.
- Safety: the adapter runs as `sudo sh -c 'timeout N lldb-dap …; kill -CONT PID'`, and the finally block sends SIGCONT, so a dead
  idectl cannot leave the process stopped. The same wrapper is now on the LLDB-script path.

## Open

- `catch --dap` on `veritly-server` (`http/project.rs:26`) hangs: the line stops the process, nothing is read or released
  within the 40 s `--timeout`, the process stays stopped (T) until SIGCONT (kubelet then restarts it). Suspect a request
  (`disconnect` or `setBreakpoints`) that lldb-dap never answers while a thread is stopped; every await after the stop needs a
  deadline. Not found yet.
- CodeLLDB 1.12.3 (bundled LLDB, working Rust printers) attached and resolved the breakpoint but never reported the hit
  the same way (it also stops on its own SIGSTOP interrupts); not pursued after lldb-dap worked.
- Session mode, js-debug for the Dev app, `idectl.json` configurations, `machine/setup` pinning, IDEs off at boot: not started.
- Not tried: debug-that, agent-debugger, debugger-cli (the owner skipped the trial). dap-cli (roblourens) refuses CodeLLDB on linux-x64.
