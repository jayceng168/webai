---
name: codex-multi-call
description: 当用户提到 codex-multi-call / codex_multi_call、说“调用看看有没有响应”、或想用子代理式 worker / 原生子代理窗口时使用。默认走 subagent_switch → subagent_spawn 的 subagent-like 模式，不要调用 multi_model_call（除非用户明确要多模型对比）。
---

# Codex Multi-Call

## Default: subagent-like worker (native subagent window)

When the user says "use codex-multi-call", "调用看看有没有响应", "用子代理",
or asks for a subagent-like worker, use the `subagent_*` worker tools — NOT
`multi_model_call`.

1. Call `subagent_switch` with no arguments. If `enabled: true`, this
   subagent-like mode is ON: use the `subagent_*` worker tools below. If
   `enabled: false`, the mode is OFF: use Codex's built-in official subagent
   tools normally and do NOT call the `subagent_*` worker tools. Set the switch
   with `subagent_switch({enabled: true|false})`.
2. Call `subagent_spawn({message, cwd, name?, agent_type?})`.
   Pass the absolute working directory. It returns `{agent_id, nickname, ...}`
   immediately. With the Desktop app-server bridge installed, this also creates
   the thread inside Desktop's own app-server (`thread/start` + `turn/start`),
   so opening its tab never conflicts with a separate writer. By default the
   worker inherits the current Codex session's model and reasoning effort —
   omit `model` and `reasoning_effort`. Pass
   either one only when the user explicitly asks for a different model or
   effort. `name` gives a unique nickname usable as a target.
3. Call `subagent_wait({targets: [agent_id or name], timeout_ms: 120000})` —
   wait for a terminal status; `{completed: "..."}` is the worker's answer.
4. Optionally `subagent_send_input(...)` then `subagent_wait` again;
   `subagent_close({target})` when done. When the Codex Desktop app-server
   bridge is installed, `subagent_send_input` runs the follow-up in Desktop's
   own app-server (the same writer as official subagents), not in a second
   `codex exec` process. If the worker's tab was already opened/loaded, the
   plugin automatically archives and unarchives that thread once to cold-load
   the relay-safe session source, then restores its native subagent metadata
   and working status. Do not ask the user to close the worker tab first.
5. Restart / fixed workers: the worker registry persists across MCP-server and
   Codex restarts. Call `subagent_list` first. If a worker is missing from the
   list, pass its old `threadId`, nickname or old `agent_id` to
   `subagent_wait` / `subagent_send_input`: the plugin adopts the old
   subagent thread, re-parents it to this session and re-pins it to this
   session's model and reasoning effort. Do not recreate a worker just because
   the plugin restarted.
6. **NEVER** use `codex_app.send_message_to_thread` / ChatGPT App Tools (or any
   official `send_message_to_thread`) while subagent-like mode is ON: it
   bypasses this plugin, consumes the ChatGPT account quota and uses its own
   model/effort instead of the session's. Use only `codex_multi_call`'s
   `subagent_*` tools for workers.
7. If `subagent_send_input` returns `THREAD_BUSY` (this only happens when the
   Desktop bridge is unavailable), Codex's single-writer lock is held by
   another writer (usually Codex Desktop has that worker loaded or its worker
   tab open). STOP and tell the user to close that worker tab and fully quit
   and restart Codex Desktop, then retry. Do NOT fall back to
   `codex_app.send_message_to_thread`, do NOT spawn a duplicate worker, and do
   NOT take over that worker's task in the main thread.

Live UI (Desktop bridge): `subagent_spawn` immediately sends the native
subagent activity item plus `thread/status/changed` notifications to the open
Codex renderer — the worker appears in the native subagent list without a
restart and shows its working state while running. This requires the bridge
installed by `scripts/patch-codex-desktop.mjs` / auto-heal.

Desktop bridge: both `subagent_spawn` and `subagent_send_input` prefer the Codex
Desktop app-server bridge installed by `scripts/patch-codex-desktop.mjs`
(`--status` checks it); only when the bridge is missing do they fall back to a
separate `codex exec` / `codex exec resume` process.
After a Codex Desktop update a per-login startup watcher
(`scripts/auto-heal-watcher.mjs`, registered by
`scripts/install-auto-heal-watcher.ps1`) detects the overwritten patch as soon
as Codex starts and reapplies it without waiting for a conversation to open.
For a Microsoft Store update of the official app, the same watcher also syncs
the new official version into the patched copy, repatches it, and restarts the
patched client once idle (`scripts/sync-codex-desktop.mjs`; logs in
`auto-sync.log`). The MCP server also checks the bridge at start as a fallback.
The helper restarts Codex Desktop once through WMI so it survives stopping
Codex Desktop; state/log in
`%USERPROFILE%\.codex\codex-multi-call-bridge\auto-heal-state.json` /
`auto-heal.log`). No manual script run is needed. If the bridge is still
missing, follow-up turns fall back to a separate `codex exec resume` and the
THREAD_BUSY rules above apply.

`subagent_list_models` lists model ids; `subagent_list` lists persisted
workers. A worker is a separate Codex CLI session (not a built-in subagent)
that is surfaced in the native subagent window: subagent_spawn writes the
thread_spawn source metadata and a collabAgentToolCall activity item, so the
native subagent tab is opened like for a built-in subagent. A connectivity
test such as "调用看看有没有响应" must use subagent_spawn, not multi_model_call.

## Only on explicit request: multi_model_call (direct fan-out, no window)

Use `multi_model_call` ONLY when the user explicitly asks for 多模型对比 /
多份独立回答 / several models or independent samples of the same prompt. It
fans out direct HTTP requests through the gateway's Responses API and creates
no Codex thread: the result is just the ordinary "Codex Multi Call" JSON
card, not the native subagent window.

- prompt (required), models (optional), count (optional), system,
  temperature, maxTokens, reasoningEffort (optional).
Use `multi_model_list` for exact model ids, and make ONE call for the fan-out.
