# Backups off the server with restic, and bringing a project back (host.md H36).
# shellcheck shell=bash disable=SC2034,SC2154

BACKUP_LOCK=$ROOT/run/cbvps-backup.lock
BACKUP_START=

# restic with the target from host.conf, and its password and credentials from backup.env, read as an env file is.
backup_restic() {
  (with_env "$BACKUP_ENV" env RESTIC_REPOSITORY="$BACKUP_TARGET" RESTIC_CACHE_DIR="$ROOT/var/cache/cbvps-restic" restic --quiet "$@" 8>&- 9>&-)
}

backups_ready() {
  if [[ -z $BACKUP_TARGET ]]; then refuse "Backups aren't set up: ${HOST_CONF#"$ROOT"} has no BACKUP_TARGET (docs/install.md §4)."; fi
  if [[ -z $(env_value "$BACKUP_ENV" RESTIC_PASSWORD) ]]; then
    refuse "${BACKUP_ENV#"$ROOT"} has no RESTIC_PASSWORD. Run: sudo cbvps-setup"
  fi
}

# --backup (cbvps-backup.timer every night, `cbvps backup`, the admin page): each project's backup hook, then its data
# and settings to BACKUP_TARGET. One project's failure doesn't stop the next. The deploy lock is held only for the hook.
backup_all() {
  NAME=$SERVER_NAME
  backups_ready
  mkdir -p "$(dirname "$BACKUP_LOCK")"
  exec 8>"$BACKUP_LOCK"
  if ! flock -n 8; then refuse 'A backup is running already.'; fi
  BACKUP_START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  trap backup_on_exit EXIT
  if ! backup_restic cat config >/dev/null 2>&1; then
    say "Making a backup repository at $BACKUP_TARGET, unless it can't be reached."
    backup_restic init
  fi
  local name
  local -a failed=()
  for name in $(site_names); do
    if ! bash "$SELF" --backup-hook "$name" 8>&-; then
      failed+=("$name's backup hook")
    fi
    local -a paths=()
    local path
    for path in "$ROOT/var/lib/$name" "$ROOT/etc/$name" "$PROJECTS_DIR/$name.conf"; do
      if [[ -e $path ]]; then paths+=("$path"); fi
    done
    if [[ ${#paths[@]} -eq 0 ]]; then continue; fi
    say "Copying $name"
    if ! backup_restic backup --tag "project-$name" "${paths[@]}"; then failed+=("$name"); fi
  done
  # The server's own settings, without the password that opens the backups.
  say 'Copying the server'\''s settings'
  if ! backup_restic backup --tag server --exclude "$BACKUP_ENV" "$CONFIG_DIR"; then failed+=("the server's settings"); fi
  # Credentials that may only add are a good idea, and make this fail; the target's own rules then thin it out.
  if ! backup_restic forget --group-by tags --keep-daily 7 --keep-weekly 5 --keep-monthly 12 --prune; then
    warn "Old backups weren't deleted (the credentials may only add)."
  fi
  if [[ ${#failed[@]} -gt 0 ]]; then
    local list
    printf -v list '%s, ' "${failed[@]}"
    BACKUP_DETAIL="failed for: ${list%, }"
    refuse "The backup $BACKUP_DETAIL"
  fi
  BACKUP_DETAIL="$(site_names | wc -l | tr -d ' ') projects"
  say 'Backed up.'
}

BACKUP_DETAIL=
backup_on_exit() {
  local status=$?
  trap - EXIT
  set +e
  local result=ok
  if [[ $status -ne 0 ]]; then result=failed; fi
  NAME=$SERVER_NAME
  put_status backup "$BACKUP_START"$'\t'"$result"$'\t'"$(one_line <<<"${BACKUP_DETAIL:-the target could not be reached, or refused}")"
  exit "$status"
}

# --backup-hook: the backup hook of the release that is running, under the deploy lock.
backup_hook() {
  take_lock
  set_project "$1"
  leave_on_signals
  trap 'status=$?; trap - EXIT; stop_hook; exit $status' EXIT
  local release
  release=$(current_release)
  if [[ -z $release ]]; then return 0; fi
  read_project_conf
  read_app_conf "$(running_file "$NAME" app.conf)"
  run_hook backup "$DIR/current" "${release%-*}" "${release%-*}"
}

# `cbvps restore` alone lists what there is. `cbvps restore <name> [snapshot]` brings back a project's data, from the
# newest backup unless one is named; what it replaces is kept in /root. A project that isn't on this server is added
# first, with the settings and the deploy key in the backup: that is how a lost server is rebuilt (docs/install.md §4).
restore() {
  backups_ready
  if [[ $# -eq 0 ]]; then
    backup_restic snapshots --compact
    return
  fi
  local name=$1 snapshot=${2:-latest} from data aside
  if [[ $# -gt 2 || ! $name =~ $NAME_PATTERN || $name == "$SERVER_NAME" ]]; then usage; fi
  if [[ ! $snapshot =~ ^(latest|[0-9a-f]{8,64})$ ]]; then refuse "\"$snapshot\" isn't a snapshot. List them with: cbvps restore"; fi
  set_project "$name"
  from=$RESTORE_ROOT/$name
  mkdir -p "$RESTORE_ROOT"
  chmod 700 "$RESTORE_ROOT"
  remove_path "$from"
  say "Fetching the backup ($snapshot)"
  backup_restic restore "$snapshot" --tag "project-$name" --target "$from"
  data=$from$DATA
  if [[ ! -d $data ]]; then refuse "The backup holds no data for $name."; fi
  if ! is_site "$name"; then add_from_backup "$from"; fi

  take_lock
  aside=$ROOT/root/$name-before-restore-$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p "$aside"
  chmod 700 "$aside"
  say "Putting its data back; what was there goes to ${aside#"$ROOT"}"
  if [[ -f $ROOT/etc/systemd/system/$name.service ]]; then systemctl stop "$name.service"; fi
  if [[ -e $DATA ]]; then mv "$DATA" "$aside/data"; fi
  mv "$data" "$DATA"
  if [[ -z $ROOT ]]; then chown -hR "$name:$name" "$DATA"; fi
  # Settings that changed since are the ones wanted, more often than not; the backup's are there to compare.
  if ! cmp -s "$from$ENV_FILE" "$ENV_FILE"; then cp "$from$ENV_FILE" "$aside/env-from-the-backup" 2>/dev/null || true; fi
  remove_path "$from"
  flock -u 9
  # The data may be older than the code: a deploy runs the migrate hook, starts the app and checks its health.
  local how=
  if [[ -n $(current_release) ]]; then how=--current; fi
  if ! bash "$SELF" "$name" ${how:+"$how"}; then
    # It was stopped above, and a deploy that failed before its restart step didn't start it.
    if [[ -f $ROOT/etc/systemd/system/$name.service ]]; then systemctl start "$name.service" || true; fi
    refuse "The data is back, but deploying $name with it failed (above). Fix that, then: deploy $name"
  fi
  say "Restored."
}

# Puts the backup's settings and deploy key in place and has add-site carry on from there, up to the first deploy: an
# app may need its data to start, so that comes back first.
#   $1 the folder the backup was fetched to
add_from_backup() {
  local conf=$1$PROJECT_CONF settings=$1$ROOT/etc/$NAME text
  if [[ ! -f $conf || ! -d $settings ]]; then
    refuse "The backup doesn't say how $NAME was set up. Add it with add-site, then restore it."
  fi
  if [[ -e $ROOT/etc/$NAME || -e $PROJECT_CONF || -e $DIR ]]; then
    refuse "Something of $NAME is on this server already, though it isn't on the list of projects. Move it away first."
  fi
  say "$NAME isn't on this server: adding it, as the backup says it was."
  mkdir -p "$PROJECTS_DIR"
  cp -a "$settings" "$ROOT/etc/$NAME"
  text=$(cat "$conf")
  local port
  port=$(conf_value "$text" PORT)
  if grep -qx -- "$port" <<<"$(taken_ports)"; then port=$(next_port); fi
  install -m 600 "$conf" "$PROJECT_CONF"
  if [[ $port != "$(conf_value "$text" PORT)" ]]; then
    say "Its port is another project's now, so it gets $port."
    set_project_setting PORT "$port"
  fi
  echo "$(conf_value "$text" REPO) $(conf_value "$text" BRANCH)" >"$ROOT/etc/$NAME/add-site"
  bash "$ROOT/usr/local/bin/add-site" --no-deploy "$NAME" "$(conf_value "$text" REPO)" "$(conf_value "$text" BRANCH)"
}
