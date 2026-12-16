#!/bin/sh
# lazyobserver cutover to fix/lzo-1216-deep-dive. Run as is: sh ~/wt/lzo-1216/deploy.sh
#
# ROLLBACK (one line; the previous build runs on the migrated store as is):
#   launchctl bootout gui/$(id -u)/com.lazyobserver.daemon; git -C ~/lazyobserver reset -q --hard 459f318 && (cd ~/lazyobserver && npm ci --no-audit --no-fund && npm run build) && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.lazyobserver.daemon.plist && launchctl bootout gui/$(id -u)/com.lazyobserver.daily 2>/dev/null; rm -f ~/Library/LaunchAgents/com.lazyobserver.daily.plist
#
# Steps: stop the daemon, fast-forward main and build, install the CLI, take
# an APFS clone of the store, migrate + backfill, re-redact the store, exports
# and logs, start the daemon and the daily job, wait for capture to catch up,
# check health, then delete the clone (it holds unredacted rows). On a failed
# health check the clone is kept and the restore line is printed; delete it
# once you are done with it.
#
# Duration measured on a copy of the live data: backfill ~7 min (35,271
# messages recovered and embedded, 451k events attributed), redaction ~2.5 min.
# Capture pauses meanwhile; hooks keep spooling and the transcripts stay on
# disk, so nothing is lost: the daemon catches up when it starts.
set -eu

REPO="$HOME/lazyobserver"
HOME_DIR="$HOME/.lazyobserver"
BRANCH=fix/lzo-1216-deep-dive
PREV=459f318
PLIST="$HOME/Library/LaunchAgents/com.lazyobserver.daemon.plist"
GUI="gui/$(id -u)"
# the node launchd runs the daemon with (nvm is not on launchd's PATH)
NODE=$(/usr/libexec/PlistBuddy -c "Print :ProgramArguments:0" "$PLIST")
NODE_BIN=$(dirname "$NODE")
export PATH="$NODE_BIN:$PATH"
LZO="node $REPO/packages/cli/dist/index.js"
BACKUP="$HOME_DIR/cutover-backup-1216"

say() { printf '\n== %s\n' "$1"; }

say "preflight"
[ "$(git -C "$REPO" rev-parse --abbrev-ref HEAD)" = main ] || { echo "$REPO is not on main" >&2; exit 1; }
[ "$(git -C "$REPO" rev-parse --short main)" = "$PREV" ] || echo "note: main is not at $PREV; rollback line assumes $PREV"
git -C "$REPO" merge-base --is-ancestor main "$BRANCH" || { echo "$BRANCH does not contain main" >&2; exit 1; }
[ -z "$(git -C "$REPO" status --porcelain --untracked-files=no)" ] || { echo "$REPO has uncommitted changes" >&2; exit 1; }
[ ! -e "$BACKUP" ] || { echo "$BACKUP exists from an earlier run; remove it first" >&2; exit 1; }

say "stop the daemon"
launchctl bootout "$GUI/com.lazyobserver.daemon" 2>/dev/null || true
i=0
while pgrep -f "packages/daemon/dist/index.js run" >/dev/null; do
  i=$((i + 1)); [ $i -gt 60 ] && { echo "daemon still running after 60 s" >&2; exit 1; }
  sleep 1
done
rm -f "$HOME_DIR/daemon.pid"

say "fast-forward main to $BRANCH and build"
git -C "$REPO" merge -q --ff-only "$BRANCH"
(cd "$REPO" && npm ci --no-audit --no-fund && npm run build)

say "install the CLI globally (lzo -> $REPO/packages/cli)"
npm install -g "$REPO/packages/cli"

say "clone the store before changing it (APFS clone: instant, no extra space)"
mkdir -p "$BACKUP"
cp -cR "$HOME_DIR/db" "$BACKUP/db"
cp -cR "$HOME_DIR/exports" "$BACKUP/exports"
cp -cR "$HOME_DIR/logs" "$BACKUP/logs"
cp -c "$HOME_DIR/transcript-state.json" "$BACKUP/"

say "migrate: new columns, recover lost messages, attribute history"
$LZO migrate --backfill

say "re-redact the store, exports and logs"
$LZO redact --retro --dry-run
$LZO redact --retro

say "start the daemon and the daily job"
launchctl bootstrap "$GUI" "$PLIST"
$LZO daemon install-daily

say "wait for capture to catch up (up to 10 min)"
i=0
until $LZO health --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);process.exit(r.daemon.running&&r.capture.completeness>=0.99?0:1)})'; do
  i=$((i + 1)); [ $i -gt 60 ] && break
  sleep 10
done

say "health"
if $LZO health; then
  rm -rf "$BACKUP"
  echo "health ok: the pre-cutover clone (unredacted) is deleted"
else
  echo "health FAILED: the clone is kept at $BACKUP"
  echo "restore: launchctl bootout $GUI/com.lazyobserver.daemon; rm -rf $HOME_DIR/db $HOME_DIR/exports && cp -cR $BACKUP/db $BACKUP/exports $HOME_DIR/ && cp -c $BACKUP/transcript-state.json $HOME_DIR/; then the ROLLBACK line at the top of this script"
  echo "delete $BACKUP when you are done: it holds unredacted rows"
  exit 1
fi
