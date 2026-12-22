# What the engine records (docs/formats.md): the status folder the admin page and the monitor read, the history, and
# each run's log.
# shellcheck shell=bash disable=SC2034,SC2154

# The deploy, rollback or restart under way (begin_action), for the exit trap's history line: the action, its commits,
# when it started, the step it is on, which is where it stopped if it fails, what became of a failure, and its log.
ACTION= FROM= TO= START_EPOCH= START_TIME= STEP= NOTE= LOG=
# Who started this run: timer, hand or admin (set_trigger).
TRIGGER=hand
LOG_OUT= LOG_ERR=

# Starts an action of the project in NAME, or of cbvps: from here the exit trap writes its history line, the running
# marker says it is under way, and what is printed also goes to its log.
#   $1 deploy, redeploy, rollback, restart, park, settings or restore; $2 the commit it starts from; $3 the commit it goes to
begin_action() {
  ACTION=$1 FROM=$2 TO=$3 STEP=check NOTE=
  START_EPOCH=$(date +%s)
  START_TIME=$(date -u -d "@$START_EPOCH" +%Y-%m-%dT%H:%M:%SZ)
  put_status running "$ACTION"$'\t'"$TRIGGER"$'\t'"$START_TIME" || warn "Writing the running marker failed; carrying on."
  start_log || warn "Starting the log failed; carrying on without one."
}

# Called by the exit traps, with set -e off: the history line when an action ran, then the status folder, then the
# running marker goes, so the admin page never sees the action finished before its line is there.
#   $1 the exit status
end_action() {
  if [[ -n $ACTION ]]; then
    append_history "$1" || warn "Writing the history failed."
  fi
  write_status || warn "Writing the status folder failed."
  if [[ -n $ACTION ]]; then
    remove_path "$STATUS_ROOT/$NAME/running"
    stop_log
  fi
}

# Copies everything printed from here on to a log of its own. The copying processes ignore the signals that stop the
# engine: they have to outlive what it still prints while it puts things back.
start_log() {
  local dir=$LOG_ROOT/$NAME stamp
  mkdir -p "$dir" || return 1
  own "root:$ADMIN_ACCOUNT" "$LOG_ROOT" "$dir" 2>/dev/null || true
  chmod 750 "$LOG_ROOT" "$dir"
  stamp=$(date -u -d "@$START_EPOCH" +%Y%m%dT%H%M%SZ)
  LOG=$stamp-$$.log
  (umask 027 && : >"$dir/$LOG") || return 1
  own "root:$ADMIN_ACCOUNT" "$dir/$LOG" 2>/dev/null || true
  exec 3>&1 4>&2
  exec > >(trap '' TERM INT HUP; exec tee -a "$dir/$LOG" 9>&-)
  LOG_OUT=$!
  exec 2> >(trap '' TERM INT HUP; exec tee -a "$dir/$LOG" >&4 9>&-)
  LOG_ERR=$!
  # The last 20 (H6).
  local old
  for old in $(find "$dir" -maxdepth 1 -name '*.log' -printf '%f\n' | LC_ALL=C sort | head -n -20); do
    remove_path "$dir/$old"
  done
}

# Waits for the log to be written, but not for long: something a hook left running still holds its end open.
stop_log() {
  if [[ -z $LOG_OUT ]]; then return 0; fi
  exec 1>&3 2>&4 3>&- 4>&-
  local tries
  for ((tries = 0; tries < 20; tries++)); do
    if ! kill -0 "$LOG_OUT" 2>/dev/null && ! kill -0 "$LOG_ERR" 2>/dev/null; then break; fi
    sleep 0.05
  done
  LOG_OUT= LOG_ERR=
}

# One line in the history, oldest first, the last 20 kept.
#   $1 the exit status
append_history() {
  local result=ok step= kept seconds=$(($(date +%s) - START_EPOCH))
  if [[ $1 -ne 0 ]]; then result=failed step=$STEP; fi
  kept=$(tail -n 19 "$STATUS_ROOT/$NAME/history" 2>/dev/null || true)
  put_status history "${kept:+$kept$'\n'}$(printf '%s\t' "$START_TIME" "$TRIGGER" "$ACTION" "$FROM" "$TO" "$result" "$step" "$seconds" "$NOTE")$LOG"
}

