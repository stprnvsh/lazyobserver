#!/bin/sh
# lazyobserver team install: CLI, daemon, hooks, MCP and the daily job, for a
# teammate's laptop. Idempotent: safe to re-run after a pull.
#
#   scripts/install.sh [--dry-run] [--workspace NAME] [--github-org ORG]
#                      [--claude-dir DIR] [--no-launchd] [--distill]
#
# The store is ~/.lazyobserver, embeddings run locally, redaction is on.
# Repos are attributed by their git remote (every repo of --github-org
# belongs to the workspace), not by a list. The daily job sends nothing to
# Claude unless --distill: then each morning's eod sends a redacted, sampled
# excerpt of the day's conversation (at most 100,000 chars) to Claude
# through claude -p on your account, with no tools and no MCP.
# LZO_CLI and LZO_NPM replace the lzo and npm commands (tests).
set -eu

DRY=0
WORKSPACE=transcality
ORG=Transcality
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
LAUNCHD=1
DISTILL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --workspace) WORKSPACE="$2"; shift ;;
    --github-org) ORG="$2"; shift ;;
    --claude-dir) CLAUDE_DIR="$2"; shift ;;
    --no-launchd) LAUNCHD=0 ;;
    --distill) DISTILL=1 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

REPO=$(cd "$(dirname "$0")/.." && pwd)
CLI="${LZO_CLI:-node $REPO/packages/cli/dist/index.js}"
NPM="${LZO_NPM:-npm}"

step() { printf '\n== %s\n' "$1"; }
run() {
  echo "+ $*"
  [ "$DRY" = 1 ] && return 0
  sh -c "$*"
}
try() {  # a step that may already be done
  echo "+ $* (ok if it already exists)"
  [ "$DRY" = 1 ] && return 0
  sh -c "$*" || true
}

step "check prerequisites"
command -v node >/dev/null || { echo "node >= 20 is required" >&2; exit 1; }
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 20 ] || { echo "node >= 20 is required (found $NODE_MAJOR)" >&2; exit 1; }
command -v git >/dev/null || { echo "git is required" >&2; exit 1; }
command -v claude >/dev/null || echo "note: claude CLI not on PATH; lzo mcp install and lzo eod need it"

step "build"
run "cd '$REPO' && $NPM ci --no-audit --no-fund && $NPM run build"

step "install the CLI globally (lzo, lazyobserver -> this checkout)"
run "$NPM install -g '$REPO/packages/cli'"

step "home, store, local embedding model; redaction on"
run "$CLI init"
run "$CLI redaction on"

step "profile and workspace (repos by git remote, org $ORG)"
try "$CLI profile add work --config-dir '$CLAUDE_DIR'"
try "$CLI workspace add '$WORKSPACE' --github-orgs '$ORG' --profile work"
run "$CLI workspace use '$WORKSPACE'"

# no `lzo migrate` here: it refuses while the daemon runs (a re-run aborted
# on it), and the daemon adds new store columns itself when it starts
step "capture hooks, SessionStart brief and telemetry (settings.json is backed up)"
run "$CLI capture install"

step "MCP tools in every Claude session"
run "$CLI mcp install"

step "daemon and daily job"
if [ "$(uname)" = "Darwin" ] && [ "$LAUNCHD" = 1 ]; then
  run "$CLI daemon install-launchd"
  if [ "$DISTILL" = 1 ]; then run "$CLI daemon install-daily --distill"; else run "$CLI daemon install-daily"; fi
else
  run "$CLI daemon start"
  echo "note: no launchd here: start the daemon at login and run 'lzo daily --catch-up' each morning (cron)"
fi

step "verify"
try "$CLI doctor --no-model"
try "$CLI health"
echo
echo "done. New Claude sessions are captured; try: lzo health, lzo ticket CU-<id>"
