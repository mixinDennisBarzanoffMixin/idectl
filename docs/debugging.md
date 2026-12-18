# Debugging with idectl

Commands below are written as `idectl`; use the project's `cli` entry from `idectl.json` (for example `./script/idectl`). Every command prints JSON on stdout and errors as JSON on stderr. `idectl --help` lists the syntax.

Agents use `catch` only (below). Everything under "IDEs and the plugin" and "Services without a session" is for a person who starts RustRover or WebStorm themselves. `debug up`, `debug down`, `route`, `unroute` and `debug start SERVICE` were removed: they built a second copy of a service and swapped it in with Telepresence (87 s to 6 min).

### Stopping at an error: `catch --throw`

`catch --throw --service NAME -- COMMAND` stops a Rust service at the first panic (every panic passes `rust_panic_with_hook`), reads the first frame of our own code under it and prints its stack and locals. `catch --throw [--cdp URL] -- COMMAND` stops the Dev app (or a CDP endpoint) at the first uncaught exception or unhandled promise rejection and prints the error with its origin (`THROWN TypeError: … | at demo (…)`), stack and locals. Errors a service returns rather than panics are not caught: catch the line that builds the error with `FILE:LINE`.

## IDEs and the plugin

`idectl open PATH` selects WebStorm, RustRover or Android Studio (a component with a `pubspec.yaml`) for the component, generates a small IDE project, and waits up to 20s; exit 2 means it is still starting. A Rust project indexes its whole Cargo workspace, so sibling crates are searchable.
`open` installs the lifecycle plugin (built from this repository's `plugin/` with the installed RustRover) and the Debugger MCP plugin. The first build runs in the background: `wait plugin --ide rustrover --json`, then repeat `open`. An IDE already running with an older plugin must be closed before it can install. `plugin retry` retries a failed build after you fix the cause in its log. Automatic installation supports Linux and 263-series IDEs.
WebStorm projects include linked `workspace:` dependencies transitively. Shared browser code must be a local project source for its sourcemaps and breakpoints to bind correctly; URL mappings alone are insufficient. Missing workspace links fail project generation and require installing the workspace dependencies.
`doctor` checks the IDE, both MCP servers, the plugin, the selected project and the environment adapter. With several open projects it returns `selection_required` and the exact commands to choose one; `doctor --service NAME` selects a service's project.
Shared run configurations in the checkout's `.run` are copied into the IDE project; `open` reloads them in an already-open project. They contain no environment values.

## Managed sessions

`idectl debug up NAME`, then `wait session NAME --json`, starts the frontend in WebStorm and the service in RustRover, routes the environment's frontend and service traffic to them, opens the browser at the configured URL and runs the login hook. The wait returns as soon as the session is ready, paused or failed (60s maximum; `--timeout` for shorter checks).
The ready result includes a `preview` recipe: call T3 `preview_status`, then `preview_open` with `preview.arguments`, even when status says `available:false` and `tabId:null`. Read controls with `preview_snapshot` and click with `preview_act({action:"click",tabId,locator:"aria-ref=<ref>"})`. `debug browser --service NAME` returns the recipe again. Use the ready result's `browser.context` arguments for frontend debugger commands, including breakpoints in shared frontend source.
If a startup breakpoint pauses a service, the wait reports `paused` and the resume command.
Only one managed session can own the frontend at a time. Existing debug processes and routes are reused and left running.
`debug down NAME`, then `wait session NAME --until stopped --json`, cleans up: `cleanup` goes `requested`, `running`, `complete`. Cleanup closes the owned browser, stops owned debug sessions, removes owned routes and persists IDE breakpoint settings. Each launch and stop reports its creation timestamp so retries can be identified.

A service's `ide` (`idectl.json`) chooses its debugger: RustRover for Rust binaries, WebStorm for Node and Bun run configurations. `--service NAME` selects that IDE and project; everything else on this page applies to both.

Routing modes, from each service's `mode`:

Kubernetes launches reuse the persistent Telepresence connection after checking its context, namespace, mapped namespace, root daemon and manager. Stopping a debug session leaves that connection running. A failed status probe or a connection to another environment fails without disconnecting it. Only a disconnected daemon runs `connect`; session progress reports its current startup phase while root-daemon/DNS setup completes.

- `intercept`: the environment keeps its own copy running while its traffic goes to the IDE process. Use `route NAME` / `unroute NAME` to do this manually once a local service is ready.
- `replace`: the environment's copy is stopped before the local process starts and restored after it stops. While it waits, the session's `detail` reports the workload's pods, so a disruption-budget wait is distinguishable from a stall. Use it for queue workers. Only `debug up NAME` starts such a service, because the session owns the stop and restore; other launches return `environment_repair_required`. That error means stop and request repair, not retry or launch manually.

To trigger and track a request across a breakpoint, run `debug request NAME /PATH`. It returns an ID immediately; inspect the pause, resume, then `wait request ID --json` reads that response. Requests are GETs and stay pending while the session is active; `--timeout` sets a limit up to 60s.

## Catch a line in a running service

`catch FILE:LINE [--expr EXPR]... [--service NAME] [--timeout SECONDS] [--ready SECONDS] -- COMMAND...` stops a Rust service (a browser-code file takes `--cdp URL` and `--target TEXT` instead, below) on one line while COMMAND runs. It does not start, build, swap or route anything: a development pod's build supervisor already compiled the service and runs it, and containers are ordinary processes on the host, so `catch` finds the pod's process by its command line, reads the pod's binary and debug info from the host-mounted target directory, attaches the Rust-aware LLDB at `/usr/local/bin/veritly-lldb` as root (`sudo -n`; the process belongs to the pod's user) and detaches when done. LLDB runs inside the process's PID namespace (`nsenter -p`, with a private `/proc`): from the host, lldb-server cannot recognise its own thread-stopping SIGSTOPs (their `si_pid` arrives as 0) and loops on them forever at the first stop it has to resume from, such as the service forking a child. `$IDECTL_URL` and `$IDECTL_HEALTH` give COMMAND the service's address. Source paths are mapped from the pod's `/workspace` to the checkout.

