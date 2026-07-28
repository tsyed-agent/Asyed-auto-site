#!/bin/bash
# Install (or remove) the systemd user timers that run the scan and delisting
# sweep on the OpenClaw VM.
#
#   ./install.sh              install + enable all timers
#   ./install.sh --uninstall  disable + delete all timers
#   ./install.sh --status     show what is enabled and when each next fires
#
# This is the Linux counterpart to scripts/launchd/install.sh. Both drive the
# same two runners (run-segment.sh, run-sweep.sh), which probe for node and
# caffeinate at runtime rather than branching on the OS.
#
# Why the VM and not the Mac: the two hosts can each do only half the job. The
# Mac has Cloudflare OAuth but sleeps, and the laptop is not always on. The VM is
# always up and its egress reaches Kijiji unthrottled — the datacenter IP that
# drew 429s was GitHub's, not this one (2026-07-24: 48/48 Kijiji searches OK,
# ~950 pages, 8,104 listings across three segments, zero rate limits).
#
# TIMEZONE. The VM runs UTC but the schedule is expressed in Toronto nominals via
# an explicit `America/Toronto` suffix on each OnCalendar (systemd >= 252). That
# keeps the scan windows anchored to local market hours and, unlike the old UTC
# Actions crons, does not silently shift by an hour when DST ends.
#
# LINGER. User timers only fire while the user has a session unless lingering is
# enabled. install.sh enables it, otherwise every timer would stop at logout.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$HERE/../.." && pwd)"
RUNNER="$APP_DIR/scripts/launchd/run-segment.sh"
SWEEPER="$APP_DIR/scripts/launchd/run-sweep.sh"
UNITS="$HOME/.config/systemd/user"
PREFIX="kijiji-scan"
SWEEP_PREFIX="kijiji-sweep"

# segment:HH:MM — the same Toronto nominals the Actions crons targeted, staggered
# 75 minutes apart so serialized runs don't pile up.
SEGMENTS=(
  "am1:06:00"
  "am2:07:15"
  "am3:08:30"
  "pm1:22:00"
  "pm2:23:15"
  "pm3:00:30"
)

# Delisting sweeps, four a day, every slot in the gap between the scan windows
# (06:00-11:00 and 22:00-03:30). Both jobs hit the same two hosts from the same
# egress IP; run-sweep.sh also checks the scan locks and bails if a segment
# overran into its slot.
SWEEPS=(
  "s1:12:00"
  "s2:15:00"
  "s3:18:00"
  "s4:20:30"
)

TZ_NAME="America/Toronto"

write_unit() {
  local label="$1" desc="$2" exec_line="$3" when="$4"
  cat > "$UNITS/$label.service" <<EOF
[Unit]
Description=$desc
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$APP_DIR
ExecStart=$exec_line
# A segment's own wall budget is 5h; give it headroom then kill rather than
# letting a wedged run hold its lock into the next day.
TimeoutStartSec=6h
EOF

  cat > "$UNITS/$label.timer" <<EOF
[Unit]
Description=$desc (timer)

[Timer]
OnCalendar=*-*-* $when $TZ_NAME
# If the VM was down at the scheduled time, run once on the next boot rather
# than skipping the slot entirely.
Persistent=true
# systemd's own jitter, on top of the runner's internal fuzz.
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
EOF
}

install_all() {
  command -v systemctl >/dev/null || { echo "systemd not present on this host" >&2; exit 1; }
  [ -x "$RUNNER" ] || chmod +x "$RUNNER"
  [ -x "$SWEEPER" ] || chmod +x "$SWEEPER"
  mkdir -p "$UNITS"

  # Without lingering, user timers die at logout — which is every SSH session.
  loginctl enable-linger "$USER" 2>/dev/null || true

  for entry in "${SEGMENTS[@]}"; do
    seg="${entry%%:*}"; when="${entry#*:}"
    write_unit "$PREFIX-$seg" "Kijiji vehicle scan ($seg)" "/bin/bash $RUNNER $seg" "$when"
  done
  for entry in "${SWEEPS[@]}"; do
    seg="${entry%%:*}"; when="${entry#*:}"
    write_unit "$SWEEP_PREFIX-$seg" "Kijiji delisting sweep ($seg)" "/bin/bash $SWEEPER" "$when"
  done

  systemctl --user daemon-reload
  for entry in "${SEGMENTS[@]}"; do systemctl --user enable --now "$PREFIX-${entry%%:*}.timer"; done
  for entry in "${SWEEPS[@]}"; do systemctl --user enable --now "$SWEEP_PREFIX-${entry%%:*}.timer"; done
  echo "Scan + sweep timers installed ($TZ_NAME nominals)."
  status
}

uninstall_all() {
  for entry in "${SEGMENTS[@]}"; do
    label="$PREFIX-${entry%%:*}"
    systemctl --user disable --now "$label.timer" 2>/dev/null || true
    rm -f "$UNITS/$label.timer" "$UNITS/$label.service"
    echo "removed $label"
  done
  for entry in "${SWEEPS[@]}"; do
    label="$SWEEP_PREFIX-${entry%%:*}"
    systemctl --user disable --now "$label.timer" 2>/dev/null || true
    rm -f "$UNITS/$label.timer" "$UNITS/$label.service"
    echo "removed $label"
  done
  systemctl --user daemon-reload
  echo "Scan + sweep timers removed."
}

status() {
  systemctl --user list-timers --all "$PREFIX-*" "$SWEEP_PREFIX-*" 2>/dev/null || true
}

case "${1:-}" in
  --uninstall) uninstall_all ;;
  --status)    status ;;
  "")          install_all ;;
  *)           echo "usage: install.sh [--uninstall|--status]" >&2; exit 1 ;;
esac
