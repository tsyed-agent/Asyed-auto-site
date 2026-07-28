#!/bin/bash
# Run one scan segment on the host it is invoked on. Replaces the GitHub Actions
# daily-scan job, which stopped being usable on 2026-07-24 (Actions billing).
#
#   run-segment.sh <am1|am2|am3|pm1|pm2|pm3|am|pm> [--smoke] [--no-fuzz]
#
# Runs on both macOS (launchd, scripts/launchd/install.sh) and Linux (systemd,
# scripts/systemd/install.sh). Everything host-specific is probed at runtime
# rather than branched on uname: node's location, and whether caffeinate exists.
#
# Differences from the Actions job, all of them because the host is no longer
# ephemeral:
#   * No `d1-pull`. The local SQLite persists between runs, so it IS the working
#     copy; re-downloading ~850MB from D1 before every scan would cost more than
#     the scan. D1 stays the durable mirror, written by the delta push below.
#     (Run `node src/cli.js d1-pull` by hand if the local DB is ever lost.)
#   * No raw-archive to GitHub Releases. That existed because the runner was
#     destroyed after each run; here the raw payloads stay in the local DB.
#   * No Cloudflare secrets. Wrangler is already OAuth-authenticated on this
#     machine (`npx wrangler whoami`), so the push authenticates as you.
#
# Exit codes: 0 ok, 1 setup/lock failure, 2 scan failed but salvage ran,
# 3 scan succeeded but the final D1 publication failed.
set -uo pipefail

SEGMENT="${1:?usage: run-segment.sh <am1|am2|am3|pm1|pm2|pm3|am|pm> [--smoke] [--no-fuzz]}"
shift || true

SMOKE=""
FUZZ=1
for arg in "$@"; do
  case "$arg" in
    --smoke) SMOKE="--smoke" ;;
    --no-fuzz) FUZZ=0 ;;
    *) echo "unknown argument: $arg" >&2; exit 1 ;;
  esac
done

# Resolve the repo from this script's own location so the path (which contains
# spaces) is never hard-coded anywhere else.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$HERE/../.." && pwd)"
cd "$APP_DIR" || { echo "cannot cd to $APP_DIR" >&2; exit 1; }

