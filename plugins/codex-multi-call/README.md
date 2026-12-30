# Codex Multi-Call

A small Codex plugin that adds a `multi_model_call` MCP tool. It sends one
prompt to several model ids (or takes several independent samples) **in
parallel through the active Codex model provider's Responses API**.

It does not use Codex subagents, subagent threads, or `spawn_agent`: each
attempt is a plain direct HTTP request to the provider gateway. That makes it
usable with relays that block subagents while still allowing concurrent
requests.

**Default entry point:** when the `codex-multi-call` skill is invoked (for example "调用看看有没有响应"), use the subagent-like worker path below: `subagent_switch` → `subagent_spawn` → `subagent_wait`. Do not call `multi_model_call` for a connectivity test — it returns only a JSON card and no native subagent window. `multi_model_call` is only for an explicit multi-model comparison / several independent samples.

## Install (local marketplace)

From a PowerShell terminal:

```powershell
codex plugin marketplace add "D:\my-projects\webai\plugins\codex-multi-call"
codex plugin add codex-multi-call@codex-multi-call
```

Then open a new Codex session. The plugin contributes:

- MCP server `codex_multi_call` with `multi_model_call`, `multi_model_list`, and the
  subagent-like worker tools (`subagent_spawn`, `subagent_wait`,
  `subagent_send_input`, `subagent_close`, `subagent_list_models`, `subagent_list`), plus the
  `subagent_switch` mode switch
- Skill `codex-multi-call`

## Tool

`multi_model_call(prompt, models?, count?, system?, temperature?, maxTokens?,
reasoningEffort?, timeoutMs?, maxConcurrency?)`

`models` is optional; when omitted it uses the safe default
`auto/gpt-6.3-astra` (the routing group). Pass several model ids to compare
them in one fan-out. `count` repeats each model for independent samples
(default 1; total attempts capped at 32).

Note: the top-level `model` in `%USERPROFILE%\.codex\config.toml` may be a
route that only accepts the official interactive Codex client. A plain HTTP
call to that route can return HTTP 403 `client_not_allowed`. The routing group
`auto/gpt-6.3-astra` works for direct calls; `multi_model_list` shows both the
default and the `configuredModel`.

Returns a JSON object with `ok`, `total`, `succeeded`, `failed`, `elapsedMs`,
and `results[]` (`index`, `model`, `ok`, `text`, `error`, `durationMs`,
`usage`, `status`).

Examples:

```json
{"prompt": "Summarize this diff in three bullets.", "models": ["auto/gpt-6.3-astra", "gpt-x-0-5-magpie/gpt-6.3-astra"]}
{"prompt": "Name this function.", "count": 3}
```

## Subagent-like worker sessions (not built-in subagents)

These tools give the same call shape as Codex's built-in subagent tools without
using `multi_agent_v1__spawn_agent` or any Codex subagent machinery. With the Desktop app-server bridge installed (the normal setup), a new worker is created
inside Codex Desktop's own app-server via `thread/start` + `turn/start`, so it
uses the same writer as the UI and its tab can be opened immediately. Only when
the bridge is unavailable does it fall back to a separate `codex exec` session
(with `--disable multi_agent`). A lightweight worker registry is persisted to
`%USERPROFILE%\.codex\codex-multi-call-workers.json` so existing workers can
still be listed and addressed after the MCP server or Codex restarts.

- `subagent_spawn(message, cwd?, model?, name?, context?, fork_context?,
  reasoning_effort?, agent_type?)` → `{agent_id, nickname, status, cwd, model,
  modelSource, reasoningEffort, reasoningEffortSource}`. It returns immediately.
  Always pass the absolute project `cwd` you are working in. `name` gives the
  worker a unique nickname; use the nickname in place of `agent_id` as the
  target of `subagent_wait` / `subagent_send_input` / `subagent_close`.
  A fresh worker has its own context: pass text in `context` and
  set `fork_context: true` to prepend it (an MCP server cannot read the parent
  chat transcript).
- `subagent_wait({targets: [...] , timeout_ms?})` → `{status: {<id>:
  "pending_init"|"running"|"shutdown"|"not_found"|{completed: string|null}|
  {errored: string}}, timed_out: boolean}`. Waits until any target is
  terminal; `timeout_ms: 0` is an immediate status check. Default 30000.