# Writes one file of NAME's status folder, through a new file and a rename, so nobody reads half of one.
#   $1 the file; $2 its lines, without the last newline
put_status() {
  local dir=$STATUS_ROOT/$NAME
  if ! mkdir -p "$dir" || ! chmod 755 "$STATUS_ROOT" "$dir"; then return 1; fi
  printf '%s' "$2${2:+$'\n'}" >"$dir/.$1.new" && chmod 644 "$dir/.$1.new" && mv -f "$dir/.$1.new" "$dir/$1"
}

write_status() {
  if [[ $NAME == "$SERVER_NAME" ]]; then write_server_status; else write_project_status; fi
}

# One line of text for a snapshot: no tabs, newlines or other control characters.
one_line() { tr '\t\r\n' '   ' | tr -d '[:cntrl:]' | sed 's/ *$//'; }

# `<hash><TAB><date><TAB><subject>` for the last 20 commits of a branch, from a git command given as the arguments.
branch_commits() {
  "$@" 2>/dev/null | tr '\t\r' '  ' | sed -E 's/^([0-9a-f]{40}) ([^ ]+) /\1\t\2\t/' || true
}

write_project_status() {
  local commit= date= subject= waiting=0 commits= release conf= needs=${NEEDS:-} static= health= title= site= private= branch= port=
  local project_conf
  project_conf=$(cat "$PROJECT_CONF" 2>/dev/null || true)
  branch=$(conf_value "$project_conf" BRANCH)
  port=$(conf_value "$project_conf" PORT)
  site=$(conf_value "$project_conf" HOSTS)
  site=${site%% *}
  if [[ -n $(conf_value "$project_conf" PRIVATE_USER) ]]; then private=1; fi
  release=$(current_release)
  if [[ -n $release ]]; then
    commit=${release%-*}
    conf=$(running_file "$NAME" app.conf)
    title=$(conf_value "$conf" TITLE)
    if [[ -z $(conf_value "$conf" START) ]]; then
      static=1 port=
    else
      health=$(conf_value "$conf" HEALTH_PATH)
      health=${health:-/healthz}
    fi
  elif legacy_here; then
    commit=$(legacy_commit)
    health=$(legacy_value HEALTH_PATH)
    if [[ -z $health ]]; then static=1 port=; fi
  fi
  if [[ -d $REPO_DIR ]]; then
    if [[ -n $commit ]]; then
      read -r date subject < <(git_p log -1 --format='%cI %s' "$commit" -- 2>/dev/null | one_line) || true
      waiting=$(git_p rev-list --count "$commit..refs/remotes/origin/$branch" -- 2>/dev/null || echo 0)
    else
      waiting=$(git_p rev-list --count "refs/remotes/origin/$branch" -- 2>/dev/null || echo 0)
    fi
    commits=$(branch_commits git_p log -20 --format='%H %cI %s' "refs/remotes/origin/$branch" --)
  fi
  put_status snapshot "$(printf '%s\n' "NAME=$NAME" "TITLE=$(one_line <<<"${title:-$NAME}")" "COMMIT=$commit" \
    "COMMIT_DATE=$date" "SUBJECT=$subject" "RELEASE=$release" "BRANCH=$branch" "WAITING=$waiting" "PORT=$port" \
    "HEALTH_PATH=$health" "STATIC=$static" "SITE=${site:-$NAME.${DOMAIN:-}}" "PRIVATE=$private" \
    "REPO_URL=$(web_address "$(conf_value "$project_conf" REPO)")" "AUTO_UPDATE=$(auto_update "$NAME")" \
    "HOLD=$(marker "$STATE/hold")" "FAILED=$(marker "$STATE/failed")" "PARKED=$(marker "$STATE/parked")" \
    "NEEDS=$(one_line <<<"$needs")" "DISK_KB=$(disk_used)" "UPDATED=$(date -u +%Y-%m-%dT%H:%M:%SZ)")" &&
    put_status commits "$commits" &&
    put_status units "$(project_units)" &&
    put_status settings "$(settings_named "$(running_file "$NAME" env.example)" "$conf")"
}

