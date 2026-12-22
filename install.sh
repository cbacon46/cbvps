#!/usr/bin/env bash
# Installs cbvps on a fresh Ubuntu 24.04 server (docs/install.md). As root, with a filled-in host/host.conf.example:
#   curl -fsSL https://raw.githubusercontent.com/cbacon46/cbvps/master/install.sh | sudo bash -s -- --config host.conf
# Without --config it asks for what it needs. It only gets a copy of cbvps, at the version the config's CHANNEL says,
# and hands over to host/cbvps-setup, which checks the server before changing anything.
set -euo pipefail
# Whatever the caller's is: what this makes for others to read must be readable, and nothing writable by them.
umask 022

REPO_URL=${CBVPS_REPO:-https://github.com/cbacon46/cbvps.git}
DIR=/srv/cbvps
CONFIG= ASKED=

main() {
  if [[ $EUID -ne 0 ]]; then
    echo 'Run as root: put sudo before bash.' >&2
    exit 1
  fi
  local -a args=("$@")
  while [[ $# -gt 0 ]]; do
    case $1 in
      --config) CONFIG=${2:?--config needs a file}; shift 2 ;;
      *) shift ;;
    esac
  done
  if [[ -n $CONFIG && ! -f $CONFIG ]]; then
    echo "There is no $CONFIG." >&2
    exit 1
  fi
  if [[ -z $CONFIG && ! -f /etc/cbvps/host.conf ]]; then
    ask
    args+=(--config "$CONFIG")
  fi
  if ! command -v git >/dev/null; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git ca-certificates >/dev/null
  fi
  if [[ ! -d $DIR/.git ]]; then get_cbvps; fi
  # Not the script this shell is reading from its input.
  local status=0
  bash "$DIR/host/cbvps-setup" "${args[@]}" </dev/null || status=$?
  if [[ $status -ne 0 && -n $ASKED ]]; then echo "Your answers are in $CONFIG: fix it, and run $DIR/host/cbvps-setup --config $CONFIG" >&2; fi
  if [[ $status -eq 0 && -n $ASKED ]]; then rm -f -- "$CONFIG"; fi
  exit "$status"
}

# The three settings with no default, from the terminal: standard input is this script.
ask() {
  local user domain email environment
  if ! { : </dev/tty; } 2>/dev/null; then
    echo 'Give it a config: --config <file> (host/host.conf.example is one to start from).' >&2
    exit 1
  fi
  {
    read -r -p 'The account you will sign in with over SSH (made if it is missing): ' user
    read -r -p 'The domain your projects are subdomains of: ' domain
    read -r -p 'An email address for certificate notices: ' email
    read -r -p 'staging or production [staging]: ' environment
  } </dev/tty
  CONFIG=$(mktemp /tmp/cbvps-host.conf.XXXXXX)
  ASKED=1
  printf '%s\n' "ADMIN_USER=$user" "DOMAIN=$domain" "CERT_EMAIL=$email" "ENVIRONMENT=${environment:-staging}" >"$CONFIG"
}

get_cbvps() {
  local channel version
  channel=$(sed -n 's/^CHANNEL=//p' "${CONFIG:-/etc/cbvps/host.conf}" | tail -n 1 | tr -d '\r')
  channel=${channel:-stable}
  echo "Getting cbvps ($channel)"
  case $channel in
    edge) version=origin/master ;;
    stable)
      version=$(git ls-remote --tags --refs "$REPO_URL" 'v*' | sed 's|.*refs/tags/||' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1 || true)
      if [[ -z $version ]]; then
        echo 'cbvps has no release yet. Set CHANNEL=edge in the config to follow master.' >&2
        exit 1
      fi
      ;;
    v*) version=$channel ;;
    *)
      echo "CHANNEL can't be \"$channel\"." >&2
      exit 1
      ;;
  esac
  mkdir -p "$(dirname "$DIR")"
  # Under another name until it is whole, so a run that was cut off is started over.
  local new
  new=$(mktemp -d "$DIR.XXXXXX")
  git clone --quiet --no-checkout "$REPO_URL" "$new"
  git -C "$new" checkout --quiet --detach "$version"
  chmod 755 "$new"
  mv -T "$new" "$DIR"
}

main "$@"; exit $?