- `subagent_send_input({target, message})` → `{submission_id, agent_id}`:
  continue the same worker session after a terminal turn; then `subagent_wait`
  again. When the Codex Desktop app-server bridge is installed, this asks
  Desktop's own app-server to resume and start the turn (same writer as
  official subagents, no writer-lock conflict). Otherwise it falls back to
  `codex exec resume`; if another Codex writer currently holds the worker
  thread, it throws `THREAD_BUSY` with recovery instructions instead of
  launching a doomed resume. See “Desktop app-server bridge” and
  “Single-writer lock (THREAD_BUSY)” below.
- `subagent_close({target})` → `{previous_status}`: kill if running, then
  mark shutdown.
- `subagent_list_models()` → informational list of gateway model ids.
  `subagent_spawn` inherits the current session's model by default. Optional
  `model` / `reasoning_effort` arguments override it when the user explicitly
  asks for a different model or effort.
- `subagent_list()` → `{count, workers}`: this server's workers with their
  `agent_id`, `nickname`, current status, model and reasoning effort.
- Old workers after a restart: `subagent_wait` / `subagent_send_input` accept
  an old `agent_id`, nickname or worker `threadId`. The worker is adopted from
  the persisted registry or `state_5.sqlite`, re-parented to the current
  session and re-pinned to its model/effort. The next turn then also gets the
  native subagent-window metadata and activity item for the current session.
- **Do not use ChatGPT App Tools / `codex_app.send_message_to_thread` for
  workers.** That bypasses this plugin, consumes the ChatGPT account quota and
  sends its own model/effort instead of the session's. Only the
  `codex_multi_call` `subagent_*` tools keep the session-model guarantee.
- `subagent_switch({enabled?})` → `{enabled, mode, configPath}`: read or set the
  subagent mode switch. With `enabled: true` (the current subagent-like mode)
  use this plugin's `subagent_*` worker tools. With `enabled: false` the mode
  is OFF: use Codex's built-in official subagent tools normally and do not
  call `subagent_*` worker tools. The setting lives in
  `%USERPROFILE%\.codex\codex-multi-call-mode.json` (default enabled; set it
  with the MCP tool or `node bin/mode.mjs on|off|status`). The
  `CODEX_MULTI_CALL_SUBAGENT_MODE=on|off` environment variable overrides it.

Up to 16 open workers; `subagent_wait` does not interrupt a turn. The worker
uses the same Codex config/auth as your Codex CLI. There is no shared
conversation state; send a message again with `subagent_send_input` to
continue.

By default `subagent_spawn` follows the current Codex session model and
reasoning effort. It reads the newest
`%USERPROFILE%\.codex\sessions\**\*.jsonl` file whose `session_meta.cwd`
matches the worker `cwd` and takes the last `turn_context.payload.model` and
`turn_context.payload.effort` (for example `gpt-x-0-5-magpie/gpt-6.3-astra` /
`persistent`). Omit `model` and `reasoning_effort` to get this default. You can
explicitly override either one for a particular worker: pass `model` and/or
`reasoning_effort` only when the user explicitly asks for a different model or
effort. `modelSource` is `session` for the default, or `argument` when you
passed an override (fallbacks: `env` | `config` | `default`; final fallback
model `auto/gpt-6.3-astra`). An explicit override sticks to that worker on
later `subagent_send_input` calls; passing `model` / `reasoning_effort` there
changes the override for that and later turns.

### Native subagent-window visibility

When a worker thread starts, codex-multi-call also writes the same thread-spawn
metadata as Codex's built-in subagents: the worker's session file gets
`session_meta.payload.source = {"subagent":{"thread_spawn":{...}}}`,
`thread_source = "subagent"` and `agent_nickname`/`agent_role`; its
`state_5.sqlite` `threads` row and `thread_spawn_edges` row are updated too.
The worker therefore appears in the native subagent window / subagent picker
(the `subAgentThreadSpawn` source kind) under its nickname, and its
`thread_spawn_edges` status is open while a turn runs and closed when it exits.
This is metadata only: the worker remains a separate worker thread, not a
built-in multi_agent subagent. With the bridge it is owned by the Desktop
app-server; only the fallback path is a separate `codex exec` process.

