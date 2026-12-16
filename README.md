# lazyobserver

Local-first observability, memory and reporting for Claude Code work.

lazyobserver records everything you and your agents do across Claude Code
(CLI, VS Code extension, and tool-launched sessions), keeps two memory
planes — durable **codebase memory** (what the code is and why) and a
**daily journal** (what was discussed, decided, and by whom) — syncs your
**tasks** two-way with ClickUp and GitHub Issues, and generates **daily
reports** and a **local web dashboard** with full observability.

The store is an embedded LanceDB on your machine with fully local
embeddings (transformers.js/ONNX).

What leaves the machine, exactly:

- **To Claude (Anthropic), through `claude -p` on your own account**, only
  when you run `lzo eod` or `lzo curate` without `--offline`, or opt the
  daily job in with `--distill`: a redacted, evenly sampled excerpt of the
  day's (or the ticket's) conversation plus session metadata (repos,
  branches, files touched, commit SHAs, decisions), at most 100,000
  characters. That run has no tools, no MCP servers, no slash commands and
  no saved session. The MCP tool `curate_ticket` hands the same material to
  the calling agent, which is already a Claude session.
- **To ClickUp and GitHub**, only when you connect them: task pulls, and the
  status and comments you push with `lzo tasks`.
- Nothing else: the store (`~/.lazyobserver`), the embeddings, notes and
  handoffs stay on this machine.

## Status

| Milestone | Contents | State |
|---|---|---|
| M1 Foundation | monorepo, config/registry, LanceDB store, local embeddings, `init`/`doctor` | ✅ |
| M2 Capture | hooks, spool, daemon, transcript watcher, OTLP receiver, launchd | ✅ |
| M3 Memory | MCP server, SessionStart brief, EOD distiller, MEMORY.md projection, importer, `ask` | ✅ |
| M4 Tasks | ClickUp + GitHub adapters, two-way sync, sprints, `--mine`, `tasks`/`work`/`link`, MCP task tools | ✅ |
| M5 Reports + Web | report generator (md/html/json), local dashboard, exports | ✅ |
| M6 Polish | workspace/profile management, redaction toggle, docs | ✅ |

## Install (team)

```bash
git clone https://github.com/stprnvsh/lazyobserver && cd lazyobserver
scripts/install.sh                 # --dry-run to see the steps first
```

One command sets up everything on a teammate's laptop, idempotently:
build, the global `lzo` (linked to this checkout), `~/.lazyobserver` with
redaction **on**, a `work` profile for `~/.claude`, a `transcality`
workspace that owns every repo whose `origin` is on the `Transcality`
GitHub org (no repo list: `--github-org` / `--workspace` to change), the
store schema, capture hooks with the SessionStart brief, the MCP server,
the daemon under launchd and the daily job (`lzo daily --catch-up` at
07:10: memory import, task pull, handoff), then `lzo doctor` and `lzo health`.

The daily job does not distil: it sends nothing to Claude unless you install
it with `scripts/install.sh --distill` (or `lzo daemon install-daily
--distill`). See "What leaves the machine" at the top.

### Upgrading an existing install

```bash
git pull
launchctl bootout gui/$(id -u)/com.lazyobserver.daemon     # wait until it has exited
npm run build                       # npm ci only if package-lock.json changed
cp -cR ~/.lazyobserver/db ~/lzo-pre-upgrade-db               # APFS clone: holds unredacted rows
lzo migrate --backfill              # new columns, duplicate ids collapsed, history attributed
lzo redact --retro --values-from ~/lzo-pre-upgrade-db        # verifies itself; re-run to resume
lzo redact --verify --clone ~/lzo-pre-upgrade-db             # the gate
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.lazyobserver.daemon.plist
lzo health && rm -rf ~/lzo-pre-upgrade-db
```

`lzo migrate` and `lzo redact --retro` write the store directly, so they
refuse to run while the daemon does.

## Setup (one time)

```bash
lzo init                                          # dirs, config, store, local embedding model
lzo profile add work --config-dir ~/.claude       # a profile = one Claude account
lzo workspace add myws --repos ~/repo1,~/repo2 --profile work
lzo workspace use myws

lzo capture install       # hooks + telemetry into every profile's settings.json (backed up)
lzo daemon install-launchd # collector survives reboots (or: lzo daemon start)
lzo mcp install            # memory/task tools in every new Claude session
lzo import claude-memory   # optional: migrate existing auto-memory markdown

lzo doctor                 # verifies every piece end-to-end
```

From that moment every Claude Code session — any repo, CLI or VS Code — is
captured continuously. New sessions open with a context brief (last day doc,
today's notes, the repo's top memories) and carry the MCP tools.

## Daily flow

