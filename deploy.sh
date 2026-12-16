#!/bin/sh
# lazyobserver cutover to fix/lzo-1216-deep-dive.
#
#   sh ~/wt/lzo-1216/deploy.sh               runs detached, logs to ~/.lazyobserver/logs/cutover-1216.log
#   sh ~/wt/lzo-1216/deploy.sh --foreground  runs attached
#
# Re-run it to resume: every step is safe to repeat, and a redaction killed
# midway is completed by running it again (it takes the scrubbed values from
# the pre-cutover clone). The clone, which holds unredacted rows, is deleted
# only after the redaction verified itself, the clone gate passed and
# lzo health passed; otherwise it is kept and the restore line is printed.
#
# ROLLBACK (one line; the previous build runs on the migrated store as is):
#   launchctl bootout gui/$(id -u)/com.lazyobserver.daemon 2>/dev/null; while pgrep -f "packages/daemon/dist/index.js run" >/dev/null; do sleep 1; done; git -C ~/lazyobserver reset -q --hard 459f318 && (cd ~/lazyobserver && npm run build) && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.lazyobserver.daemon.plist; launchctl bootout gui/$(id -u)/com.lazyobserver.daily 2>/dev/null; rm -f ~/Library/LaunchAgents/com.lazyobserver.daily.plist
#
# Duration on a copy of the live data: backfill ~7 min, redaction ~4 min,
# gate ~3 min. Capture pauses meanwhile; hooks keep spooling and transcripts
# stay on disk, so the daemon catches up when it starts.
set -eu

REPO="$HOME/lazyobserver"
HOME_DIR="$HOME/.lazyobserver"
BRANCH=fix/lzo-1216-deep-dive
PREV=459f318
PLIST="$HOME/Library/LaunchAgents/com.lazyobserver.daemon.plist"
GUI="gui/$(id -u)"
LOG="$HOME_DIR/logs/cutover-1216.log"
BACKUP="$HOME_DIR/cutover-backup-1216"
DAEMON_MATCH="packages/daemon/dist/index.js run"

# detach unless asked not to: the run takes ~15 min and must survive the terminal
if [ "${1:-}" != "--foreground" ] && [ -z "${LZO_CUTOVER_CHILD:-}" ]; then
  mkdir -p "$(dirname "$LOG")"
  LZO_CUTOVER_CHILD=1 nohup sh "$0" --foreground >>"$LOG" 2>&1 &
  echo "cutover running detached (pid $!); follow it with: tail -f $LOG"
  exit 0
fi

NODE=$(/usr/libexec/PlistBuddy -c "Print :ProgramArguments:0" "$PLIST")
NODE_BIN=$(dirname "$NODE")
export PATH="$NODE_BIN:$PATH"
LZO="node $REPO/packages/cli/dist/index.js"
STEP=start

say() { STEP="$1"; printf '\n== %s %s\n' "$(date '+%H:%M:%S')" "$1"; }
daemon_running() { pgrep -f "$DAEMON_MATCH" >/dev/null; }
wait_daemon_exit() {
  i=0
  while daemon_running; do
    i=$((i + 1)); [ $i -gt 120 ] && { echo "the daemon did not exit in 120 s" >&2; return 1; }
    sleep 1
  done
}

on_exit() {
  code=$?
  echo
  echo "== cutover $( [ $code -eq 0 ] && echo finished || echo "STOPPED at step: $STEP (exit $code)" )"
  if daemon_running; then echo "daemon: running"; else echo "daemon: stopped"; fi
  if [ -e "$BACKUP" ]; then
    echo "clone (unredacted, delete when done): $BACKUP"
    echo "next: fix the cause above and re-run: sh $0   (it resumes)"
    echo "restore instead: launchctl bootout $GUI/com.lazyobserver.daemon 2>/dev/null; while pgrep -f \"$DAEMON_MATCH\" >/dev/null; do sleep 1; done; rm -rf $HOME_DIR/db $HOME_DIR/exports && cp -cR $BACKUP/db $BACKUP/exports $HOME_DIR/ && cp -c $BACKUP/transcript-state.json $HOME_DIR/; then the ROLLBACK line at the top of $0"
  elif [ $code -ne 0 ]; then
    echo "next: re-run: sh $0"
  fi
}
trap on_exit EXIT

say "preflight"
[ "$(git -C "$REPO" rev-parse --abbrev-ref HEAD)" = main ] || { echo "$REPO is not on main" >&2; exit 1; }
git -C "$REPO" merge-base --is-ancestor main "$BRANCH" || { echo "$BRANCH does not contain main" >&2; exit 1; }
[ -z "$(git -C "$REPO" status --porcelain --untracked-files=no)" ] || { echo "$REPO has uncommitted changes" >&2; exit 1; }

say "stop the daemon"
launchctl bootout "$GUI/com.lazyobserver.daemon" 2>/dev/null || true
wait_daemon_exit
rm -f "$HOME_DIR/daemon.pid"

say "fast-forward main to $BRANCH and build (dependencies unchanged since $PREV: no npm ci)"
git -C "$REPO" merge -q --ff-only "$BRANCH"
(cd "$REPO" && npm run build)

say "install the CLI globally (lzo -> $REPO/packages/cli)"
npm install -g "$REPO/packages/cli"

if [ -e "$BACKUP/done" ]; then
  say "clone exists from an earlier run: resuming with it"
else
  say "clone the store before changing it (APFS clone: instant, no extra space)"
  rm -rf "$BACKUP"
  mkdir -p "$BACKUP"
  cp -cR "$HOME_DIR/db" "$BACKUP/db"
  cp -cR "$HOME_DIR/exports" "$BACKUP/exports"
  cp -cR "$HOME_DIR/logs" "$BACKUP/logs"
  cp -c "$HOME_DIR/transcript-state.json" "$BACKUP/"
  touch "$BACKUP/done"
fi

say "migrate: new columns, collapse duplicate ids, recover lost messages, attribute history"
$LZO migrate --backfill

say "re-redact the store, exports and logs (verifies itself; values also from the clone)"
$LZO redact --retro --values-from "$BACKUP/db"

say "gate: compare with the clone (nothing lost, JSON valid, paths kept, no value left)"
$LZO redact --verify --clone "$BACKUP/db"

say "start the daemon and the daily job (the daily job sends nothing to Claude)"
launchctl bootstrap "$GUI" "$PLIST" 2>/dev/null || launchctl kickstart "$GUI/com.lazyobserver.daemon"
$LZO daemon install-daily

say "wait for capture to catch up (up to 20 min)"
i=0
until $LZO health --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);process.exit(r.daemon.running&&r.capture.completeness>=0.99?0:1)})'; do
  i=$((i + 1)); [ $i -gt 120 ] && break
  sleep 10
done

say "health"
$LZO health

say "delete the clone (the redaction, the clone gate and health all passed)"
rm -rf "$BACKUP"
echo "done: the pre-cutover clone with unredacted rows is deleted"