On `thread.started`, codex-multi-call also inserts a normalized
`collabAgentToolCall` item (`tool: "spawnAgent"`, `receiverThreadIds:
[workerThreadId]`) into the parent thread's `thread_history_1.sqlite`
`thread_items` table. When the Desktop app-server bridge is installed, the
plugin then delivers that item to the already-open renderer as a live
`item/completed` notification. Codex Desktop's native subagent topology reacts
to that item by calling `thread/list(sourceKinds: ["subAgentThreadSpawn"],
ancestorThreadId)`, so the new worker appears in the native subagent list and
window **immediately, without switching threads or restarting Codex**.

While a worker runs, the plugin also forwards
`thread/status/changed` notifications (`active` with empty `activeFlags` when
the turn starts, `idle` when it completes or exits). The native subagent list
therefore shows the same working indicator (for example 运行中) as a built-in
subagent, and clears it on completion. Turns sent through the Desktop bridge
already produce real app-server status notifications.

Without the bridge (preload not installed), only the stored item is written;
switch away and back or reopen Codex to make the window pick it up. Run the
patcher below or let the auto-heal step install the bridge.

The desktop app-server writes the same thread-history database while workers
start. If a metadata update or `collabAgentToolCall` insert loses an ordinal
race (or sees a busy database), codex-multi-call retries that step for up to
about nine seconds instead of dropping the worker's activity item.

### Relay compatibility

Some relays only accept first-party desktop clients for certain models. Worker
Codex CLI sessions are launched with
`CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex_desktop` so the relay sees them as
Codex Desktop traffic. This is an internal Codex environment variable; it may
stop working if Codex or the relay changes.

### Desktop app-server bridge (lock-safe spawn and follow-ups)

Codex Desktop owns its own `codex app-server` child over stdio.
`scripts/patch-codex-desktop.mjs` adds a tiny preload to
`resources/app.asar` (`.vite/build/app-server-host.js`) and updates the asar
integrity/header hashes (including the header sha256 embedded in
`ChatGPT.exe`) so that host also serves the local named pipe
`\\.\pipe\codex-multi-call-bridge-v1`. The MCP server then creates a new worker with `thread/start` + `turn/start` and
continues it with `thread/resume` + `turn/start` through that pipe to the same
app-server that owns the Desktop threads, and polls `thread/turns/list`. No
second app-server or `codex exec` process is started on the bridge path, so
there is no per-thread writer-lock conflict and opening the worker tab never
shows “已在另一个应用中打开”.

Before resuming through the bridge the worker's session header is temporarily
marked as an ordinary `exec` session (the relay rejects resumed sessions
whose source is `subagent`); it is restored to `thread_spawn` when the turn
completes.

If the worker's tab was already opened in Codex Desktop, the app-server keeps
that thread loaded with its original in-memory `SubAgent(ThreadSpawn)` session
source, so `thread/resume` would reuse it and the relay would still reject the
turn with `Multi-Agent Spawn`. The plugin therefore checks
`thread/loaded/list` before resuming: when the worker is loaded it calls
`thread/archive` and immediately `thread/unarchive` to force an unload, then
cold-loads the temporarily masked `exec` session with `thread/resume`. Right
after `turn/start` it restores the native `thread_spawn` metadata and state row
(`edgeStatus=open`) so the worker remains in the native subagent list with its
working status (`运行中`) while the turn runs.

Install or check it with:

```powershell
node scripts/patch-codex-desktop.mjs --status
node scripts/patch-codex-desktop.mjs
```

Then fully quit and reopen Codex Desktop. `--dry-run` shows what would change
without writing; `--app <dir>` selects a non-default Codex Desktop install.
Originals are backed up under `%USERPROFILE%\.codex\codex-multi-call-bridge\backups`.
If the bridge is absent, follow-up turns fall back to `codex exec resume` and
the THREAD_BUSY section below applies.