# The project's units, its service first.
project_units() {
  local list
  list=$(sed -n 's|^etc/systemd/system/\([^/]*\)$|\1|p' "$STATE/installed" 2>/dev/null || true)
  grep -x -- "$NAME.service" <<<"$list" || true
  grep -vx -- "$NAME.service" <<<"$list" || true
}

# Each setting the project names, and whether the server's env file has it: `default` when it doesn't and needn't. A
# value only when it is one of the choices the project's own repo lists (H41).
#   $1 .env.example's text, $2 app.conf's
settings_named() {
  local key state value choices
  {
    sed -n 's/^#\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' <<<"$1"
    sed -n 's/^CHOICES_\([A-Z][A-Z0-9_]*\)=.*/\1/p' <<<"$2"
  } | sort -u | while read -r key; do
    # The server gives these itself.
    if [[ $key == PORT || $key == HOST || $key == DATA_DIR ]]; then continue; fi
    value=$(env_value "$ENV_FILE" "$key")
    if [[ -n $value ]]; then
      state='set'
    elif grep -qE "^[[:space:]]*$key=" "$ENV_FILE" 2>/dev/null; then
      state=empty
    elif grep -q "^$key=" <<<"$1"; then
      state=missing
    else
      state=default
    fi
    choices=$(setting_choices "$2" "$key")
    if [[ -z $choices ]]; then
      printf '%s\t%s\n' "$key" "$state"
    else
      if [[ " $choices " != *" $value "* ]]; then value=; fi
      printf '%s\t%s\t%s\t%s\n' "$key" "$state" "$value" "$choices"
    fi
  done
}

# The address of a GitHub repo's page, for links to changes; nothing for any other host.
web_address() {
  local pattern='^(git@github\.com:|ssh://git@github\.com/|https://github\.com/)([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$'
  if [[ $1 =~ $pattern ]]; then echo "https://github.com/${BASH_REMATCH[2]%.git}"; fi
}

# What the project takes on the disk, in KB: measured again once an hour, and after each deploy.
disk_used() {
  local file=$STATE/disk
  if [[ -z $(find "$file" -mmin -60 2>/dev/null) || -n $ACTION ]]; then
    mkdir -p "$STATE"
    # Nothing to do with the deploy's own success, and files may come and go while it counts.
    du -sk --total "$DIR" "$DATA" "$CACHE" 2>/dev/null | tail -n 1 | cut -f1 >"$file.new" || true
    mv -f "$file.new" "$file"
  fi
  marker "$file"
}

write_server_status() {
  local commit= date= subject= waiting=0 version= latest= branch= repo setup= site=
  local -a git=(git -C "$SERVER_DIR")
  if [[ -d $SERVER_DIR/.git ]]; then
    read -r commit date subject < <("${git[@]}" log -1 --format='%H %cI %s' HEAD -- 2>/dev/null | one_line) || true
    version=$(installed_version)
    repo=$(web_address "$("${git[@]}" config remote.origin.url 2>/dev/null || true)")
  fi
  local commits=
  if [[ ${CHANNEL:-} == edge ]]; then
    branch=$EDGE_BRANCH
    waiting=$("${git[@]}" rev-list --count "HEAD..origin/$EDGE_BRANCH" -- 2>/dev/null || echo 0)
    commits=$(branch_commits "${git[@]}" log -20 --format='%H %cI %s' "origin/$EDGE_BRANCH" --)
  else
    latest=$(offered_version)
  fi
  if ! setup_done; then setup=1; fi
  if serves_domain; then site=$DOMAIN; fi
  put_status snapshot "$(printf '%s\n' "NAME=$NAME" "COMMIT=$commit" "COMMIT_DATE=$date" "SUBJECT=$subject" \
    "BRANCH=$branch" "WAITING=$waiting" "AUTO_UPDATE=$(auto_update "$NAME")" "HOLD=$(marker "$SERVER_STATE/hold")" \
    "FAILED=$(marker "$SERVER_STATE/failed")" "REPO_URL=${repo:-}" "SITE=$site" "VERSION=$version" "LATEST=$latest" \
    "CHANNEL=${CHANNEL:-}" "ENVIRONMENT=${ENVIRONMENT:-}" "DOMAIN=${DOMAIN:-}" "ADMIN_ACCESS=${ADMIN_ACCESS:-}" \
    "BACKUPS=${BACKUP_TARGET:+1}" "ALERTS=${ALERT_URL:+1}" "SETUP_NEEDED=$setup" \
    "DEFAULT_SITE=$(default_site)" "DOMAIN_SITE=$(domain_site)" \
    "UPDATED=$(date -u +%Y-%m-%dT%H:%M:%SZ)")" &&
    put_status commits "$commits" &&
    put_status units "$(server_units)"
}

