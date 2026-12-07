# ACP Agent differences and contribution boundaries

[中文](agent-compatibility.md)

An ordinary ACP Agent needs no new runtime, dedicated client, or implementation class. Add its command and arguments manually in settings to use the shared ACP handshake, capability discovery, session lifecycle, tool approval, and activity projection. Catalog metadata provides installation and display information only; a new catalog entry must not automatically gain proprietary behavior.

## Minimum steps for adding a difference

1. Reproduce the behavior through the generic path first. Record the actual `initialize.agentInfo`, advertised capabilities, and requests or notifications that cause the difference. Confirm that the standard protocol cannot express the behavior.
2. Add a narrow function or immutable parameters in `src/agents/<agent>.ts`. Use one file when that is sufficient; introduce a directory when there is an independent protocol parser to organize. Adding an Agent does not require copying connection, session, or approval implementations, or declaring an empty module.
3. Compose shared discovery and connection options in `src/agents/compatibility.ts`. The tool bridge reads identities from each Agent’s parser, such as the target of a CodeBuddy `DeferExecuteTool` call. The bridge checks the current session and catalog before it permits execution.
4. Add a positive case, a negative case with a mismatched identity, and a regression on the real consuming path. Tests of the template rules do not replace connection or lifecycle tests.

CodeBuddy’s handshake name is `codebuddy-code`. Some versions omit `agentInfo`. For those versions the adapter recognizes a direct `codebuddy --acp` or `codebuddy-code --acp` launch. It also recognizes the Registry’s `npx` launch of `@tencent-ai/codebuddy-code` when the profile declares `runtime: codebuddy`. This lets the adapter discover each model’s reasoning levels.

After CodeBuddy confirms a cancellation, the next message reloads the original session. This applies to profiles with `runtime: codebuddy` and recognized direct launches. A manually configured command that identifies itself as another Agent keeps that Agent’s cancellation behavior. The shared session runtime owns cancellation and persistence.

For other examples in `src/agents/`, see Qwen for handshake-based discovery, Devin and Codex for probe parameters, Claude for notifications, and Antigravity for executable overrides.

## Keep the four identities separate

| Fact                                    | Purpose                                                                 | Must not imply                                           |
| --------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| profile id / `acp-<id>`                 | User configuration, routing, and session binding                        | CLI brand or permissions                                 |
| Explicit runtime                        | Supported compatibility behavior that must be known before launch       | Catalog wording or a command string                      |
| Handshake Agent identity + capabilities | Protocol differences and available operations on the current connection | Authentication, continued availability, or authorization |
| catalog id                              | Catalog display and creation presets                                    | The runtime of a saved configuration                     |

Only the previously supported Devin/Codex/Claude profile IDs retain the historical runtime fallback; new Agents should explicitly bind any behavior they need. Agents that use only standard capabilities remain generic. Identity matches must be exact: command substrings and display titles must not grant permissions.

## Shared owners that remain in place

Optional AI approval backends live in `src/host/approval-review/`. Devin owns its process pool and OpenCode owns its isolated text-generation process. Both use the same decision and isolation contracts. After recording the assessment, the shared permission handler can return the original one-time allow or decline option.

The existing runtime/host/persistence owners retain process ownership, timeout and cancellation, session continuity, fork/recovery, pending settlement, DSH tool directory generations, approval targets, and persistence boundaries. Agent modules must not directly register DSH tools, change approval policy, commit storage, rewrite historical bindings, or hold Host services.

The protocol layer manages Qwen’s active turns and heartbeats. The domain layer parses delegations from Devin and Claude. When moving either behavior, move its event producers and consumers together and retain negative cases for cancellation, disablement, late notifications, and cross-session activity.

## Removed Kimi support

The catalog no longer displays Kimi. Old `runtime: kimi` configurations and old `id: kimi` configurations without a runtime are read only as disabled markers: their configuration and history are retained, their routes are neither registered nor probed nor launched, and they do not automatically fall back to generic. Settings explains that support has been removed. Other Agent configurations remain usable, and users can explicitly delete the old configuration.

The official Registry snapshot is retained unchanged; catalog composition filters out retired entries. The persisted launch fingerprint retains the original `KIMI_CODE_HOME` serialization position and ordering to avoid changing the identity hash of every existing Agent. It grants neither access nor a launch environment override. Historical compatibility is read-only: it neither relaxes binding comparisons nor rewrites user history.

## Devin version requirement