It prints the hit (`file:line`, function, thread), the application stack with a count of library frames, locals and each `--expr`. Values are read as values: the Rust pretty-printers of the toolchain that built the process are loaded (the 1.96 ones only through their `lldb_commands` list), and strings in any form (`String`, `Box<str>`, `Arc<str>`, `Cow`, `Bytes`, `Vec<u8>`), `Uuid`, `chrono`/`time` timestamps, `Duration`, `serde_json::Value`, `HashMap`/`BTreeMap`/sets with their entries and enums with their payload print as text; `Arc`/`Rc` and references show what they hold, to a depth of 3 (`--depth`), 8 children and 160 characters; names and types that look like secrets (token, password, credential, cookie, key, session id, env) and values that look like keys or credentials print `<redacted>`. A frame with no locals says why on one line (its crate was built with line tables only, has no debug info, was inlined, or has nothing in scope). `cli/lldb/test.sh` runs a fixture program holding each of those types under LLDB and fails if one reads wrong; the Veritly check-debugger runs it.

Failures say which thing happened: `still compiling` (the pod's supervisor has not built the current source; `--ready` bounds the wait), `build failed` with the rendered compiler errors, `service not reachable` (the service's address answers 5xx from the mesh, not from the service), `busy` (another debugger is attached), `no code at FILE:LINE` (not executable code in that binary), `never hit` (the command finished and the line did not run) and `timed out`. Nothing is left behind: the breakpoint is removed and the process continues even when the command fails; `--timeout` bounds how long the process can be held. A line that other traffic also reaches (a probe, the open app) can be hit by that traffic first: `--match TEXT` ignores every hit whose locals and expressions do not contain TEXT (an id your request carries), resumes it and keeps waiting; "never hit" then says how many other requests ran the line.

A shared crate is compiled into several services; the one built from the workspace that holds the file wins, otherwise pass `--service`.

### Catch a line in browser code

With a `.js`/`.ts`/`.jsx`/`.tsx` file, `catch` stops the page that is already open instead: the desktop shell through its debug bridge (`frontend.bridge` in `idectl.json` names the file the running shell writes its loopback address and token to), or any Chrome DevTools Protocol endpoint with `--cdp http://127.0.0.1:PORT` (a debug browser, a Node or Bun inspector; `--target TEXT` picks the page by URL or title). Nothing is launched, swapped or opened, and no IDE is needed. The module must already be loaded in the page (`not loaded` says which URL it looked for): open the screen that uses it, then catch.