server_units() {
  sed -nE 's|^[^#[:space:]]+ etc/systemd/system/([^ ]+) [0-9]+\r?$|\1|p' "$SERVER_DIR/engine/files" 2>/dev/null || true
}

# ---- `deploy` alone ------------------------------------------------------------------------------------------------

list_status() {
  local name needs
  NAME=$SERVER_NAME
  if [[ -d $SERVER_DIR/.git ]]; then
    printf '%-14s %s\n' "$NAME" "$(git -C "$SERVER_DIR" log -1 --format='%h %s')"
    if [[ -f $SERVER_STATE/version ]]; then note "version $(marker "$SERVER_STATE/version")"; fi
    if [[ -n $(offered_version) ]]; then note "version $(offered_version) is available: cbvps upgrade"; fi
    if [[ $(auto_update "$NAME") == off ]]; then note 'auto update is off'; fi
    if [[ -f $SERVER_STATE/failed ]]; then note "failed: $(cut -c1-7 "$SERVER_STATE/failed")"; fi
    if [[ -n $(domain_site) ]]; then
      note "$DOMAIN shows $(domain_site)"
    elif [[ -n $(default_site) ]]; then
      note "$DOMAIN shows a plain page until $(default_site), the default site, is up"
    fi
    if ! setup_done; then note 'this version needs setup run again: sudo cbvps-setup'; fi
    last_entry
  fi
  for name in $(site_names); do
    set_project "$name"
    local release commit
    release=$(current_release)
    commit=${release%-*}
    if [[ -z $release ]] && legacy_here; then commit=$(legacy_commit); fi
    if [[ -n $commit && -d $REPO_DIR ]]; then
      printf '%-14s %s\n' "$name" "$(git_p log -1 --format='%h %s' "$commit" -- 2>/dev/null || echo "${commit:0:7}")"
    else
      local shown=${commit:0:7}
      printf '%-14s %s\n' "$name" "${shown:-not deployed yet}"
    fi
    if [[ -f $STATE/parked ]]; then note "parked: \`deploy $name\` brings it back"; fi
    if [[ $(auto_update "$name") == off ]]; then note 'auto update is off'; fi
    if [[ -f $STATE/hold ]]; then note "on hold at $(cut -c1-7 "$STATE/hold"): \`deploy $name\` releases it"; fi
    if [[ -f $STATE/failed ]]; then note "failed: $(cut -c1-7 "$STATE/failed")"; fi
    needs=$(sed -n 's/^NEEDS=//p' "$STATUS_ROOT/$name/snapshot" 2>/dev/null || true)
    if [[ -n $needs ]]; then note "can't deploy: $needs"; fi
    last_entry
  done
}

note() { printf '%-14s %s\n' '' "$*"; }

# The last line of NAME's history: `last: deploy failed at test, 1a2b3c4 -> 5d6e7f8, by timer at <time> (12s)`.
last_entry() {
  local file=$STATUS_ROOT/$NAME/history line time trigger action from to result step seconds after log
  if [[ ! -s $file ]]; then return 0; fi
  # Tabs become a character read doesn't treat as white space, so an empty field stays a field.
  line=$(tail -n 1 "$file" | tr '\t' '\037')
  IFS=$'\037' read -r time trigger action from to result step seconds after log <<<"$line"
  note "last: $action $result${step:+ at $step}${after:+ ($after)}, ${from:0:7}${from:+ -> }${to:0:7}, by $trigger at $time (${seconds}s)"
  if [[ $result == failed && -n $log ]]; then note "log: /var/log/cbvps/$NAME/$log"; fi
}