```bash
lzo tasks sync             # pull ClickUp + GitHub (two-way base state)
lzo tasks --mine           # what's on MY plate (identity auto-resolved)
lzo work 86caeepxm         # launch claude on a task: right repo, pinned
                           #   profile, context injected, events task-tagged

# ... work all day, everything is captured ...

lzo tasks done 86caeepxm   # push: source status -> done + completion comment
lzo eod                    # distill the day -> journal + memory + decisions
lzo report --export html   # the daily observability report
lzo web                    # dashboard: today / tasks / journal / search
```

## Command reference

### Setup & health
| Command | What it does |
|---|---|
| `lzo init` | create `~/.lazyobserver` (dirs, config, LanceDB tables, embedding model) |
| `lzo doctor [--no-model]` | verify install: store, model, hooks, telemetry, daemon, transcripts |
| `lzo status` | config summary, store row counts, capture health, spool backlog |
| `lzo health [--json]` | capture completeness today, backlog, errors, disk, last compaction and day doc, task and memory-import freshness; exit 1 on a failed check |
| `lzo migrate [--backfill] [--since] [--dry-run]` | add new columns; recover lost messages and attribute history from transcripts (daemon stopped) |
| `lzo redact --retro [--dry-run]` | re-scrub stored rows, exports and logs with the current patterns (daemon stopped) |

### The Code Development Workflow
| Command | What it does |
|---|---|
| `lzo tag --session <id> [--ticket CU-<id>] [--step <step>]` | set or override a session's ticket and workflow step (`--hook` for the plugin's SessionStart hook) |
| `lzo ticket CU-<id> [--json]` | a ticket's sessions, prompts, files, commits, PRs and decisions, across repos and days |
| `lzo curate --ticket CU-<id> [--out dir] [--offline] [--dry-run]` | knowledge notes (decision, fact, gotcha, story_status) for a docs PR |
| `lzo handoff --ticket CU-<id>` / `lzo daily [--date] [--catch-up]` | `lzo.handoff.v1` JSON + markdown; `--catch-up` imports memory, syncs tasks and distils missing days first |
| `lzo decisions [--ticket] [--repo] [--since] [--text]` | the decisions register |
| `lzo area --paths a,b --stories US-12 --keywords x` | what was learned before about an area |

The contract with the workflow plugin (what it may call, the MCP tool
schemas, the note and handoff formats) is [docs/WORKFLOW.md](docs/WORKFLOW.md).

### Profiles & workspaces
| Command | What it does |
|---|---|
| `lzo profile add <name> --config-dir <path>` | register a Claude account (auth only) |
| `lzo profile list` | profiles + which workspaces pin them |
| `lzo profile remove <name>` | refuses while a workspace pins it |
| `lzo workspace add <name> [--repos a,b] [--profile p]` | named set of repo folders |
| `lzo workspace show <name>` | repos, pinned profile, task connections |
| `lzo workspace use / list / remove <name>` | manage workspaces |
| `lzo workspace pin/unpin <ws> [profile]` | company code never runs on a personal account |
| `lzo workspace repo add/remove <ws> <path>` | a repo may belong to several workspaces |

### Capture
| Command | What it does |
|---|---|
| `lzo capture install` | hook script + SessionStart brief + OTel env into every profile (non-destructive, backed up) |
| `lzo capture uninstall` | removes exactly ours; user settings survive |
| `lzo daemon start/stop/status` | the collector — the ONLY LanceDB writer |
| `lzo daemon install-launchd / uninstall-launchd` | keep it alive across reboots |

### Memory
| Command | What it does |
|---|---|
| `lzo ask "<question>"` | hybrid recall across codebase memory, journals, conversations |
| `lzo eod [--date] [--offline]` | distill the day: day doc + memory upserts + decisions + MEMORY.md projections + export |
| `lzo brief` | the SessionStart context block (hooks call this automatically) |
| `lzo import claude-memory` | migrate `~/.claude/projects/*/memory/*.md` (idempotent) |

MCP tools available in every session: `memory_search`, `work_recall`,
`memory_save`, `journal_note`, `daily_brief`, `tasks_today`, `task_update`,
and for the workflow `ticket_recall`, `curate_ticket`, `area_recall`,
`decisions`, `handoff`, `health` ([docs/WORKFLOW.md](docs/WORKFLOW.md)).

### Tasks
| Command | What it does |
|---|---|
| `lzo connect clickup [--token k] [--team id] [--lists ids] [--sprint-folders ids] [--browse]` | API key only is enough — team auto-discovered; `--browse` prints spaces/folders/lists |
| `lzo connect github --repos owner/a,owner/b` | rides your existing `gh` auth |
| `lzo tasks sync` | pull all sources (paginated; sprints resolve the CURRENT list by date; multi-list tasks included) |
| `lzo tasks [--mine] [--assignee name] [--today] [--all]` | the unified list |
| `lzo tasks show/start/done/link <ref>` | detail / push in-progress / push done + comment with branch+PR / attach cwd+branch |
| `lzo work <ref>` | launch claude on the task (pinned profile, context injected, events tagged) |