The source line is mapped through the source map the dev server sent with the module (`sources` and `sourcesContent` inline, as Vite serves it), so `FILE:LINE` is the line in the source; a line without code lands on the next one that has some and says so. Output is as for Rust: `HIT file:line in function`, the source line, the stack (mapped back to source lines where the module has a map), locals of the local and closure scopes, each `--expr` (evaluated in the stopped frame, so a `const` not yet assigned reports its temporal dead zone) and `resumed`. Objects print to `--depth` (3), 8 children each; functions print as `ƒ name`; names that look like secrets and values that look like tokens print `<redacted>`. `--match TEXT` ignores hits whose locals and expressions do not contain TEXT, as for Rust; `--when EXPR` is a condition the page (or the Node or Bun process) itself evaluates before stopping (`project.id === "project_…"`), which is far cheaper for a line that runs thousands of times. `--script URL_REGEX` names the script when the file is not served from the app's own URL (a Node or Electron main-process bundle, mapped through its linked `.map` file: `--cdp http://127.0.0.1:9229 --script 'out/main\.js$'`; `kill -USR1` the Electron main process to open that inspector).

The page is held only while the values are read and is always let go, including when the client dies: the bridge resumes a page left paused and switches the debugger off, which drops the breakpoint. The command should do the real thing (`./script/veritly-debug electron click SELECTOR`, `electron js CODE`, an in-app navigation); after it exits `catch` waits 5 s more for work that runs later, within `--timeout`. A Node or Bun service of a development pod is named in `idectl.json` (`node`) and needs no `--cdp` (next section).

### Catch a line in a Node or Bun service, or in the AI's Python

`idectl.json` lists the Node and Bun processes of development pods under `node` (`workload`, `runtime`, `match` for their command line, the inspector `port` of a Bun service, and the source `paths` they run); a `.ts` file under such a path selects the service, and `--service NAME` settles a file two of them run. The local chart starts Bun with `--inspect=127.0.0.1:PORT/dbg` and the data-pool's Node workers with `--inspect-port=127.0.0.1:PORT` (debug builds), which listens only after SIGUSR1: `catch` signals each worker (`sudo -n kill -USR1`), finds the pod from the workload's label, and reaches the pod's loopback inspector with `kubectl port-forward`. Nothing is built or restarted and production values have neither flag. It then runs the same stop-read-resume session as for browser code over every worker of the pod (a line stops in whichever runs it); a script without a source map (Node strips types in place, so lines are unchanged) is mapped one to one, and Bun's inline map is used for the rest. `catch --throw --service NAME -- COMMAND` stops at the first uncaught exception.

The `python` section names the service that starts the AI's sandboxes and where the SDK lives. A sandbox is a gVisor pod with no network and no debugger port, so `catch FILE.py:LINE [--expr E] [--match T] -- COMMAND` leaves an ask under `.veritly/ide/catch` that the runner (started with `"catch": true` by the local chart only, never by production values) passes to the next sandbox run; the sandbox traces only that file (`sys.settrace`, so other files cost nothing), reads the first frame on the line (locals, `--expr`, the stack, secrets redacted) and sends it back in the run's final frame, which the runner writes next to the ask. `--throw --service python` reads the frame an uncaught SDK or model error left. `COMMAND` makes the real python call, for example `bun packages/veritly-browser/mcp/outside.ts PROJECT --code '...'`. A sandbox that dies before it answers reports nothing.

### Catch a piece or bundle with --script

A Node service whose code runs from a bundle (the Activepieces pieces under `dist/src/index.js`) takes `--script REGEX` for the bundle's URL; its source map (`--sourcemap=linked`) leads back to FILE.

### Catch a Bun started on the host

A Bun process started directly on the machine has no pod to find, so `--cdp` names its inspector. Bun lists no targets (its `/json/list` is empty) and, unless started with a path, picks a random socket path that it prints on stderr: pass that `ws://HOST:PORT/PATH` as `--cdp`, or start the process with `bun --inspect=127.0.0.1:PORT/PATH x.ts` and pass `--cdp http://127.0.0.1:PORT/PATH`. The file is matched by its own path, so `catch /abs/or/relative/x.ts:LINE --cdp ... -- COMMAND` needs no `--script`. The address of a plain `bun --inspect` without its path is refused with that explanation.

For a one-shot script started with `bun --inspect-wait=127.0.0.1:PORT/PATH x.ts`, add `--wait` to `catch` with the direct `--cdp` inspector URL. Catch sets a pending breakpoint at module entry, starts the waiting script, then uses its source map to stop on the requested line.

### Catch a line of PL/pgSQL

