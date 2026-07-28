#!/bin/bash
# Install (or remove) the local launchd schedule that replaced the GitHub
# Actions crons on 2026-07-24.
#
#   ./install.sh              install + load all jobs
#   ./install.sh --uninstall  unload + delete all jobs
#   ./install.sh --status     show what is loaded and when each job next runs
#
# Why launchd rather than OpenClaw's own scheduler: `openclaw cron` schedules
# *agent turns* (an LLM turn with a tool allow-list and a timeout), which is the
# wrong shape for a deterministic 1-3 hour scrape — it puts a model in the loop
# for a mechanical job and depends on the gateway being loaded, which it
# currently is not. launchd is the OS-native scheduler, needs nothing else
# running, and survives reboot. If you do want it under OpenClaw later, point an
# `openclaw cron add --tools exec` job at run-segment.sh; the runner is the same.
#
# launchd's StartCalendarInterval is in LOCAL time, which also fixes a real bug
# in the old setup: those crons were UTC, so every nominal Toronto time silently
# shifted an hour when DST ended.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER="$HERE/run-segment.sh"
SWEEPER="$HERE/run-sweep.sh"
AGENTS="$HOME/Library/LaunchAgents"
PREFIX="com.talha.kijiji-scan"
LABELS=()

# segment:hour:minute — the same Toronto nominals the Actions crons targeted,
# staggered 75 minutes apart so serialized runs don't pile up.
SEGMENTS=(
  "am1:6:0"
  "am2:7:15"
  "am3:8:30"
  "pm1:22:0"
  "pm2:23:15"
  "pm3:0:30"
)

# Delisting sweeps (scripts/liveness-sweep.mjs via run-sweep.sh), four a day.
# Every slot sits in the gap between the scan windows above (06:00-11:00 and
# 22:00-03:30): both jobs hit the same two hosts from the same residential IP,
# and overlapping them is what would get that IP throttled. run-sweep.sh also
# checks the scan locks and bails if a segment overran into its slot.
SWEEP_PREFIX="com.talha.kijiji-sweep"
SWEEPS=(
  "s1:12:0"
  "s2:15:0"
  "s3:18:0"
  "s4:20:30"
)

uninstall() {
  for entry in "${SEGMENTS[@]}"; do
    seg="${entry%%:*}"
    label="$PREFIX.$seg"
    plist="$AGENTS/$label.plist"
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    rm -f "$plist"
    echo "removed $label"
  done
  for entry in "${SWEEPS[@]}"; do
    seg="${entry%%:*}"
    label="$SWEEP_PREFIX.$seg"
    plist="$AGENTS/$label.plist"
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    rm -f "$plist"
    echo "removed $label"
  done
  echo "Local scan + sweep schedule removed."
}

status() {
  echo "Loaded jobs:"
  launchctl list 2>/dev/null | grep -E "$PREFIX|$SWEEP_PREFIX" || echo "  (none)"
  echo
  echo "Installed plists:"
  ls -1 "$AGENTS" 2>/dev/null | grep -E "$PREFIX|$SWEEP_PREFIX" || echo "  (none)"
  echo
  echo "Recent scan logs:"
  ls -1t "$HERE/../../out/scan-logs" 2>/dev/null | head -6 || echo "  (none yet)"
  echo
  echo "Recent sweep logs:"
  ls -1t "$HERE/../../out/sweep-logs" 2>/dev/null | head -6 || echo "  (none yet)"
}

case "${1:-}" in
  --uninstall) uninstall; exit 0 ;;
  --status)    status;    exit 0 ;;
  "")          ;;
  *)           echo "usage: install.sh [--uninstall|--status]" >&2; exit 1 ;;
esac

[ -x "$RUNNER" ] || chmod +x "$RUNNER"
[ -x "$SWEEPER" ] || chmod +x "$SWEEPER"
mkdir -p "$AGENTS"

for entry in "${SEGMENTS[@]}"; do
  IFS=':' read -r seg hour minute <<<"$entry"
  label="$PREFIX.$seg"
  plist="$AGENTS/$label.plist"
  LABELS+=("$label")

  cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$RUNNER</string>
    <string>$seg</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>$hour</integer>
    <key>Minute</key><integer>$minute</integer>
  </dict>
  <!-- If the Mac was asleep or off at the scheduled time, launchd runs the job
       once as soon as it wakes, rather than skipping the day entirely. -->
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>/tmp/$label.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/$label.err.log</string>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
</dict>
</plist>
PLIST

  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "installed $label → $(printf '%02d:%02d' "$hour" "$minute") local, ±20 min fuzz"
done

for entry in "${SWEEPS[@]}"; do
  IFS=':' read -r seg hour minute <<<"$entry"
  label="$SWEEP_PREFIX.$seg"
  plist="$AGENTS/$label.plist"

  cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$SWEEPER</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>$hour</integer>
    <key>Minute</key><integer>$minute</integer>
  </dict>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>/tmp/$label.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/$label.err.log</string>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
</dict>
</plist>
PLIST

  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "installed $label → $(printf '%02d:%02d' "$hour" "$minute") local (delisting sweep)"
done

echo
echo "Installed ${#LABELS[@]} scan jobs and ${#SWEEPS[@]} sweep jobs. Verify with:  ./install.sh --status"
echo "Run one now (no waiting, no fuzz):  $RUNNER am1 --smoke --no-fuzz"
