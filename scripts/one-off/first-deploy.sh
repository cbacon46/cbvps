#!/usr/bin/env bash
# ONE-OFF, the switch to the server repo's deploy: its first deploy on the live server, where the engine isn't installed
# yet. Fetches /srv/cbvps and runs the engine from origin/master. The real run installs the server files (host.md H12),
# retires dndsheets' own timer (the one-off step in engine/deploy.sh), and deploys dndsheets through the engine.
# Delete this file after the switch.
#   sudo bash first-deploy.sh --check   print how each server file would change, and change nothing
#   sudo bash first-deploy.sh           deploy
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run as root: sudo bash $0 [--check]" >&2
  exit 1
fi
git -C /srv/cbvps fetch --quiet origin
engine=$(mktemp)
trap 'rm -f "$engine"' EXIT
git -C /srv/cbvps show origin/master:engine/deploy.sh >"$engine"
if [[ ${1:-} == --check ]]; then
  bash "$engine" cbvps --check
else
  bash "$engine" cbvps
fi