`catch FILE.sql:LINE [--expr VARIABLE]... [--match TEXT] -- COMMAND...` stops the local cluster's Postgres inside a function while COMMAND runs. The file's line must be inside a `CREATE [OR REPLACE] FUNCTION ... AS $$ ... $$` body; it is mapped to the function and to a line of its body, and the function is found in the `veritly` database by name and body text (`not deployed` says when no function has that body: the migration has not run, or a later one replaced it). The local Postgres image carries EDB's pldebugger (`docker/Dockerfile.postgres-debug`, `plugin_debugger` preloaded; local only). pldebugger stops only sessions of the database its listener is in, so for the length of the catch `pldbgapi` is created in the app's database in a schema `pldebugger` and dropped again afterwards. A global breakpoint stops the next session that reaches the line; `catch` prints the arguments and variables (`arg` marks arguments), the stack, each `--expr` (a variable or argument name), then continues the backend and drops the breakpoint. DO blocks and functions the command itself creates have no function to stop in beforehand.

## Services without a session

Use the CLI to launch services: the IDE's Run button does not apply the environment, file-backed credentials or routing.
`debug start NAME` returns a supervised job immediately; `debug jobs --ide rustrover` shows preparation, `compiling` while Cargo is active, then the running session and readiness. `debug cancel NAME --ide rustrover` stops it, and its private credential files are removed after the process stops. `wait NAME --json` exits 0 when ready, 2 while starting or paused, and 1 if it failed or stopped. If the supervisor exits, `debug recover NAME --ide rustrover` reattaches only when it can identify the original build or session; check `debug jobs` before retrying.
Start the frontend alone with `debug start frontend --ide webstorm` and stop it with `debug cancel frontend --ide webstorm`.
IDE lifecycle IDs and debugger session IDs are distinct. A launch timeout means the outcome is unknown: check `jetbrains status` or `debug sessions` before starting again. An IDE build can run before a debugger session appears; `debug builds --ide rustrover` shows it.

`debug start NAME` accepts a service name for any IDE: it runs the project's preflight, then starts that service's run configuration under the debugger. For a Flutter configuration it first selects the service's `device` (or `--device ID`) in the IDE. A Flutter session is named after its device ("App (Pixel 8)"); `--service NAME` still selects it.

`debug reload` applies edits made on disk without ending debug sessions: running Flutter apps hot-reload through the Flutter plugin (the IDE re-reads the files first), and each Dart service with `vmService` reloads through its VM service. `--service NAME` limits it to one; `debug restart` hot-restarts Flutter apps. Breakpoints stay set. In a Dart run configuration the options are named `VMOptions` and `arguments`; other names are ignored without an error.

## Breakpoints and inspection

Arm breakpoints before triggering the operation. In JavaScript and TypeScript a line breakpoint binds to the first statement on its line: break inside a named method or a multi-line handler body, since a one-line arrow function or an object literal binds to its registration, which already ran. Set request breakpoints inside the registered handler; router construction runs at startup. To find which handler a UI action calls, set a `--once` breakpoint in the service's shared request middleware, trigger the action, read the path with `debug text` (below), resume, then break in that route's handler. Optional JSON arguments are read from stdin only when you pass `-`. `breakpoint set FILE LINE --once` is consumed at the first hit; resume before rearming it. `--condition EXPRESSION` narrows shared code; in Rust prefer scalar fields, since string equality or method calls may not evaluate, and an accepted condition is not proof of evaluation. Rust files select RustRover automatically.
Both IDEs use `debug status|wait|stack|vars|eval|step-over|resume|stop`; `--service NAME` selects the service's project and active session, `--session ID` another session. Commands without a file or service need `--project`, `--ide`, `--service` or `--port`.
`debug inspect` returns the stack and frame variables; `debug vars` lists the selected frame's variables, including WebStorm scope groups. While WebStorm is paused, select its browser session with `--ide webstorm --session ID` and inspect before resuming; a paused page cannot run JavaScript.
Steps wait for the resulting pause. Frontend steps and waits return early when the related managed backend is paused, with inspect and resume commands. Rust steps use native IDE actions and recover through library and line-zero stops within the deadline and a 32-step limit; breakpoints, exceptions and thread changes stop recovery, and `filtering` reports what was skipped. Raw `mcp call step_into|step_over|step_out` bypasses this.
Native Rust evaluation reads fields but cannot call methods such as `uri().path()`. Descend through fields until a scalar appears; an enum's variant is in the result's `type`: `debug eval request.head.method.0 --service NAME` returns type `Inner::Get` for an axum request's method. For text stored as a pointer and length, `debug text POINTER LENGTH` decodes up to 256 bytes, for example `debug text request.head.uri.path_and_query.data.bytes.ptr request.head.uri.path_and_query.data.bytes.len --service NAME` for an axum request path. Avoid expanding header maps, which can contain credentials.
To cross a Rust `.await`, prefer a breakpoint on the next application statement, then resume and wait. Async stepping can revisit a line and the same worker thread can run different requests, so check request values at each stop.
On a `debug wait` timeout the CLI reports the app mount state, enabled breakpoint count and browser error groups; pass `--url URL` if the browser configuration does not identify its URL.
Remove stale session-owned breakpoints; preserve disabled IDE-default or user-owned exception breakpoints.

