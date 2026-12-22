# Installing the waiting security updates now, rather than when Ubuntu next does it by itself (host.md H5).
# shellcheck shell=bash disable=SC2034,SC2154

UPDATES_UNIT=cbvps-updates.service
UPDATES_DETAIL=

# --updates (`cbvps updates`, the admin page): starts the unit that installs them. It is a unit of its own because an
# update may restart whatever uses what it replaced: Ubuntu's needrestart leaves alone the unit it runs in, and no
# other. So the request handler doesn't wait for it either, or restarting the handler would wait for the update, and
# the update for the restart.
start_updates() {
  NAME=$SERVER_NAME
  # Said here too, so the admin page has no moment between the request and the unit in which nothing seems to happen.
  put_updates running
  if ! systemctl start --no-block "$UPDATES_UNIT"; then
    put_updates failed "$UPDATES_UNIT didn't start"
    refuse "$UPDATES_UNIT didn't start. See: systemctl status $UPDATES_UNIT"
  fi
  if [[ $TRIGGER == admin ]]; then return 0; fi
  say "Installing the security updates. To follow it, in another terminal: journalctl -fu $UPDATES_UNIT"
  local result detail
  wait_for_updates
  IFS=$'\t' read -r _ result detail < <(marker "$STATUS_ROOT/$NAME/updates") || true
  if [[ $result != ok ]]; then refuse "Installing them failed${detail:+: $detail}. See: journalctl -u $UPDATES_UNIT"; fi
  say "Done${detail:+: $detail}."
  if [[ -f $ROOT/run/reboot-required ]]; then say 'The server needs a reboot for them to count: sudo reboot'; fi
}

# Waits until the unit has said how it went. It asks again and again rather than have systemctl wait: an update of
# systemd restarts systemd, which cuts off whoever is waiting for it while the unit runs on. A unit that isn't running
# for ten seconds, and said nothing, never will.
wait_for_updates() {
  local idle=0
  while [[ $(marker "$STATUS_ROOT/$NAME/updates" | cut -f2) == running ]]; do
    if ((idle >= 5)); then
      put_updates failed 'it ended without saying how it went'
      return 0
    fi
    sleep 2
    case $(systemctl show --property=ActiveState --value "$UPDATES_UNIT" 2>/dev/null || true) in
      activating | active | deactivating) idle=0 ;;
      *) idle=$((idle + 1)) ;;
    esac
  done
}

# --install-updates (cbvps-updates.service): Ubuntu's own unattended-upgrade, so what it may install, and that it never
# reboots, is what is set for its nightly run.
install_updates() {
  NAME=$SERVER_NAME
  local before after
  trap updates_on_exit EXIT
  put_updates running
  # One repository that doesn't answer is no reason to leave the rest.
  if ! apt_get update -qq; then warn 'Asking for the newest list failed; going on with the one that is here.'; fi
  before=$(updates_waiting)
  UPDATES_DETAIL='unattended-upgrade failed, or another package manager was running'
  unattended-upgrade --verbose
  UPDATES_DETAIL=
  after=$(updates_waiting)
  if [[ -z $before || -z $after ]]; then return 0; fi
  if ((after > 0)); then
    UPDATES_DETAIL="$((before > after ? before - after : 0)) installed, $after still waiting"
  elif ((before > 0)); then
    UPDATES_DETAIL="$before installed"
  else
    UPDATES_DETAIL='none was waiting'
  fi
}

updates_on_exit() {
  local status=$?
  trap - EXIT
  set +e
  if [[ $status -eq 0 ]]; then put_updates ok "$UPDATES_DETAIL"; else put_updates failed "${UPDATES_DETAIL:-it was stopped}"; fi
  exit "$status"
}

#   $1 running, ok or failed; $2 the detail
put_updates() { put_status updates "$(date -u +%Y-%m-%dT%H:%M:%SZ)"$'\t'"$1"$'\t'"${2:-}"; }

apt_get() { LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get "$@"; }

# How many are waiting, counted as the monitor does (monitor/Checks.js); nothing when apt doesn't say.
updates_waiting() {
  local list
  if ! list=$(apt_get -s -o Debug::NoLocking=1 dist-upgrade); then return 0; fi
  grep -cE '^Inst [^ ]+ .*\([^)]*-security\b' <<<"$list" || true
}
