#!/usr/bin/env bash
# ONE-OFF, before the switch to the server repo's deploy (host.md H16): run on the live server before the cbvps and
# dndsheets pull requests merge, so dndsheets' own timer can't deploy either merge half-way. Stops and disables
# dndsheets-deploy.timer, then waits for a deploy it already started. Delete this file after the switch.
#   sudo bash stop-dndsheets-timer.sh
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run as root: sudo bash $0" >&2
  exit 1
fi
systemctl disable --now dndsheets-deploy.timer
echo "Stopped and disabled dndsheets-deploy.timer"
while systemctl is-active --quiet dndsheets-deploy.service; do
  echo "Waiting for the deploy it started to finish"
  sleep 5
done
systemctl list-timers --all --no-pager dndsheets-deploy.timer || true
echo "Done. Until the switch, don't run \`deploy\`: dndsheets' deploy.sh turns the timer back on."