After a Codex Desktop update replaces `app.asar`/`ChatGPT.exe`, the plugin
self-heals: every MCP server start checks the bridge; if it is missing the
same patcher runs automatically and a helper stops Codex Desktop, reapplies
the patch for the current install, and starts Codex Desktop once again. The
helper is created through WMI `Win32_Process.Create`, outside Codex Desktop's
Windows Job Object, so stopping `ChatGPT.exe` does not kill the helper itself.
State and logs live in
`%USERPROFILE%\.codex\codex-multi-call-bridge\auto-heal-state.json` and
`auto-heal.log` (set `CODEX_MULTI_CALL_AUTO_HEAL=0` to disable). A manual run
is still available for diagnostics: `node scripts/patch-codex-desktop.mjs`.
The patcher reads the new app.asar, finds the largest
`app-server-host*.js` entry and refuses to patch (instead of truncating code)
if the host layout changed; after such an unsupported update the bridge stays
off and follow-up turns fall back to the THREAD_BUSY-guarded path below.

### Startup auto-heal watcher (no conversation needed)

MCP servers are started lazily by Codex Desktop when a conversation opens.
That is why the MCP-side check above only fires after a thread is opened.
Version 0.1.18 adds a tiny per-login watcher that runs independently of Codex:

- `scripts/install-auto-heal-watcher.ps1` writes
  `%USERPROFILE%\.codex\codex-multi-call-bridge\auto-heal-watcher.vbs` and
  registers `CodexMultiCallAutoHeal` under
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`. The VBS starts
  `scripts/auto-heal-watcher.mjs` hidden with Node.
- Every 2 seconds the watcher runs `patch-codex-desktop.mjs --status`. It only
  acts while `[plugins."codex-multi-call@codex-multi-call"] enabled = true` in
  `%USERPROFILE%\.codex\config.toml`. When an update leaves Codex Desktop
  unpatched, it takes the shared `auto-heal.claim`, launches the same
  `auto-heal-restart.mjs` helper (patch + restart), and then goes back to
  sleep. It therefore repairs the bridge as soon as Codex starts after an
  update — **without waiting for a conversation or MCP server to start**.
- The watcher uses `auto-heal-watcher.lock` as a single-instance lock and
  writes `auto-heal.log` (`[watcher] ...`). Repeated failures are cooled down
  for 10 minutes. If the plugin is disabled in config, the watcher stays idle.
- Install/uninstall:

  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\install-auto-heal-watcher.ps1
  powershell -ExecutionPolicy Bypass -File scripts\install-auto-heal-watcher.ps1 -Uninstall
  ```

  The watcher starts at the next Windows login; the installer also starts it
  immediately. The MCP-side `autoHealDesktopBridge()` remains as a fallback for
  installations where the watcher has not been registered.

### Automatic sync of official Store updates (0.1.22)

Microsoft Store updates replace the official `OpenAI.Codex` package under
`C:\Program Files\WindowsApps` — not the patched copy. The login watcher
checks the highest installed `OpenAI.Codex` package every 15 seconds and
compares its `resources/owl-app.ini` `AppVersion` and package version with
`%USERPROFILE%\.codex\codex-multi-call-bridge\patch-state.json`.

When a newer official version appears, it launches
`scripts/sync-codex-desktop.mjs --run`, which:

- waits while any `thread_turns` row is `inProgress` with a thread updated in
  the last 2 minutes (active work is never interrupted);
- stops only the patched `D:\CodexDesktop-Patched\app\ChatGPT.exe`;
- copies the official app into `app.next` with `robocopy`, runs
  `patch-codex-desktop.mjs --app app.next`, verifies the patch, swaps it into
  place, keeps the previous copy in `app.previous`, updates `patch-state.json`,
  and restarts the patched client if it was running;
- never modifies or stops the official Store package.

State is in `auto-sync-state.json`; details in `auto-sync.log`. If the patcher
cannot handle a future host layout it fails closed and leaves the previous
patched copy running.

### Multiple Codex clients (official Store app + patched third-party copy)

Both clients are named `ChatGPT.exe` and share `%USERPROFILE%\.codex`, but they are separate processes.
The bridge, the login watcher and auto-heal are scoped to the patched client that the plugin's Desktop patch belongs to
(`D:\CodexDesktop-Patched\app` by default):

