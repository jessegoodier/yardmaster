# T3 CLI notes (M0 spike findings)

Recorded 2026-11-05 against **T3 Code 0.1.8-nightly.20261104.4165** (desktop, nightly) on Windows 10,
by `apps/server/scripts/spike.ts` (`pnpm --filter @yardmaster/server spike <scratch-repo> [report.json]`).
The adapter (`apps/server/src/t3/`) follows these findings; re-run the spike after T3 updates.

## Launching

- `~/.t3/bin/t3.cmd` sets `T3CODE_CLI_PATH`, `T3CODE_HOME` (only if undefined), `ELECTRON_RUN_AS_NODE=1`,
  `T3CODE_DESKTOP_CLI_LAUNCHER=1`, then runs `"…\T3 Code (Nightly).exe" "…\resources\server.asar\apps\server\dist\bin.mjs" %*`.
  `launcher.ts` parses exactly this shape and spawns the exe directly (no shell). Verified working.
- A read (`thread list`/`show`) takes ~0.4–0.7 s wall time.
- Server health: `~/.t3/userdata/server-runtime.json` → `{ pid, host, port, origin, serverVersion }`. The origin
  serves the web app (HTTP 200 on any path), so `health()` = runtime file present + pid alive + `fetch(origin)` succeeds.

## Command outputs

| Command | Observed `--json` stdout |
|---|---|
| `thread start … <project> -` | `{"threadId":"mcp:<uuid>","projectId":"<uuid>","runId":"run:thread:mcp%3A<uuid>:ordinal:1"}` — **no `link`**; read it from `show`/`list` afterwards. |
| `thread send … <thread> -` | `{"threadId","link","messageId","runId":"…:ordinal:2","status":"starting","delivery":"started"}` |
| `thread show --json` | as in spec §4.3, plus `titleRegeneration`, `settledAt`, `snoozedUntil`. |
| `thread list --json` | array of summaries (spec §4.3 minus `messages`, `activeRunId`, `branch`, `worktreePath`, `pendingRequestCount`, **`runCount`, `archived`**). Newest first. |
| `project add <path>` (text) | `Added project <uuid> (<name>) at <path>.` |

Error shapes (exit code 1, message on stderr):
- unknown thread: `Thread <id> is no longer available.` → adapter maps to `notFound`.
- unknown project: `No T3 Code project matches '<path>'. Pass a project id or a path inside a project.`
  → used by project validation (`t3Known = false`), offer "Add to T3".

## IDs

- CLI-created thread ids carry an `mcp:` prefix (`mcp:2d30a343-…`); UI-created ones are bare uuids. Treat ids as opaque.
- Run ids URL-encode the thread id: `run:thread:mcp%3A<uuid>:ordinal:<n>`. Compare run ids as opaque strings;
  `runOrdinal()` parses `:ordinal:<n>` from the end, which is safe with the encoding.

## Answers to spec §4.5

1. **`start`/`send` JSON:** see the table. Both return `runId`, so runs store `t3RunId` and "started" is
   `latestRunId === t3RunId` (with the `baselineRunId` comparison as fallback). `start` has no `link`.
2. **`list` pagination/cap:** not observed (only a few threads per test project; no paging fields in the output).
   Not verified for large projects — the reconciler falls back to `show` for any tracked thread missing from `list`,
   so a cap would only cost extra calls.