### Reports & dashboard
| Command | What it does |
|---|---|
| `lzo report [--date] [--export md\|html\|json]` | worked-on + completed tasks, sprint progress, per-task time, sessions/tokens/cost, user-vs-agent split, decisions, day doc |
| `lzo web [--port]` | React dashboard at 127.0.0.1:43180 — Today (expandable event timeline) / Tasks (assignee filter) / Journal / Search + exports |

### Redaction
| Command | What it does |
|---|---|
| `lzo redaction on/off/status` | secret scrubbing at capture (default ON) |
| `lzo redact --retro [--dry-run]` | re-scrub what is already stored, plus exports and logs |

Secrets are scrubbed at **capture time** (event payloads, transcript
messages, memory writes) and on every **handoff** (reports, day docs, the
session brief, MCP answers, the web API, notes): AWS key ids and bare
secret keys, GitHub, GitLab, Slack (tokens and webhooks), ClickUp, Stripe,
Google, SendGrid, npm, SMTP2GO and OpenAI/Anthropic keys, JWTs, `Bearer`,
`Basic` and `Token` headers, URL-embedded credentials, private-key blocks,
`--password`-style flags, `NAME_SECRET=`/`"client_secret":` assignments and
email addresses. Values that are types, env references, paths or numbers
are left alone, and JSON path fields (`file_path`, `cwd`, ...) are never
rewritten. JSON payloads are redacted field by field and stay valid. `lzo redact --retro` applies the current patterns to rows
captured earlier and prunes every older table version, so no unredacted
copy stays on disk.

## Architecture

```
~/.lazyobserver/
├── config.json         # profiles, workspaces, connections, settings
├── db/                 # LanceDB: events, messages, sessions, tasks,
│                       #   codebase_memory, memory_chunks, daily_memory,
│                       #   decisions, artifacts
├── spool/              # hook events + memory writes pending ingest
├── exports/            # reports and day docs
├── models/             # cached local embedding model
├── bin/                # hook + brief scripts
└── logs/
```

**Capture** (three redundant paths): user-level Claude Code hooks spool every
event (atomic per-event files, `exit 0` always — a hook can never break a
session); the daemon tails every profile's transcript JSONLs with persisted
byte offsets (no historic backfill — import is explicit); an OTLP receiver
takes per-request token/cost telemetry.

**Single writer**: LanceDB on a local filesystem is not safe for concurrent
writers. The daemon is the only process that writes; the CLI, MCP server, web
app and eod queue writes through the spool and read directly (MVCC-safe).

**Memory**: LanceDB is canonical; retrieval is hybrid (BM25 + vector + RRF)
so exact identifiers and semantic phrasing both hit; embeddings are computed
on-device (all-MiniLM-L6-v2, 384-dim). `MEMORY.md` projections keep native
Claude Code auto-memory working (only a marked block is ever touched).
The EOD distiller runs one `claude -p` call on your own account (`--offline`
for a mechanical day doc with zero LLM).

**Tasks**: unified model (`source:id`), one status vocabulary, two-way —
pulls paginate past ClickUp's 100/page cap and use `include_timl` so tasks
living in multiple lists count as sprint members; sprint FOLDERS are stored
and the current sprint list resolves by date at each sync; pushes respect
each list's own status vocabulary and comment with branch/PR.

## Troubleshooting

- `lzo doctor` first — every check is real.
- Capture not flowing? `lzo daemon status` (heartbeat + counters), then
  `~/.lazyobserver/logs/daemon.log`. Hooks apply to sessions started AFTER
  `lzo capture install`.
- Spool backlog growing? The daemon is down — launchd restarts it, or
  `lzo daemon start`.
- Search misses fresh rows? BM25 joins within one maintenance cycle (5 min);
  vector search covers new rows immediately.
- Wrong/stale sprint? The current sprint list is picked by date range —
  `lzo connect clickup --browse` shows what the folder contains.

## Uninstall

```bash
lzo capture uninstall && lzo mcp uninstall
lzo daemon uninstall-launchd && lzo daemon stop
rm -rf ~/.lazyobserver          # the data
```

## Development

```bash
npm run build   # core -> daemon -> mcp -> cli -> web (Vite/React)
npm test        # builds, then runs every workspace's suite

# frontend dev mode (hot reload, proxies the API):
npm run dev -w @lazyobserver/web
```

Strict TDD: every test encodes a real requirement; capture fixtures mirror
real transcript/hook/API shapes observed live.
