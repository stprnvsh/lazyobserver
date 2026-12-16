# lazyobserver and the Code Development Workflow

This page is the contract between lazyobserver and the workflow plugin
(`plan@transcality-plan`, built in `docs-agents-skills/engineering/`). It
says what the plugin may call, what it can expect back, and how each side
works without the other.

## What lazyobserver records

Every session, event and message is attributed when it is captured:

| Field | Source |
| --- | --- |
| `repo` | the main repo root (worktrees and subdirectories resolve to it) |
| `repo_id` | `owner/name` from the `origin` remote, the same on every laptop |
| `branch` | the transcript line's `gitBranch`; for hook events, the branch checked out at the cwd |
| `ticket` | `CU-<id>`, in this order: a `lzo tag` override for the session, the branch (`<type>/CU-<id>-<slug>` or ClickUp's `CU-<id>_<Name>`), a folder of the cwd, the one ticket the current turn's prompt named (a typed prompt starts a turn; one naming no ticket, or several, ends the previous turn's) |
| `step` | the workflow step set by `lzo tag`; nothing guesses it |

Ids are normalised to `CU-<lowercase id>`. An id must contain a digit, so
`CU-review` in a slug is not one. Sessions also keep `tickets` (every
ticket they touched) and `ticket_source` (`tag`, `branch`, `path` or
`prompt`). Bash events keep the commits and pull requests they produced in
`refs`.

## What the plugin may call

One command, `lzo tag`. It only queues a request; the daemon applies it.

```sh
# SessionStart hook: the hook JSON (session_id, cwd) arrives on stdin.
# The ticket defaults to the branch's; never fails a session start.
command -v lzo >/dev/null 2>&1 && lzo tag --hook --step build || true

# from anywhere, explicitly
lzo tag --session <session id> --ticket CU-86c1abc2d --step review
```

- `--ticket` takes `CU-<id>` in any case. Anything else is refused (exit 1),
  except in `--hook` mode, which always exits 0.
- `--step` takes the ten steps of the workflow, `file`, `triage`, `plan`,
  `approve`, `schedule`, `build`, `review`, `merge`, `docs`, `complete`, or
  their number (1–10), or a ClickUp status (`planning`, `plan review`,
  `ready`, `in development`, `in review`, `docs update`, `done`).
- A tag overrides the ticket for the rest of the session and sets the step
  of its later events. A step-only tag keeps the branch's ticket.

## What the plugin can expect

### MCP tools (server `lazyobserver`, user scope)

| Tool | Input | Returns |
| --- | --- | --- |
| `ticket_recall` | `ticket` (CU-id), `format?` `markdown`\|`json` | the ticket's sessions (with summaries and steps), prompts, files touched, commits, PRs, decisions; across repos and days |
| `curate_ticket` | `ticket`; then `notes[]`, `out?` | without `notes`: the ticket's material and the note schema, for the calling agent to distil; with `notes`: the files written (evidence checked against the store) |
| `area_recall` | `paths?[]`, `story_ids?[]`, `keywords?[]` | tickets and sessions that edited the paths; decisions, memories and day docs that mention them (planning, step 3) |
| `decisions` | `ticket?`, `repo?`, `since?`, `until?`, `text?`, `limit?` | the decisions register, newest first, with links (tickets, sessions, commits, PRs) |
| `handoff` | `ticket?` or `date?` | `lzo.handoff.v1` JSON |
| `health` | — | the graded checks (below) and their numbers |
| `memory_search`, `work_recall`, `memory_save`, `journal_note`, `daily_brief`, `tasks_today`, `task_update` | as before | codebase memory, past work, journal, tasks |

A malformed ticket id gives an error result (`isError`), not an exception.
Every answer is redacted.

`curate_ticket` note shape (input):

```json
{ "kind": "decision | fact | gotcha | story_status",
  "title": "…", "body": "markdown",
  "targets": ["doc path, skill name or story/PSD id"],
  "evidence": { "sessions": ["session id or its first 8 chars"], "commits": ["sha"], "prs": ["url"] } }
```

`decision` is an ADR candidate, `fact` a runbook or concept change, `gotcha`
a skill improvement, `story_status` a status for `stories.yaml` and the PSD.

### Knowledge notes (files)

`lzo curate --ticket CU-<id> --out <docs-repo>/engineering/knowledge/inbox`
(or `curate_ticket` with `out`) writes one markdown file per note,
`<ticket>-<kind>-<slug>.md`, replacing a note with the same ticket, kind and
title:

```yaml
---
ticket: CU-86c1abc2d
kind: gotcha
title: "Exports over 1 GB must stream"
status: proposed
targets:
  - plan-backend-endpoints
evidence:
  sessions:
    - id: 0e0b6a8e-…
      started: 2026-12-10T09:00
      ended: 2026-12-10T11:40
  commits:
    - 3f2a9c4
  prs:
    - https://github.com/Transcality/django_base_login/pull/812
generated_by: lazyobserver curate
generated_at: 2026-12-16T10:00:00.000Z
---
```

Notes reach the docs repo only through a docs pull request a person opens.
Notes and handoffs are redacted local files. `lzo curate` without
`--offline` sends the ticket's redacted material (at most 100,000
characters: session metadata, commits, files, decisions and a sampled
excerpt of the ticket's conversation) to Claude through `claude -p` on the
user's account, with no tools and no MCP servers; `--offline` sends nothing.
`curate_ticket` writes only under its notes root
(`~/.lazyobserver/exports/knowledge` unless `settings.knowledgeRoot` names
another folder) and refuses any other path.

### Handoff (`lzo.handoff.v1`)

`lzo daily [--date]` and `lzo handoff --ticket CU-<id>` write
`~/.lazyobserver/exports/handoff/handoff-<date|ticket>.json` and `.md`
(`--out` to change the folder):

```json
{ "schema": "lzo.handoff.v1", "generated_at": "…",
  "scope": { "kind": "day", "date": "2026-12-16" },
  "window": { "from": "…", "to": "…" },
  "sessions": [{ "id", "repo_id", "branch", "ticket", "step", "started", "ended", "minutes", "summary" }],
  "tickets": [{ "ticket", "sessions", "commits", "prs", "steps", "last_seen" }],
  "decisions": [{ "date", "context", "choice", "rationale", "tickets" }],
  "notes": [{ "title", "body" }],
  "day_doc": { "title", "excerpt" },
  "open_threads": [{ "session", "ticket", "at", "last_prompt", "last_answer" }] }
```

`minutes` are active minutes: 5-minute slices with an event or a message.

### Health

`lzo health [--json]` (exit 1 when a check fails) and the `health` tool
grade: `daemon` (running, heartbeat), `writes` (paused for low disk),
`disk`, `capture` (today's transcript lines against the stored rows: ok from
99 %, warn from 90 %), `backlog`, `errors` (24 h), `compaction`, `eod`
(last day doc), `tasks` and `memory import` freshness.

## Each side works without the other

- **lazyobserver without the plugin.** It reads the branch itself (the
  transcript's `gitBranch`, or git at the cwd), so tickets are attributed
  on every `<type>/CU-<id>-<slug>` branch. Only `step` needs the plugin.
- **The plugin without lazyobserver.** Guard every call:
  `command -v lzo >/dev/null 2>&1 && lzo tag --hook … || true`, and treat
  the MCP tools as optional (the server may not be registered).
- Neither side writes into the other: the plugin never touches
  `~/.lazyobserver`, and lazyobserver never writes into a repo or the docs
  repo except the note and handoff files a person asks for.
