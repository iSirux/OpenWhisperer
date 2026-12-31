# `ow` CLI — agent-driven scheduling, session reading and supervision, Pile (2026-09, extended 2026-11 and 2026-12)

A small standalone CLI (`ow`, crate in `cli/`) that coding agents (Claude Code,
Codex) call from inside a session to schedule prompts in OpenWhisperer: one-shot
at a time, recurring, or run now. The agent learns how to use it from a skill
(`cli/skill/SKILL.md`, installed by `ow install-skills` into `~/.claude`, `~/.codex`,
`~/.agents`, the pinned `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, and the profile folder of
every agent account, since sessions on an account read skills only from that profile).

Design decisions (agreed 2026-09-03):

- **Transport: request/ack files in an inbox directory**, not an HTTP server.
  The frontend owns the Schedule schema and recurrence math, so the app — not
  the CLI — turns a request into a `Schedule` (`stores/schedules.ts`). Works when
  the app is closed (schedule requests are picked up on next launch).
- **Default target for "schedule a follow-up" is a new session in the same
  worktree.** `--same-session` continues the invoking session instead
  (message target, `ifSessionGone: 'launch_new'`).
- **Worktree gone at fire time → fall back to the main repo path** (all
  schedule kinds, recurring included), recorded in the run history. This is a
  deliberate exception to the "unattended runs never touch main" rule.
- **Distribution:** the binary is bundled with the app (`bundle.externalBin`,
  staged by `scripts/build-cli.mjs` from `tauri:dev` / `beforeBuildCommand`) and
  installed from Settings → System → "Agent CLI (ow)", which runs the bundled
  binary's `self-install` (copy to the user bin dir, user PATH, skills).
  `npm run cli:install` is the headless equivalent. The app also prepends its
  CLI bin dir to the PATH of every agent session it spawns, so the CLI is
  reachable inside sessions without a terminal restart.

## Directories & env

- Config dir: `dirs::config_dir()/open-whisperer` (same as `AppConfig::config_dir()`).
- Inbox: `<config dir>/cli-inbox/` (release build) or `<config dir>/cli-inbox-dev/`
  (debug build). The CLI picks the release inbox unless `--dev` is passed or
  `OPENWHISPERER_INBOX_DIR` is set.
- CLI bin dir: Windows `%LOCALAPPDATA%\OpenWhisperer\bin`, else `~/.local/bin`.
- Env injected into every agent session by `create_sdk_session` (rides the
  existing `OutboundMessage::Create.env` rail next to `GH_TOKEN` /
  `CLAUDE_CONFIG_DIR`):
  - `OPENWHISPERER_SESSION_ID` — the OpenWhisperer session id (frontend id)
  - `OPENWHISPERER_INBOX_DIR` — absolute inbox dir of the running app instance
  - `PATH` — the app's PATH with the CLI bin dir prepended (only if that dir exists)

## Protocol (version 1)

The CLI writes `<inbox>/<id>.request.json` **atomically** (write `<id>.tmp`,
rename) so the app never reads a partial file. The app polls the inbox every 2 s
(`take_cli_requests`), deletes each request file after reading it, applies it,
and writes `<inbox>/<id>.ack.json` (`write_cli_ack`, atomic). The CLI polls for
the ack (150 ms) up to `--timeout` seconds (default 120 for `run`, 10 otherwise),
prints it, deletes it. A run's ack is sent after worktree creation and session
launch, which can take longer than the original 10-second timeout.

If no ack arrives in time:
- `schedule`, `pile_add`, `quick_action`, `chip` (the **durable** kinds) → the
  request is **left in the inbox** and applied on next app launch. CLI prints a
  note with the request id and exits 0 (`--json`: `{ ok: true, pending: true, … }`).
- `run` / `cancel` / `update` / `list` / `ping` → the CLI attempts to delete its request
  and checks once more for a racing ack. Successful deletion cancels an unclaimed
  request (exit 1). If deletion fails, the app may already be executing it:
  report an unknown outcome (exit 3), request id and ack path. Never claim that
  the app is closed or that the action did not run in this case. Retrying may
  duplicate the action; inspect the app or late ack first. `--json` emits the
  same distinction as `status: "cancelled" | "unknown"`.
  The app only applies a request after successfully removing its file, so a
  cancellation that wins the deletion race prevents execution. The app also
  refuses non-durable requests older than 60 s before handling them; the
  longer run timeout allows an already-claimed launch to finish.
- Acks older than 1 h are swept by the app on each poll.

### Request

```jsonc
{
  "version": 1,
  "id": "<uuid v4>",
  "createdAt": 1756900000000,            // epoch ms
  "kind": "schedule" | "run" | "cancel" | "update" | "list" | "ping"
        | "pile_add" | "quick_action" | "chip",
  "cwd": "F:/Repos/Foo-worktrees/feature-x",   // CLI's cwd, absolute, forward slashes
  "sessionId": "<OPENWHISPERER_SESSION_ID>" | null,

  // schedule + run
  "prompt": "…",
  "label": "…" | null,
  "target": {
    "mode": "new_session" | "same_session",
    "repoPath": "F:/Repos/Foo" | null,     // main worktree root (git common dir's parent); null outside git
    "worktreePath": "F:/Repos/Foo-worktrees/feature-x" | null,  // toplevel of cwd; null when it IS the main root
    "branch": "feature-x" | null,
    "repo": "<--repo name-or-path override>" | null,
    "model": "…" | null,                   // name or short alias ("opus", "astra"); provider follows from it
    "effort": "off" | "low" | "medium" | "high" | "xhigh" | "max" | null,
    "provider": "claude" | "openai" | null, // deprecated (no --provider flag); honored only when "model" is null
    "newWorktree": false                   // --new-worktree: create a fresh worktree instead
  },

  // schedule only — same shapes as stores/schedules.ts
  "when": { "kind": "at", "at": 1756976400000 }
        | { "kind": "recurring", "rule": {
              "time": { "hour": 9, "minute": 0 },
              "pattern": { "kind": "daily" }
                       | { "kind": "weekly", "days": [1, 3], "everyNWeeks": 2 }   // 0 = Sunday
                       | { "kind": "monthly", "day": 1 | "last" }                 // 1..28 or "last"
                       | { "kind": "interval", "everyNDays": 3 },
              "endAt": 1760000000000,       // optional
              "maxRuns": 5 } },             // optional
  "waitForIdle": false,
  "catchUp": "run_once" | "skip",

  // cancel + update
  "scheduleId": "…",                     // full id or unambiguous prefix

  // update: "prompt" and/or "label" (above), at least one, replace the schedule's
  // own — id, timing, history and run count are kept

  // pile_add: "text" (required), "title" | null, and "target" as above — only
  // repo/repoPath/worktreePath/branch (repo detection) and model are read
  "text": "…",
  "title": "…" | null,

  // quick_action + chip
  "op": "add" | "remove",
  "text": "…"
}
```

### Ack

```jsonc
{ "ok": true, "kind": "schedule", "message": "Scheduled \"Follow up on feature X\" — Once · tomorrow 09:00 · Foo (worktree feature-x)",
  "scheduleId": "…", "label": "…", "nextFireAt": 1756976400000, "repo": "Foo", "cwd": "F:/Repos/Foo-worktrees/feature-x" }
{ "ok": true, "kind": "run", "message": "Started session …", "sessionId": "…", "repo": "Foo", "cwd": "…" }
{ "ok": true, "kind": "list", "message": "3 schedules", "schedules": [ { "id", "label", "when": "Daily 09:00", "nextFireAt", "enabled", "target": "new session · Foo (worktree feature-x)", "source": "cli" | "app", "prompt", "lastRunAt", "runCount" } ] }
{ "ok": true, "kind": "update", "message": "Updated the prompt of schedule …", "schedule": { /* as in list */ } }
{ "ok": true, "kind": "cancel", "message": "Deleted schedule …" }
{ "ok": true, "kind": "ping", "message": "OpenWhisperer 1.32.0 (dev)", "sessionId": "…" | null }
{ "ok": true, "kind": "pile_add", "message": "Added \"…\" to the Pile (Foo)", "itemId": "…", "repo": "Foo" | null }
{ "ok": true, "kind": "quick_action" | "chip", "message": "Added quick action \"…\"", "changed": true | false, "entries": ["…"] }
{ "ok": false, "error": "…" }
```

### App-side resolution (`stores/cliInbox.ts`)

- Repo: `target.repo` (name, case-insensitive, or path) if given; else match
  `target.repoPath` against `repos.list[].path` (normalized: forward slashes,
  lowercase, no trailing slash). No match → error `Not a registered
  OpenWhisperer repository: <path>. Add it in the app or pass --repo <name>.`
- Worktree: `target.worktreePath` is kept only when it differs from the repo
  path. `newWorktree` wins over it.
- Model/effort/account: explicit request values → else the invoking session's
  (when `sessionId` resolves to a live session) → else the app defaults for that
  repo (`snapshotLaunchConfigForRepo`). **The provider is derived from the
  resolved model** (`getProviderForModel`), never requested separately: a
  `target.model` is expanded through `resolveModelAlias` and must land on a
  catalog model whose provider is enabled, otherwise the request is refused with
  the list of available models. Effort inherits across providers too (clamped via
  `clampEffortForModel`); an account only inherits within its own provider.
- `same_session` requires `sessionId` to resolve to a live session; the fallback
  snapshot carries the resolved repo/model/… and `worktreePath`.
- `schedule` → `schedules.add({...})` with `source: 'cli'`; if `nextFireAt` is
  already due (e.g. `run --same-session`), the driver is poked immediately.
- `run` (new session) → `launchSession({ worktreePath, … })` directly (no
  Schedule entity); with `--wait-idle` it is parked on the Smart Queue's
  `after_sessions` rail (`schedule: 'after_sessions'`) until the scope is idle.
  `run --same-session` → a message-target schedule at *now* (so it waits for the
  session to be idle instead of colliding with a running turn).
- `pile_add` → `pile.addTextItem({ transcript: text, title, repoId, model, source })`
  with `source = { kind: 'cli', session_id, session_name, cwd, branch }` (a
  `PileItemSource` variant next to `meeting`; text items skip dictation cleanup,
  missing title/repo/model are filled by the Pile's background LLM pass). Repo:
  `--repo` (unknown → refused) else cwd detection as above; an unregistered cwd
  leaves the repo open instead of refusing. `--model` goes through
  `resolveModelAlias` like `run`. The Pile shows an "Agent" badge and, in the
  detail view, a link to the invoking session.
- `quick_action` / `chip` → `settings.save({ ...config, quick_actions | prompt_chips })`
  (the normal save path, so the in-memory config and an open Settings page stay in
  sync). Case-insensitive like Settings → General; adding an existing entry is an
  `ok` no-op (`changed: false`); removing a missing one is refused (the error
  lists the current entries); length caps 60 (quick action) / 40 (chip).
- CLI grammar extras beyond the table below (implemented in `cli/src/timeparse.rs`):
  `--in` also takes `s`/`w` units; `--every` accepts `daily|weekly|monthly|weekday`
  aliases; `today HH:MM` never rolls over (the app rejects a past time).

## Schedule schema additions (`stores/schedules.ts`)

- `ScheduleSessionTarget.worktreePath?: string` — run in this existing worktree.
  Ignored when `useWorktree` is true. At fire time, if the directory is gone,
  launch in `repo.path` and record `note: 'Worktree <path> is gone; ran in main repo'`
  on the run.
- `ScheduleMessageTarget.fallback.worktreePath?: string` — same, for `launch_new`.
- `Schedule.source?: 'cli'` — badge in the Scheduled tab.
- `waitForIdle` for session targets is scoped to the target cwd
  (`worktreePath ?? repo.path`), not always the main repo path.
- `ScheduleRun.note?: string`.

## CLI surface

```
ow run "<prompt>" [target opts]                     # new session in this worktree, now
ow run --same-session "<prompt>"                    # follow-up turn in the invoking session (waits for idle)
ow schedule "<prompt>" --at <when>                  # one-shot
ow schedule "<prompt>" --in <dur>                   # one-shot, relative
ow schedule "<prompt>" --every <rule> [--time HH:MM] [--on …] [--interval N] [--until <when>] [--max-runs N]
ow list [--json]        ow show <id>        ow cancel <id>        ow ping        ow install-skills        ow self-install
ow update <id> ["<prompt>" | --prompt-file <path> | -] [--label <text>]   # in place: timing and history kept
ow sessions [--since <when>] [--repo <name|path>] [--scheduled|--interactive] [--limit N]   # read-only
ow transcript <id> [--user-only|--full] [--max-chars N]                                     # read-only
ow pile add ["<text>" | --prompt-file <path> | -] [--title T] [--repo <name|path>] [--model <name>]
ow quick-action list | add "<text>" | remove "<text>"
ow chip list | add "<text>" | remove "<text>"
```

Prompt: positional, or `--prompt-file <path>`, or `-` for stdin.

Common options: `--label`, `--repo <name|path>`, `--model <name|alias>`,
`--effort`, `--new-worktree`, `--same-session`, `--wait-idle`,
`--catch-up run-once|skip` (default run-once), `--json`, `--timeout <s>`,
`--dev`, `--no-wait`.

Time grammar (local wall clock):
- `--at`: `YYYY-MM-DD` (09:00), `YYYY-MM-DDTHH:MM`, `YYYY-MM-DD HH:MM`, `HH:MM`
  (today, or tomorrow if already past), `today HH:MM`, `tomorrow [HH:MM]`,
  `mon|tue|…|sun [HH:MM]` (next occurrence), or epoch ms.
- `--in`: `30m`, `2h`, `1h30m`, `3d`, bare number = minutes.
- `--every`: `day`, `weekdays` (Mon–Fri), `week` (+ `--on mon,wed`, default =
  today's weekday; `--interval 2` = every 2 weeks), `month` (+ `--on 1..28|last`,
  default 1), `Nd` (every N days). `--time` defaults to 09:00.
- Exactly one of `--at` / `--in` / `--every` for `schedule`.

Git detection (in cwd): `git rev-parse --show-toplevel` (worktree root),
`git rev-parse --path-format=absolute --git-common-dir` (main root = its parent
when it ends in `/.git`, else itself), `git rev-parse --abbrev-ref HEAD`
(`HEAD` → null). Paths normalized to absolute forward-slash form.

Exit codes: 0 ok (incl. schedule left in inbox), 1 app error / cancelled before
execution, 2 usage error, 3 timeout with unknown outcome (may already be running).

## Reading sessions (`ow sessions`, `ow transcript`) — ow 0.4.0

Read-only and local: no request/ack, the CLI reads the app's own files, so
they work while the app is closed. Instance selection follows the inbox rule:
`OPENWHISPERER_INBOX_DIR` set → its parent is the config dir and a
`cli-inbox-dev` name means the dev build's files; otherwise
`<config dir>/open-whisperer` with `--dev` choosing the `-dev` / `.dev` files.
`ow quick-action list` / `ow chip list` read `config.json` / `config.dev.json` the
same way (add/remove go through the inbox, see above).

Sources:
- live: `sessions[-dev]/index.json` (`entries[]`: id, name, model, cwd, status,
  createdAt, lastActivityAt, totalCost) + `sessions[-dev]/data/<id>.json`
- archived: `archive[-dev]/index.json` (`{ entries: [...] }`) +
  `archive[-dev]/sessions/<id>.json`. Sequence executions (`sessionType:
  "sequence"`) are skipped.
- repo names: `config[.dev].json` `repos[]` — by the session's `repoId`, else by
  path (exact → `<repo>-worktrees/<branch>` convention → longest containing repo).

Cost model: `--since` (last activity; archived entries without `lastActivityAt`
use `archivedAt`, re-checked after backfill) and `--repo` filter on the indexes
first, rows are sorted by last activity, and session files are only opened for
rows that will be printed — or examined, with `--scheduled` / `--interactive` —
until `--limit` (default 50, 0 = all) is reached. Live index entries always need
their file (effort, message counts, schedule and PR are not in the live index).
Archive entries written since the fields below were added are complete from the
index; older ones are backfilled from their file. Without `--since`, `--limit 0`
can mean reading the whole archive (GBs).

Archive index additions (`ArchiveEntry` in `src-tauri/src/archive.rs`, all
optional with serde default so old indexes load; `userMessageCount` presence
marks an entry that has them): `cwd`, `effortLevel`, `lastActivityAt`,
`userMessageCount` (user prompts, queued ghost turns excluded), `scheduleId` /
`scheduleLabel` (from `scheduleTag`), `prNumber` / `prState` (`open` | `draft` |
`merged` | `closed`), `accountId` (ow 0.5.0; always set on new entries, the
machine login as `default-claude` / `default-openai`; an entry is only complete
from the index when it has both `userMessageCount` and `accountId`).

`ow sessions --json` → `{ "sessions": [row…], "truncated": bool }`, row =
`{ id, name, repo, repoPath, cwd, branch, model, provider, account: { id,
label } | null, effort ("off" when
none), status, archived, createdAt, lastActivityAt, archivedAt, userMessages,
messages, schedule: { id, label } | null, pr: { number, state } | null, cost,
prompt (first user prompt, ≤200 chars), detailsAvailable }`. Fields that come
from the session file are `null` when it is missing (`detailsAvailable: false`).

`ow transcript <id|prefix>` (the prefix must be unique across live + archive).
Message `type`s in the files: `user`, `text`, `thinking`, `tool_start`,
`tool_result`, `task_started`, `task_completed`, `subagent_start`,
`subagent_stop`, `notification`, `error`, `stopped`, `done`; messages with
`parentToolUseId` belong to a subagent. Output: default = `user` + main-agent
`text` + `error` + `stopped` (as "interrupted"); `--user-only` = `user` only;
`--full` adds main-agent `tool_start` as one line (tool + command / file /
pattern / description, ≤160 chars) and `notification`s. Subagent internals,
thinking and tool output are never printed. Text is cut to `--max-chars` (default
2000, 0 = no cut) with a `… [+N chars]` marker; queued (not yet sent) user turns
are flagged. `--json` → `{ session: row, messages: [{ role:
user|assistant|tool|error|interrupted|notice, timestamp, text?, tool?, images?,
queued? }] }`.

## Accounts (`--account`, `ow accounts`) — ow 0.5.0

`target.account` (optional string) on `run` / `schedule`: an account id, label,
or unique part of a label (case-insensitive; a cross-provider tie goes to the
invoking session's provider), or `auto`. The app refuses unknown, ambiguous,
disabled and repo-disallowed accounts, and an account whose provider differs
from a requested `--model`. Without a model, the account's provider picks the
model the same way the legacy `provider` field did. `auto` = no inheritance: the
account is left open and resolved at launch (by usage pace when on, else the
repo's first allowed account). Without `account`, the invoking session's account
is inherited within its provider, as before. `run` acks add `account: { id,
label } | null`; schedule target summaries name the account.

Kind `accounts` (not durable; `target` carries repo detection like `pile_add`).
The app refreshes stale usage (bounded at ~8 s; the CLI waits 30 s by default)
and acks `{ repo, autoSelect: "pace" | "off", accounts: [{ id, label, provider,
machineLogin, allowedInRepo, nextAutoPick, authExpired, fetchedAt, error, usage:
{ fiveHour, sevenDay: { usedPercent, resetsAt } | null, modelWeekly: [{ model,
usedPercent, resetsAt }], extraUsage: { usedCents, limitCents } | null } | null,
headroom: { score, fiveHour, sevenDay, unknown } }] }` for every selectable
account of each enabled provider. `headroom` is `scoreAccount` from
`utils/accountAutoSelect.ts`, the recent-launch penalty included.

## Supervising sessions and registering repositories — ow 0.6.0 (2026-12)

Why: an agent that created three repos could not start sessions in them
(`ow run --repo <path>` refused unregistered folders), and once sessions ran it
had no way to follow, message or stop them. These commands let one agent drive
others without the user clicking in the app.

### Live status (`status.json`)

The app writes `<inbox dir>/status.json` (`stores/cliStatus.ts` →
`write_cli_status`): `{ version: 1, updatedAt, heartbeatMs, sessions: [{ id,
name, state, status, waitingFor: { kind: question|plan|permission, summary } |
null, messageCount, lastActivityAt, cwd, repoId, model, provider, pendingTurns,
queuedTurns, backgroundTasks, queueReason, lastText, lastError }] }` for every
live session. Rewritten on every state change (throttled to 500 ms), at least
every 15 s as a heartbeat, and right before acking `run` / `send` / `stop` /
`archive` / `reopen` so an immediate `ow wait` sees the new state. `shutdown_app` deletes
it. The CLI treats a missing file, or one older than 180 s (a hidden window's
timers can be throttled to ~1 min), as "app not running".

`state`: `working` (querying/initializing) · `waiting` (`askUserQuestion`,
`pendingPlanApproval` or `pendingCodexApproval` set — also a restored stale
question on an idle session) · `idle` (idle/done) · `failed` (error) · `queued`
(status queued) · `draft` (setup, prepared, pending transcription/repo). The CLI
adds `archived` and `closed` (in the indexes, not in the snapshot) and, with the
app closed, maps saved statuses (`querying` → `interrupted`). `pendingTurns` =
parked `after_sessions` / restart-resume turns, which go out as soon as the
session is idle — `ow wait` keeps waiting while there are any.

`messageCount` is the cursor: the session's transcript length. `ow wait` reads
the session file only once settled, and first waits (≤ 10 s) for the debounced
autosave to reach that length so the printed reply is the final one.
`ow transcript --since N` skips the first N raw messages; every transcript
prints its `cursor` (JSON: `cursor`).

### Commands

- `ow status [ID...] [--limit N]` — read-only, no inbox. Ids resolve (exact,
  then unique prefix) against the snapshot plus both indexes.
- `ow wait ID... [--all] [--max-chars N | --full]` — polls the snapshot every
  0.7 s. Settled = state not in {working, queued} and not idle with
  `pendingTurns > 0`. Any id settling returns (`--all`: every id). Exit 0
  settled, 4 timeout (default 100 s, under the Bash tool's 2-minute default),
  1 app not running / unknown id / the invoking session itself.
- `ow repo list` — reads the config. `ow repo add PATH [--name]` — kind
  `repo_add` (durable), payload `repoSpec: { path, name, repoPath,
  worktreePath }` (the CLI canonicalizes the path and runs git detection on it).
  The app refuses a subfolder or linked worktree of a repo and a duplicate name,
  answers `changed: false` for an already registered path, otherwise calls
  `repos.addRepo` (backend `add_repo`, the same defaults as the UI) and then the
  repository view's follow-up: `detect_github_url` + the gh account matching the
  URL owner. `ow repo remove NAME|PATH [--force]` — kind `repo_remove` (not
  durable); refused while live sessions use the repo unless forced; warns about
  schedules that target it.
- `ow run … --add-repo` — `target.register` (a `RepoSpec`: the `--repo` folder,
  else the cwd's main checkout). Only used when the repo doesn't resolve;
  `schedule` ignores it (register first with `ow repo add`).
- `ow send ID PROMPT [--queue]` — kind `send`, payload `targetSessionId`,
  `prompt`, `queue`. Refused: the invoking session (use `--same-session`),
  unknown / ambiguous / archived ids, `draft` and `queued` sessions, a context
  overflow, and `waiting` sessions unless `queue`. Without `queue`:
  `sendPrompt(…, { systemNotice, sentBy })` — sent now, stream-injected into the
  running turn when the session is working (parked only if the usage window is
  exhausted). With `queue`: `queueTurnAfterSessions(…, 'session', …)`, sent now
  when idle with nothing parked, else parked as a "when this session is idle"
  turn with a ghost bubble. The transcript message carries `sentBy: { via:
  'cli', sessionId?, sessionName?, hop }` (persisted as opaque `sentBy`), shown
  as a "From agent · <name>" badge; the agent gets a descriptive
  `<system-message>` naming the sender (send-time only, like the schedule
  notice). **Hop limit:** `hop` = the invoking session's last sent user turn's
  `hop` + 1 (0 when the user typed it); above 4 the send is refused.
- `ow stop ID [--force] [--self]` — kind `stop` → `sdkSessions.stopQuery`.
  Nothing running → ok with `stopped: false`. The ack names the session and the
  prompt that started the stopped turn. A stop ends the whole agent process, so
  since ow 0.7.0 a session with live subagents or background commands
  (`utils/liveWork.ts`; a dev server alone doesn't count) is refused with a list
  of them unless `force`. Reason: lead agents ran `ow stop X; ow send X …` just
  to pass on a message and killed running subagents, while `send` already
  reaches a working session after its current tool call.
- `ow archive ID [--force] [--self]` — kind `archive` → `closeSession` (archive
  when it has messages). Working/waiting refused unless `--force` (stops first).
- `ow reopen ID...` (ow 0.8.0) — kind `reopen`, payload `targetSessionIds` →
  `archive.unarchiveEntry(id, { background: true })` per id: the Archive view's
  restore without touching the active session or the view, and off the
  recently-closed stack (Ctrl+Shift+T). Reason: an agent archived sessions the
  user wanted kept and couldn't undo it. Ids resolve (exact, then unique prefix)
  against live + archived sessions; sequence executions are skipped. It must
  start nothing, so turns still parked when the session was archived are dropped
  (the Smart Queue would send them within seconds) and a never-launched queued
  session comes back as a draft (`utils/reopenSession.ts`). Refused when the live
  list is at `session_persistence.max_sessions`: the save that follows would
  archive the least recently active session. Ack: `results: [{ ok, query, outcome:
  reopened | already_live | not_found | ambiguous | failed, message, sessionId?,
  droppedTurns?, status? }]`; `ok` is false (exit 1) if any id failed, the others
  are still reopened, and `error` then holds the failures.
- `send`, `stop`, `archive`, `reopen`, `repo remove` check `status.json` first and fail at
  once (`status: "not_running"`, exit 1) when the app isn't running, without
  writing a request. Default timeouts: send / reopen 60 s, archive / repo add 30 s.

Deliberately not built (needs the user's decision): answering another session's
question, approving its plan or permission prompt, and marking `ow run`
launches as agent-started.