3. **`send` to a thread with a pending question:** *not verified* (it would leave an unanswerable question in
   the user's T3). `send` reports `delivery`; we saw `"started"` on an idle thread and assume `"queued"` for busy or
   waiting threads, per the CLI help ("A busy thread gets it as its next turn; nothing is interrupted").
   Yardmaster never sends to a thread in `waiting`, so this only matters for manual chats.
4. **Runtime mode of CLI-started threads:** `runtimeMode: "full-access"`, `interactionMode: "default"` (the
   project/app defaults). The board records the observed mode (`boards.observed_runtime_mode`) and the settings
   dialog shows it (spec §16).
5. **Finished runs:** all three spike runs ended in **`completed`** (`activeRunId: null`). Statuses seen in order:
   plain thread `running → completed`; worktree thread `preparing → running → completed`. `idle` + `runCount > 0`
   is still treated as finished-OK, defensively.
6. **`.mcp.json` loading:** not checked yet (needed only for the v2 progress tool).
7. **`pullRequests[]` state:** no PRs were opened in the spike, so the item shape is unknown. `prUrlOf()` and
   `prStateOf()` accept `url`/`htmlUrl`/`link` and `state`/`status`/`merged`/`mergedAt`; `pr.merged` fires only
   when a state of `merged` is actually present.

## Worktrees

- `--worktree main --branch yardmaster/spike/1-hello-…` created the branch and a worktree at
  `~/.t3/worktrees/<projectName>/<branch with / → ->` and reported both in `show` (`branch`, `worktreePath`).
- The agent committed on that branch (`git log` in the worktree showed `#1: add hello`), `status --porcelain` was clean.
- `thread list` does **not** include `branch`/`worktreePath`; the reconciler reads them from `show`.

## Attention

- `pendingRequestCount` is only in `show`. The CLI does not say whether a pending request is a question or an
  approval, so `attention` is `'waiting'` unless T3 exposes more later. The UI shows "Waiting for you".

## Settling threads (verified 2026-11-05, same T3 version)

The CLI has no settle command (`thread` only has `list`/`start`/`send`/`show`). `CliT3Client.settleThreads()` uses
T3's own WebSocket RPC instead (`apps/server/src/t3/T3Ws.ts`):

1. `t3 auth session issue --scope orchestration:read --scope orchestration:operate --ttl 5m --label "Yardmaster" --json`
   → `{ sessionId, token, … }` (subject `cli-issued-session`). Revoked with `t3 auth session revoke <id>` afterwards.
2. `ws://<origin>/ws?orchestrationProtocol=2` with `Authorization: Bearer <token>` (without the query param: HTTP 426).
3. Effect RPC JSON frames: send `{"_tag":"Request","id":"1","tag":"orchestration.dispatchCommand","payload":{"type":"thread.settle","commandId":"<uuid>","threadId":"…"},"headers":[]}`,
   get `{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":{"sequence":…}}}`. Settling twice succeeds;
   an unknown thread fails with `"No orchestration projection exists for thread …"`.

Dead end: T3's `/mcp` endpoint (what the CLI itself calls, tool `t3_thread_organize` with `action: "settle"`) accepts
a token issued with `--subject mcp-client`, but such a session's access is capped at `approval-required`, and
changing a `full-access` thread fails with `runtime_mode_escalation_denied`. The CLI gets full access only because
it mints its MCP session in-process.

`thread list --json` (and `show`) report `settled` and `settledAt`. T3's storage cleanup may later remove the
worktree of a thread settled for N days, if the user set that up in T3 (it checks for local changes first).

## Providers and models (verified 2026-11-07, same T3 version)

- `thread start` rejects `--provider` without `--model` and vice versa (`--provider and --model go together.`),
  despite the help text. `CliT3Client.startThread` fills in the missing half (`resolveModelSelection`): a model
  alone goes to a provider that offers it (T3's default provider first), a provider alone gets its default model.
- The CLI cannot list providers. `server.getConfig` over `/ws` does, with a session issued with only
  `--scope orchestration:read`. Its result has `providers[]` (`instanceId`, `displayName`, `enabled`, `status`,
  `models[]` of `{ slug, name, isDefault?, isLegacy?, aliases? }`; disabled providers are listed too) and
  `settings` (`defaultModelSelection.instanceId`, `providerModelPreferences[instanceId].hiddenModels`/`modelOrder`).
  The result is ~700 KB (slash commands, skills, usage), so the board caches its trimmed catalog for a minute
  (`GET /api/t3/models`).

## Listing projects (verified 2026-11-08, same T3 version)

- The CLI has no `project list`. `orchestration.subscribeShell` over `/ws` (payload `{}`, needs only
  `orchestration:read`) is a stream: its first `Chunk` has an item `{ kind: "snapshot", snapshot: { projects,
  threads, archivedThreads, … } }`. `T3Ws.getShellSnapshot` takes it, sends `{"_tag":"Interrupt","requestId":"1"}`
  and closes. On this machine: 28 projects and ~1,180 threads, about 2 s including issuing and revoking the session.
- Project shells: `id`, `title`, `workspaceRoot`, `archivedAt`, `deletedAt`, `updatedAt`. Thread shells carry
  `projectId`, `lineage.parentThreadId` (set on sub-agent threads), `latestUserMessageAt`, `deletedAt`,
  `archivedAt`, `pendingBackgroundTasks` and more.
- `thread list --json` now also has `parentThreadId`, `settled`, `settledAt`, `createdBy`, `creationSource`, and
  seems to leave out one or two threads the snapshot counts.

## T3 Code 0.1.13 (checked 2026-11-27, macOS, desktop Beta channel)

Compared the `t3code` source between the commit Yardmaster was built against (`5f69cac5c9`, 2026-11-13) and
`v0.1.13`, then ran the read-only calls against a live 0.1.13 server. Nothing Yardmaster uses changed
incompatibly.

- **Launching on macOS:** `~/.t3/bin/t3` is a shell script (`T3CODE_HOME`, `ELECTRON_RUN_AS_NODE=1`, then
  `exec "<app>/Contents/MacOS/T3 Code (Beta)" "<app>/Contents/Resources/app.asar/apps/server/dist/bin.mjs"`),
  symlinked from `~/.local/bin/t3`. `server-runtime.json` is still `~/.t3/userdata/server-runtime.json`.
- **CLI:** same flags and outputs for `thread start|send|show|list`, `project add`, `auth session
  issue|revoke`. Error texts unchanged. Thread statuses unchanged.
- **Added to `thread list`/`show`:** `pendingBackgroundTasks`, `blockedOnThreadWait`, `pinned`,
  `openPullRequestCount`, `delegatedFrom`. `show --json` now prints `{ thread, messages, error }`, where
  `error` is the latest run's error text when it didn't complete. Messages T3 writes itself have the role
  `system` (before: `user`).
- **New flags:** `thread start|send --output-schema <file>` (the agent returns JSON through `t3_submit_output`,
  stored as `runs[].output` and printed only with `--wait --json`), `thread start --option id=value`
  (needs `--provider` and `--model`) and `--generate-title`. `project add --track <folder>` for multi-folder
  projects.
- **WebSocket:** protocol still `2`. `server.getConfig`, `orchestration.subscribeShell` and
  `orchestration.dispatchCommand` (`thread.settle`) keep their scopes and shapes. Models now carry
  `capabilities.optionDescriptors`. `orchestration.getThreadProjection` (`orchestration:read`) returns
  `runs[]` with `output`. `thread.model-selection.set` changes a thread's model and options.
- Plans for using these: [`plans/t3-0.1.13-features.md`](plans/t3-0.1.13-features.md).

### Live spike on 0.1.13 (2026-11-27, Kiro `claude-opus-5.5`)

- `thread start --output-schema <implement.json> --option reasoningEffort=low`: the agent submitted through
  `t3_submit_output`. `orchestration.getThreadProjection` returned it as `runs[0].output.value`, and the run's
  `modelSelection.options` was `[{ id: "reasoningEffort", value: "low" }]`.
- `thread send --output-schema`: the new run's result is a separate entry (`runs[1].output`). Earlier results stay.
- `thread.model-selection.set` with `reasoningEffort: high`, then `thread send`: the next run ran with `high`
  (its `modelSelection` in the projection). So fix-round escalation on the task thread works as built.
- Worktree start (`--worktree main --branch …` plus a schema): the agent committed and submitted a result naming
  the commit.
- The projection for a 3-run thread: 14–77 ms, about 9 KB for `runs`.
- T3's default model can have no effort option (Kiro `default` has only `mode`), so the spike picks the first
  enabled model that has one.

### `t3_submit_output` per provider (2026-11-29, T3 0.1.13, macOS)

`apps/server/scripts/spike-providers.ts` (`pnpm --filter @yardmaster/server spike:providers --provider <id> …`)
starts one thread per provider and schema in the root of a scratch repo, waits, reads `runs[].output` from
`orchestration.getThreadProjection` and parses it with the Zod result schema. Provider ids are the
`instanceId`s from `server.getConfig` (no arguments lists them).

| Provider | Provider id | Model | T3 version | Date | Implement schema | Review schema | Notes |
|---|---|---|---|---|---|---|---|
| Kiro | `kiro` | `default` | 0.1.13 | 2026-11-29 | submitted, valid | submitted, valid | Kiro 3.7.1. Also passed on `claude-opus-5.5` on 2026-11-27. |
| Claude | `claudeAgent` | `claude-opus-5-5` | 0.1.13 | 2026-11-29 | submitted, valid | submitted, valid | Claude Code 2.1.332, signed in through Amazon Bedrock. |
| Codex | `codex` | `gpt-6-astra` | 0.1.13 | 2026-11-29 | submitted, valid | submitted, valid | |
| IBM Bob | `acpRegistry_bob` | `default` | 0.1.13 | 2026-11-29 | submitted, valid | submitted, valid | ACP registry provider (`driver: acpRegistry`), Bob 2.1.0. Signed in with SSO in T3's provider settings (it reports status `warning` until then). |

- No provider failed, so the engine has no list of unsupported providers.
- The script removes the T3 project (`project remove --force`), its worktrees, the repo and T3's empty
  `~/.t3/worktrees/<repo>` folder at the end (`--keep` leaves them).

## macOS (checked 2026-11-28, T3 Code 0.1.13, desktop Beta channel)

A real board ran end to end with `build` + `start` (separate port and `YARDMASTER_HOME`) on a scratch repo under
`mktemp -d`: plan with 2 tasks, both implemented in parallel, an AI review on #1 (passed), a requested change
on #1, Approve & merge (`--no-ff` into `main`), and Run project (`npm run start`, URL found, Stop killed the
whole process group and freed the port).

- Launcher: `~/.t3/bin/t3` is a `/bin/sh` script that sets `T3CODE_CLI_PATH`, `T3CODE_HOME` (if unset) and
  `ELECTRON_RUN_AS_NODE=1`, then `exec`s `…/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)` with
  `…/Contents/Resources/app.asar/apps/server/dist/bin.mjs`. T3 links it as `~/.local/bin/t3`. It spawns fine
  without a shell (shebang), so no parsing is needed as on Windows.
- **Fixed:** the launcher was the bare name `t3` and health reported `cliFound` without looking, so a Yardmaster
  started without `~/.local/bin` on PATH (launchd, Finder, some IDEs) showed T3 as healthy while every call
  failed with `spawn t3 ENOENT`. `launcher.ts` now looks `t3` up on PATH, then uses `<T3 home>/bin/t3`, and
  reports the CLI as not found when neither exists. Settings shows the resolved path.
- Paths: macOS temp dirs are `/var/…` but git reports `/private/var/…`. Boards store git's top level, and
  `pathKey()` compares with `realpathSync.native`, which also gives the on-disk case. A board created from a
  path typed in the wrong case (`YMSCRATCH` for `ymscratch`) got the right path and the T3 project matched.
- Health accepted `serverVersion` 0.1.13 from `~/.t3/userdata/server-runtime.json`.
- Shutdown: `SIGINT` (Ctrl+C) stops the server cleanly.
- Not run in this check: `dev` (file watching via `node --watch` and Vite). It is the mode the everyday macOS copy
  already runs in, with no known issues.
- With **Skip AI review for trivial tasks** on (the default), both tiny tasks skipped review; the review on #1
  was started with Re-run review. Expected behavior, not a macOS issue.
- As on Windows, the planner thread also gets a T3 worktree (`t3/<slug>`) under `~/.t3/worktrees/<repo>/`.
- Cleanup: `t3 project remove --force <id>`, then `git worktree remove --force` for each of the 4 worktrees
  (2 tasks, planner, reviewer), then remove the empty `~/.t3/worktrees/<repo>` folder and the scratch dir.

## Side effects of the spike

- Project `yardmaster-spike-repo` (scratch repo in the session scratchpad) was added to T3 with two finished
  threads. Remove it with `t3 project remove <id>` when no longer needed.
