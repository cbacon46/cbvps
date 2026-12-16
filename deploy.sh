#!/usr/bin/env bash
# Deploys the landing page on the VPS, or rolls it back to an earlier commit (plan.md §4).
#   sudo bash /tmp/deploy.sh             first time: clones the repo to /srv/cbvps, then deploys
#   sudo /srv/cbvps/deploy.sh            deploy the newest master
#   sudo /srv/cbvps/deploy.sh <commit>   deploy that commit (rollback)
# Steps: fetch, check out the commit, install the Caddy site file when it changed (checked with `caddy validate`, and
# put back if the check fails), reload Caddy, and check the page answers. Page changes need no reload: Caddy reads the
# files on each request.
set -euo pipefail

APP_DIR=/srv/cbvps
REPO=https://github.com/cbacon46/cbvps.git
BRANCH=master
SITE_SOURCE=scripts/vps/cbvps.caddy
SITE_FILE=/etc/caddy/sites/cbvps.caddy
CADDYFILE=/etc/caddy/Caddyfile
HOST=cbvps.tech

# Everything is inside main, which bash reads in full before running it, so the checkout below can't change what this
# run does when it brings a new copy of this file.
main() {
  if [[ $EUID -ne 0 ]]; then
    echo "Run as root: sudo $APP_DIR/deploy.sh [commit]" >&2
    exit 1
  fi
  local target=${1:-origin/$BRANCH}

  if [[ ! -d $APP_DIR/.git ]]; then
    echo "Cloning $REPO to $APP_DIR"
    git clone --quiet --branch "$BRANCH" "$REPO" "$APP_DIR"
  fi

  echo "Fetching"
  git -C "$APP_DIR" fetch --quiet origin "$BRANCH"
  local before after
  before=$(git -C "$APP_DIR" rev-parse --short HEAD)
  git -C "$APP_DIR" checkout --quiet --detach "$target"
  after=$(git -C "$APP_DIR" rev-parse --short HEAD)
  echo "Checked out $after (was $before)"

  install_site_file
  check_page
  echo "Done: $after is live. Roll back with: sudo $APP_DIR/deploy.sh $before"
}

# Copies the site file into /etc/caddy/sites/ when it changed, validates the whole config, and reloads Caddy. A file
# that fails validation is taken out again (or the old one put back), so Caddy keeps running on the config it has.
install_site_file() {
  local source=$APP_DIR/$SITE_SOURCE
  if [[ -f $SITE_FILE ]] && cmp -s "$source" "$SITE_FILE"; then
    echo "Caddy site file unchanged"
    return
  fi

  local backup=
  if [[ -f $SITE_FILE ]]; then
    backup=$(mktemp)
    cp "$SITE_FILE" "$backup"
  fi
  install -m 644 -o root -g root "$source" "$SITE_FILE"

  if ! caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then
    echo "The new Caddy config doesn't validate; putting the old one back. Details:" >&2
    caddy validate --config "$CADDYFILE" --adapter caddyfile >&2 || true
    if [[ -n $backup ]]; then
      install -m 644 -o root -g root "$backup" "$SITE_FILE"
    else
      rm -f "$SITE_FILE"
    fi
    exit 1
  fi
  if [[ -n $backup ]]; then rm -f "$backup"; fi

  systemctl reload caddy
  echo "Caddy site file installed and Caddy reloaded"
}

# Asks Caddy on this machine for the page, by name, so it works before DNS has spread. The first deploy may wait a
# little while Caddy gets the HTTPS certificate, so this tries for 30 seconds and only warns: the files are in place.
check_page() {
  local i
  for i in $(seq 1 15); do
    if curl -fsS -o /dev/null --max-time 5 --resolve "$HOST:443:127.0.0.1" "https://$HOST/"; then
      echo "https://$HOST/ answers"
      return
    fi
    sleep 2
  done
  echo "Warning: https://$HOST/ didn't answer within 30 seconds. Check the DNS record and journalctl -u caddy" >&2
}

main "$@"
