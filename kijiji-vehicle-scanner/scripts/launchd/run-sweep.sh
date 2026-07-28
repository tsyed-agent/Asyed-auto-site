#!/bin/bash
# Run one delisting sweep on this machine (scripts/liveness-sweep.mjs).
#
#   run-sweep.sh [--limit N] [--dry-run]
#
# Scheduled four times a day by install.sh at 12:00, 15:00, 18:00 and 20:30 local
# — every slot deliberately outside the scan windows (06:00-11:00 and
# 22:00-03:30), because both jobs hit the same two hosts from the same
# residential IP and overlapping them is what gets that IP rate-limited.
#
# The sweep itself is HEAD-only and holds ~4 requests/sec, so a full pass over
# ~19k listings takes about an hour of mostly-idle wall time and downloads no
# page bodies at all. The scan lock below is advisory in the other direction: if
# a scan segment is somehow still running (it overran, or was started by hand),
# skip this sweep rather than double up on the hosts.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$HERE/../.." && pwd)"
cd "$APP_DIR" || { echo "cannot cd to $APP_DIR" >&2; exit 1; }

# launchd hands jobs a minimal PATH that has neither Homebrew node nor npx; a
# systemd unit on the Linux VM has not sourced a login shell either.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
for n in /home/linuxbrew/.linuxbrew/bin "$HOME"/.nvm/versions/node/*/bin \
         "$HOME"/.local/share/fnm/aliases/default/bin; do
  [ -d "$n" ] && export PATH="$n:$PATH"
done
command -v node >/dev/null || { echo "node not on PATH" >&2; exit 1; }

# macOS-only; the VM never idle-sleeps. See run-segment.sh.
if command -v caffeinate >/dev/null; then KEEPAWAKE=(caffeinate -i); else KEEPAWAKE=(); fi

LOG_DIR="$APP_DIR/out/sweep-logs"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/$(date +%Y-%m-%d-%H%M).log"
log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG"; }

# Don't compete with a scan for the same hosts.
for seg in am1 am2 am3 pm1 pm2 pm3; do
  if [ -d "/tmp/kijiji-scan-$seg.lock" ]; then
    log "scan segment $seg is running — skipping this sweep"
    exit 0
  fi
done

# One sweep at a time.
LOCK="/tmp/kijiji-liveness.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +180 2>/dev/null)" ]; then
    log "stale sweep lock (>3h), taking over"
    rmdir "$LOCK" 2>/dev/null || true
    mkdir "$LOCK" 2>/dev/null || { log "could not take stale lock, aborting"; exit 1; }
  else
    log "a sweep is already running, skipping"
    exit 0
  fi
fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

log "=== liveness sweep start ==="
STATUS=0
# --stale-hours 5 skips anything already checked this cycle, so four daily sweeps
# cover the corpus without re-probing the same rows within a few hours of each other.
"${KEEPAWAKE[@]}" node scripts/liveness-sweep.mjs --stale-hours 5 "$@" >>"$LOG" 2>&1 || STATUS=$?
log "=== liveness sweep done (exit $STATUS) ==="

find "$LOG_DIR" -name '*.log' -mtime +30 -delete 2>/dev/null || true
exit "$STATUS"