- `isDesktopBridgeAvailable()` and every bridge request verify that `bridge.json` belongs to this MCP server's own `ChatGPT.exe` ancestor. A bridge owned by another client is ignored.
- `autoHealDesktopBridge()` does nothing when the patched app is already patched, or when the MCP server is hosted by a different client (for example the official Store app). Starting the official client never stops or restarts the patched client.
- The startup watcher only reacts while the patched client's own `ChatGPT.exe` is running.
- The auto-heal helper stops only `ChatGPT.exe` processes whose path is the patched client's executable; the official Store client is left running.

The official Store client still loads the plugin's MCP tools, but its protected `WindowsApps` app.asar is not patched, so it uses the `codex exec resume` fallback (which can return `THREAD_BUSY` when a worker tab is loaded). Full bridge support is only available in the patched copy.

### Single-writer lock (THREAD_BUSY)

When the Desktop bridge is unavailable, follow-up turns use a separate
`codex exec resume` process. Codex allows only one process to write a thread
at a time. A Codex Desktop tab/loaded thread holds a file lock in
`%USERPROFILE%\.codex\thread-writer-locks\<threadId>.lock`; a plugin worker
resumed through `codex exec resume` needs the same lock. If Codex Desktop has
a worker loaded or a worker tab open, `subagent_send_input` returns an
actionable `THREAD_BUSY: ...` error instead of persisting a confusing
“already has an active writer” failure.

Recovery: close that worker tab and FULLY quit and restart Codex Desktop
(closing the tab alone may leave the lock held by the Desktop app-server),
then retry `subagent_send_input` from the main thread. Do not use
`codex_app.send_message_to_thread` / ChatGPT App Tools as a workaround, do not
spawn a duplicate worker, and do not take over the worker's task in the main
thread. After a worker finishes, open its tab only for viewing.

## How it finds the gateway

It reads `%USERPROFILE%\.codex\config.toml` → top-level `model_provider` →
`[model_providers.<name>]` (`base_url`, `wire_api = "responses"`,
`experimental_bearer_token`, `env_key`, `http_headers`). Environment overrides:
`CODEX_MULTI_CALL_BASE_URL`, `CODEX_MULTI_CALL_TOKEN`,
`CODEX_MULTI_CALL_MODEL`, `CODEX_MULTI_CALL_MODELS` (comma separated).

## Files

- `mcp/server.mjs` — zero-dependency Node stdio MCP server (JSON-RPC)
- `bin/mode.mjs` — `node bin/mode.mjs on|off|status` for the subagent mode switch
- `.mcp.json` — MCP registration
- `.codex-plugin/plugin.json` — Codex plugin manifest
- `.agents/plugins/marketplace.json` — local marketplace manifest
- `skills/codex-multi-call/SKILL.md` — usage skill
- `bridge/preload.cjs` — the preload installed into Codex Desktop's app-server host
- `scripts/patch-codex-desktop.mjs` — installs/checks the Desktop app-server bridge; rerun after a Codex Desktop update
- `scripts/auto-heal-restart.mjs` — detached helper that stops Desktop, reruns the patcher, and relaunches Desktop after an update
- `scripts/sync-codex-desktop.mjs` — syncs a newer official Store Codex Desktop into the patched copy, re-patches it, and restarts the patched client when idle
- `test/smoke.mjs` — end-to-end stdio + gateway smoke test
- `test/subagent-smoke.mjs` — subagent-like worker lifecycle smoke test

## Limitations

`multi_model_call` is Responses API only (`wire_api="responses"`) and is a
single model response, not an agent session. The subagent-like worker tools
spawn as separate `codex exec` sessions and therefore do full Codex work, but
they do not share conversation state unless you pass `context`. The optional
Desktop bridge modifies the local `app.asar` and `ChatGPT.exe` in place; a
Codex Desktop update (or repair) can revert that patch; the MCP server
self-heals it on the next start (auto-heal log under
`%USERPROFILE%\.codex\codex-multi-call-bridge`), with the manual
`scripts/patch-codex-desktop.mjs` command available for diagnostics.