`debug console '{"lines":20}'` reads the selected session's retained console, including Bun's terminal-backed output.

Browser launches reject a second active IDE session for the same recorded CDP endpoint, including sessions in other open projects. Reuse the project and session selectors in the error. Read suspension state and expressions through the IDE; status and wait do not open a second protocol debugger to inspect the pause.

## JetBrains tools

`jetbrains tools [FILTER]` lists the IDE's tools, `jetbrains schema TOOL` shows arguments, and `jetbrains call TOOL JSON` calls one (`-` reads JSON from stdin, `--full` removes the output limit, `--timeout SECONDS` changes the deadline). Use `search_text` or `search_symbol` to locate code; `paths` filters are relative to the generated project's content root (for Rust, the Cargo workspace, so `server/src/**` rather than `src/**`), and omitting them searches everything. Then read code with ordinary file tools: the IDE's `read_file` can elide lines despite `offset` and `limit`, and its file tools only see the generated project's content root, so pass absolute paths. `debug commands [TOOL]` lists debugger tools with their CLI aliases; raw tool names use underscores.

## Browser checks

### Processes a service spawns itself

A service that starts short-lived child processes (a Node driver per request) cannot be attached to by the IDE that runs the service. Declare the child's debugger in `idectl.json` and have the spawner read its inspect port from the declared file:

```json
"attach": { "drivers": { "project": "packages/x/drivers", "configuration": "Drivers", "port": "9229", "file": ".state/inspect" } }
```

The configuration is a WebStorm `ChromiumRemoteDebugType` run configuration on that port with `restartOnDisconnect="true"`, so one session catches every process the service spawns. `debug attach NAME` writes the port file, opens the project and starts the session; `debug detach NAME` removes the file first, then stops the session through `idectl_run_stop`. Stop it only that way: the debugger API's stop is treated as a dropped connection and the session reconnects. Spawned processes pause at start until a debugger connects, so always detach.

To debug a browser without a session, use `open PATH --url URL` and start the returned configuration, then pass its `browser.endpoint` as `debugEndpoint` to T3 `preview_open`. The IDE owns the JavaScript Debug session. Chrome remote attach uses an exclusive debugger channel and is rejected: sharing that connection with browser automation can leave stale suspension frames that cannot evaluate expressions.
`ready PATH --url URL` checks each stage through the app's first render, using the frontend's `mounted` expression. It proves rendered content, not authentication or backend readiness.
`test browser --ide webstorm --project PROJECT --url URL` reloads the app and exercises a breakpoint, inspection and a step; it needs a running session with no enabled breakpoints and resumes it afterwards.

### Shell scripts and mixed breakpoints

`idectl catch script.sh:64 --expr kind --expr charge -- ./script.sh ARG` reads Bash variables immediately before the shell executes the line. Use a variable name, positional parameter or `$?` as an expression. The trigger receives a temporary `BASH_ENV` so functions, subshells and child Bash scripts can report stops. A directly invoked script with a `/bin/sh` shebang runs under Bash for the catch. Use `bash script.sh` explicitly when calling it from a command chain. Lines inside an embedded awk program can be observed at the shell's awk invocation.

Pass several `FILE:LINE` arguments to arm them before running one command. Each breakpoint reports its first matching stop and a missed breakpoint makes the catch fail. The first debugger's service address takes precedence when the trigger uses `IDECTL_URL`. For a local Bun process that already loaded its script, pass its inspector WebSocket URL to `--cdp`.

Host Python scripts outside the configured sandbox SDK use `catch FILE.py:LINE [FILE.py:LINE ...] -- python3 script.py`. The command inherits a temporary `PYTHONPATH` site hook: it pauses at each requested line until catch reads the frame, then resumes (a dead controller releases it within five seconds). Normal site initialization is required; `-S` and isolated mode cannot load the hook and report a missed breakpoint. SDK paths keep using the runner debugger.