This branch supports Devin CLI `3000.14.30821` and later. CI checks the session tool bridge with that pinned version. If you use an older CLI, upgrade to the [latest stable release](https://docs.devin.ai/cli/changelog/stable) and confirm with `devin --version`. The adapter supplies the tool bridge through standard ACP session `mcpServers`. HTTP loopback routing preserves existing proxy exclusions and adds only `127.0.0.1`.

Existing user MCP configuration and launchers are not automatically deleted. Each new session supplies its own bridge; generic stdio transport remains available for Agents without HTTP support. Devin requests use manual approval by default. The supported local CLI can use [AI approval](permission-policy.en.md#ai-approval) in plugin details.

For a large tool catalog, Devin saves the full output to a temporary file and uses its own read or search tools to inspect the needed definitions. This is normal discovery; DSH task operations still use the current session's MCP tools, with native permission policies unchanged.

## Antigravity native lazy loading and isolated config directory

Every Antigravity session receives its local MCP bridge through a persistent isolated directory (`<DSH_HOME>/dsh-acp/agy-homes/<sessionId>`): the bridge is written to that directory's `config/mcp_config.json` and the process starts with `--gemini-dir`. This is the only delivery; there is no fallback. Injected through ACP `mcpServers`, `agy` forces every tool eager and silently drops what does not fit, so a session is refused (`ACP_ANTIGRAVITY_CONFIG_MCP_REQUIRED`) when the sidecar store is missing, no home can be allocated, or the command cannot take `--gemini-dir`. A configured `--gemini-dir` / `ANTIGRAVITY_GEMINI_DIR` is replaced by the isolated home rather than shared, because the session bridge must be written into the directory agy reads.

Before launch, the isolated directory links or copies user customizations from `~/.gemini` (skills, rules, hooks, settings, `installation_id`, and a validated atomic copy—never a symlink—of any file-backed OAuth token; desktop hosts continue reusing the OS keyring directly) without mutating `~/.gemini`. Closing the process removes the ephemeral bridge entry from `config/mcp_config.json`. Existing sessions bound before isolation keep using the default `~/.gemini` directory so restoration stays compatible.

The tool bridge validates Antigravity's `call_mcp_tool` envelope (`ServerName`, `ToolName`, `Arguments`, and any accompanying `_meta`) via `antigravityDeferredInput`. Only an exact, conflict-free match for the session bridge grants tool identity, binds revocation fences, and unwraps presentation; calls targeting other user MCP servers stay outside bridge ownership, and malformed or conflicting wrappers never fall back to remembered titles.

The bridge server name is fixed before launch: it is the short name `dsh` (declared as `mcp_dsh_<tool>`, leaving the full 64 characters to native tool names) unless the user's `~/.gemini/config/mcp_config.json` already defines it; then the shortest free short name is taken in order (`ds`, `d0`…`d9`, `da`…`dz`, single characters), and `dsh_<6 hex>` is used only when that file cannot be parsed or every short name is taken. The same name drives the HTTP server and the written configuration. `agy` rejects any declared name `mcp_<server>_<tool>` longer than 64 characters and drops the tool entirely; a tool over that budget is listed under a deterministic readable alias `<prefix>_<6 hex>` whose description starts with the native name, prompt sections are rewritten to the same alias during `system-prompt/assemble`, and calls, permission checks and presentation map back to the native name. The budget applies only when the server name is pinned; other Agents keep native tool names.

### Antigravity native tool governance, system-prompt injection, and 5-state plan projection

Isolated Antigravity sessions permanently enable bidirectional tool governance with DSH (no toggle switch, zero impact on other ACP Agents):

1. **Managed custom agent & bidirectional tool trimming**: The isolated home writes `config/agents/dsh-acp/agent.md` and passes `--agent dsh-acp` (unless the user explicitly passed a custom `--agent`), keeping 8 Antigravity native tools (`read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`, `search_web`, `update_steps`, `ask_question`) plus `agy`'s auto-attached lazy MCP tools while trimming `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `schedule`, `run_workflow`, and `swarm`. In parallel, the DSH MCP bridge excludes 15 overlapping DSH tools (`read`, `read_image`, `write`, `edit`, `apply_patch`, `bash`, `pwsh`, `glob`, `grep`, `job_list`, `job_output`, `job_kill`, `todo_write`, `ask_user_question`, `web_search`), while retaining `web_fetch`.
2. **Source-level prompt pruning & system-slot delivery**: During `system-prompt/assemble`, the adapter prunes the 10 excluded `tool:*` prompt sections, rewrites `use the read tool` to `use the read_file tool` in `context:file-reference`, and writes the assembled DSH system prompt into `agent.md`'s body (deduplicating Turn 1 `Current host instructions`).
3. **DSH-owned permissions & OS sandboxing**: Launches pass `--dangerously-skip-permissions` and govern native tools through the session-private Unix socket `PreToolUse` / `PostToolUse` hook bridge. External `dsh-acp/pre-tool-policy` denials run first, followed by DSH `ctx.sandboxPolicy.resolve` checks (`write_file` / `edit_file` canonical-path and dangling-symlink enforcement; `run_command` wrapped via `ctx.sandbox.confine` and returned via `PreToolUse` `overwrite.CommandLine`), escalating to `ctx.approval.request` fail-closed when outside writable roots or when OS confinement is unavailable.
4. **5-state `update_steps` projection**: Antigravity `update_steps` calls normalize into `plan` activity rows preserving all 5 states (`pending`, `in_progress`, `completed`, `skipped`, `failed`) in `AcpActivityNode` while projecting into DSH's native 3-state Todo Dock (`skipped` / `failed` prefixed accordingly).