# launchd hands jobs a minimal PATH that has neither Homebrew node nor npx. Linux
# hosts keep node elsewhere again, so append rather than replace, and include the
# nvm/fnm shims a systemd unit will not have sourced from a login shell.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
for n in /home/linuxbrew/.linuxbrew/bin "$HOME"/.nvm/versions/node/*/bin \
         "$HOME"/.local/share/fnm/aliases/default/bin; do
  [ -d "$n" ] && export PATH="$n:$PATH"
done
command -v node >/dev/null || { echo "node not on PATH" >&2; exit 1; }

# caffeinate is macOS-only and keeps a laptop awake for the run. A Linux VM never
# idle-sleeps, so there it is both unavailable and unnecessary — run bare.
if command -v caffeinate >/dev/null; then KEEPAWAKE=(caffeinate -i); else KEEPAWAKE=(); fi

LOG_DIR="$APP_DIR/out/scan-logs"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/$(date +%Y-%m-%d)-$SEGMENT.log"
D1_PUSH_TIMEOUT_SECONDS="${D1_PUSH_TIMEOUT_SECONDS:-75}"
D1_PUBLISH_CURSOR="$APP_DIR/data/d1-publish-watermark"
D1_PUBLISH_LOCK="/tmp/kijiji-d1-publish.lock"
case "$D1_PUSH_TIMEOUT_SECONDS" in
  ''|*[!0-9]*|0) echo "D1_PUSH_TIMEOUT_SECONDS must be a positive integer" >&2; exit 1 ;;
esac

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG"; }

collect_process_tree() {
  local parent="$1"
  local child
  if command -v pgrep >/dev/null; then
    for child in $(pgrep -P "$parent" 2>/dev/null); do
      collect_process_tree "$child"
    done
  fi
  echo "$parent"
}

terminate_process_tree() {
  local root_pid="$1"
  local tree_pids
  tree_pids="$(collect_process_tree "$root_pid")"
  # Children are listed before their parent so a blocking CLI cannot be
  # orphaned when the Node wrapper receives the same signal.
  kill $tree_pids 2>/dev/null || true
  sleep 1
  kill -KILL $tree_pids 2>/dev/null || true
}

run_final_d1_publish() {
  # D1 has one global writer path. Segment locks are intentionally independent,
  # but their final publishers must not overlap.
  if ! mkdir "$D1_PUBLISH_LOCK" 2>/dev/null; then
    if [ -n "$(find "$D1_PUBLISH_LOCK" -maxdepth 0 -mmin +5 2>/dev/null)" ]; then
      log "stale D1 publish lock (>5m), taking over"
      rmdir "$D1_PUBLISH_LOCK" 2>/dev/null || return 75
      mkdir "$D1_PUBLISH_LOCK" 2>/dev/null || return 75
    else
      log "another D1 publisher holds $D1_PUBLISH_LOCK; deferring this publish"
      return 75
    fi
  fi

  if [ ! -s "$D1_PUBLISH_CURSOR" ]; then
    log "D1 publication watermark is missing; initialize it to a verified reconciliation point before scheduled publication"
    rmdir "$D1_PUBLISH_LOCK" 2>/dev/null || true
    return 1
  fi
  local publish_since
  IFS= read -r publish_since < "$D1_PUBLISH_CURSOR"
  if ! printf '%s\n' "$publish_since" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}T.*Z$'; then
    log "invalid D1 publication watermark in $D1_PUBLISH_CURSOR"
    rmdir "$D1_PUBLISH_LOCK" 2>/dev/null || true
    return 1
  fi

  # Run publication as its own bounded process. The scan is already complete,
  # and a wedged remote CLI must not retain the segment lock for hours.
  node src/cli.js d1-push --since "$publish_since" >>"$LOG" 2>&1 &
  local push_pid=$!
  local awake_pid=""
  local deadline=$((SECONDS + D1_PUSH_TIMEOUT_SECONDS))
  local push_status=0

  # Keep a Mac awake while waiting without wrapping the publisher process; this
  # lets the timeout signal the actual Node PID rather than orphaning it behind
  # caffeinate. Linux has no caffeinate and needs no equivalent.
  if command -v caffeinate >/dev/null; then
    caffeinate -i -w "$push_pid" >/dev/null 2>&1 &
    awake_pid=$!
  fi

  while kill -0 "$push_pid" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      terminate_process_tree "$push_pid"
      wait "$push_pid" 2>/dev/null || true
      push_status=124
      break
    fi
    sleep 1
  done

  if [ "$push_status" -eq 0 ]; then
    wait "$push_pid" || push_status=$?
  fi
  [ -z "$awake_pid" ] || wait "$awake_pid" 2>/dev/null || true
  if [ "$push_status" -eq 0 ]; then
    local cursor_tmp="${D1_PUBLISH_CURSOR}.tmp.$$"
    printf '%s\n' "$WATERMARK" > "$cursor_tmp"
    mv "$cursor_tmp" "$D1_PUBLISH_CURSOR"
  fi
  rmdir "$D1_PUBLISH_LOCK" 2>/dev/null || true
  return "$push_status"
}

# One run per segment at a time — the equivalent of the Actions concurrency
# group. Different segments scan disjoint model sets and may overlap freely.
# flock isn't on macOS, so use an atomic mkdir as the lock.
LOCK="/tmp/kijiji-scan-$SEGMENT.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  # A lock older than 6h is a crashed run, not a live one (the scan's own wall
  # budget is 5h) — take it over rather than skipping this segment forever.
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +360 2>/dev/null)" ]; then
    log "stale lock for $SEGMENT (>6h), taking over"
    rmdir "$LOCK" 2>/dev/null || true
    mkdir "$LOCK" 2>/dev/null || { log "could not take stale lock, aborting"; exit 1; }
  else
    log "segment $SEGMENT already running (lock $LOCK held), skipping"
    exit 0
  fi
fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

# Fuzz the start so runs aren't byte-for-byte identical day to day (the
# anti-fingerprinting property the Actions crons had via a random sleep).
if [ "$FUZZ" = "1" ]; then
  DELAY=$(( RANDOM % 1201 ))   # 0-20 min
  log "fuzzing start by ${DELAY}s"
  sleep "$DELAY"
fi

case "$SEGMENT" in
  am|pm) SCOPE_FLAG=(--group "$SEGMENT") ;;
  *)     SCOPE_FLAG=(--segment "$SEGMENT") ;;
esac

WATERMARK="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
log "=== scan $SEGMENT start (watermark $WATERMARK) ==="

# On a Mac, KEEPAWAKE is `caffeinate -i` — without it a scheduled scan on a
# sleeping laptop dies partway through (-i blocks idle sleep only, so closing the
# lid still suspends). On the Linux VM it expands to nothing.
STATUS=0
PUBLISH_STATUS=0
"${KEEPAWAKE[@]}" node src/cli.js scan "${SCOPE_FLAG[@]}" --checkpoint-minutes 0 $SMOKE >>"$LOG" 2>&1 || STATUS=$?
if [ "$STATUS" -ne 0 ]; then
  log "scan exited $STATUS — continuing to salvage whatever was written"
fi

# Salvage steps always run, matching the workflow's `if: always()`: a scan that
# died partway still has rows worth deduping and pushing.
if [ -f data/kijiji.sqlite ]; then
  log "dedupe"
  "${KEEPAWAKE[@]}" node src/cli.js dedupe >>"$LOG" 2>&1 || log "dedupe failed (non-fatal)"
  log "d1-push (durable cursor: $D1_PUBLISH_CURSOR)"
  run_final_d1_publish || PUBLISH_STATUS=$?
  if [ "$PUBLISH_STATUS" -eq 124 ]; then
    log "D1 publish timed out after ${D1_PUSH_TIMEOUT_SECONDS}s"
  elif [ "$PUBLISH_STATUS" -eq 75 ]; then
    log "D1 publish deferred because another publisher is active"
  elif [ "$PUBLISH_STATUS" -ne 0 ]; then
    log "D1 publish failed (exit $PUBLISH_STATUS)"
  fi
else
  log "no local DB — nothing to dedupe or push"
fi

log "=== scan $SEGMENT done (scan exit $STATUS, D1 publish exit $PUBLISH_STATUS) ==="

# Keep 30 days of logs.
find "$LOG_DIR" -name '*.log' -mtime +30 -delete 2>/dev/null || true

[ "$STATUS" -eq 0 ] || exit 2
[ "$PUBLISH_STATUS" -eq 0 ] || exit 3
