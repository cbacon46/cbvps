# One project's deploy, restart, parking and removal (host.md §3). Each runs as its own process, under the deploy lock,
# with on_exit as its exit trap: however it ends, what has to be put back is put back and the status folder is written.
# shellcheck shell=bash disable=SC2034,SC2154

# auto (the timer), manual (`deploy <name>`), current (`--current`) or rollback (`deploy <name> <commit>`).
MODE=
# Why the project can't be deployed at all, for the status folder.
NEEDS=
# The release that is being built or switched to, the one it replaces (empty when there is none, or it is a v1 clone).
RELEASE= PREVIOUS=
# Whether PREVIOUS was running, whether the migrate hook has run, and whether anything was restarted yet.
WAS_RUNNING= MIGRATED= RESTARTED=
# The branch's commit this deploy is of: the exit trap records how it went.
RECORD=
# The hook that is running, for the exit trap to stop when the engine itself is stopped, and what its unit is called.
HOOK_PID=
HOOK_UNIT=cbvps-hook
# A temporary folder with the rendered files.
RENDERED=

# `deploy <name> [commit | --current | --restart | --park | --remove | --auto-update on|off | --set <NAME>=<value> ...]`
project_manual() {
  local name=$1 what=${2:-}
  if ! is_site "$name"; then
    echo "$name isn't a project on this server. Projects: $(site_names | tr '\n' ' ')" >&2
    exit 1
  fi
  if [[ $what == --auto-update ]]; then
    if [[ $# -ne 3 || ! $3 =~ ^(on|off)$ ]]; then usage; fi
    take_lock
    set_auto_update "$name" "$3"
    return
  fi
  if [[ $what == --set ]]; then
    if [[ $# -lt 3 ]]; then usage; fi
    take_lock
    settle "$name"
    change_settings "$name" "${@:3}"
    return
  fi
  if [[ $# -gt 2 ]]; then usage; fi
  # Asks before it waits for the lock, so a question nobody answers holds up no deploy.
  if [[ $what == --remove ]]; then confirm_remove "$name"; fi
  if [[ $what == -* && ! $what =~ ^--(current|restart|park|remove)$ ]]; then usage; fi
  take_lock
  settle "$name"
  case $what in
    '') deploy_project "$name" manual ;;
    --current) deploy_project "$name" current ;;
    --restart) restart_project "$name" ;;
    --park) park_project "$name" ;;
    --remove) remove_project "$name" ;;
    *) deploy_project "$name" rollback "$what" ;;
  esac
}

# H33: the switch for a project, or cbvps.
set_auto_update() {
  NAME=$1
  mkdir -p "$STATE_ROOT/$1"
  chmod 700 "$STATE_ROOT" "$STATE_ROOT/$1"
  echo "$2" >"$STATE_ROOT/$1/auto-update"
  if [[ $1 == "$SERVER_NAME" ]]; then NAME=$1; else set_project "$1"; fi
  write_status || warn "Writing the status folder failed."
  if [[ $2 == on ]]; then
    say "Auto update is on: a new commit deploys by itself within a minute."
  else
    say "Auto update is off: new commits are shown as waiting, and deploy only by hand."
  fi
}

# Stops with the reason when the project can't be deployed at all. The timer records it and says nothing, since it
# would say it every minute.
cannot() {
  NEEDS=$*
  if [[ $MODE == auto ]]; then exit 0; fi
  refuse "$NEEDS"
}

# Starts the project's service again. systemd refuses the sixth start within ten seconds, and a rollback straight after
# a release that crashed would be that one, so its count starts over.
restart_service() {
  systemctl reset-failed --quiet "$NAME.service" 2>/dev/null || true
  systemctl restart "$NAME.service"
}

#   $1 the name, $2 the mode, $3 the commit, for a rollback
deploy_project() {
  set_project "$1"
  MODE=$2
  local why branch_tip target from
  mkdir -p "$STATE"
  chmod 700 "$STATE_ROOT" "$STATE"
  trap on_exit EXIT

  # 1. check
  if [[ $MODE == auto && -f $STATE/parked ]]; then return 0; fi
  if legacy_here; then
    adopt_legacy
    # Until then the server can go back to v1 (docs/install.md §5), so nothing in the project's folder is touched, not
    # even its owner: v1 deploys as the project's account.
    if ! setup_done; then cannot "It runs as it did. It can move over once setup has run: sudo cbvps-setup"; fi
  fi
  if ! why=$(read_project_conf 2>&1); then cannot "${why#"$NAME: "}"; fi
  read_project_conf
  prepare_repo
  if [[ $MODE == auto ]] && { [[ -f $STATE/hold ]] || [[ $(auto_update "$NAME") == off ]]; }; then
    # Quietly: its status still counts the commits waiting.
    fetch_project 2>/dev/null || true
    branch_tip=$(git_p rev-parse --verify --quiet "refs/remotes/origin/$BRANCH^{commit}" || true)
    if [[ -n $branch_tip ]]; then needs_app_conf "$branch_tip"; fi
    return 0
  fi
  # Deploying the current commit again needs nothing from the repo's host, so it works when that can't be reached.
  if [[ $MODE != current ]] && ! fetch_project; then
    refuse "Fetching from $REPO failed, or took longer than $FETCH_TIMEOUT seconds. Nothing changed."
  fi
  PREVIOUS=$(current_release)
  from=${PREVIOUS%-*}
  if [[ -n $PREVIOUS ]] || legacy_here; then WAS_RUNNING=1; fi
  if [[ -z $PREVIOUS ]] && legacy_here; then from=$(legacy_commit); fi
  if [[ -f $STATE/parked ]]; then WAS_RUNNING=; fi
  case $MODE in
    current)
      if [[ -z $from ]]; then refuse "Nothing is deployed yet."; fi
      target=$from
      ;;
    rollback)
      if ! target=$(git_p rev-parse --verify --quiet "$3^{commit}"); then refuse "There is no commit $3."; fi
      ;;
    *)
      if ! target=$(git_p rev-parse --verify --quiet "refs/remotes/origin/$BRANCH^{commit}"); then
        cannot "The repo has no branch $BRANCH."
      fi
      if [[ $MODE == auto && ($target == "${PREVIOUS%-*}" || $target == "$(marker "$STATE/failed")") ]]; then
        return 0
      fi
      ;;
  esac
  needs_app_conf "$target"
  if [[ -n $NEEDS ]]; then cannot "$NEEDS"; fi
  case $MODE in
    current)
      begin_action redeploy "$from" "$target"
      # The hold stays. The failed marker is this run's to update only when it names this commit: one naming a newer
      # commit still keeps the timer from trying that one again.
      if [[ $(marker "$STATE/failed") == "$target" ]]; then RECORD=$target; fi
      ;;
    rollback) begin_action rollback "$from" "$target" ;;
    *)
      begin_action deploy "$from" "$target"
      RECORD=$target
      ;;
  esac
  say "Deploying ${target:0:7} $(git_p log -1 --format=%s "$target" --)"
  read_app_conf "$(git_p show "$target:deploy/app.conf")"
  check_port
  check_node "$target"
  if [[ $PRIVATE == yes && -z $PRIVATE_USER ]]; then
    refuse "deploy/app.conf says PRIVATE=yes, and the site has no password on this server. Set one: cbvps settings $NAME --password <user>"
  fi

  # 2–4. checkout, install, test: in a folder of its own, while the old release runs
  build_release "$target"
  # 5–6. On the live data; the old release is still running
  local top=$DIR/releases/$RELEASE
  STEP=backup
  run_hook backup "$top" "$from" "$target" || refuse "The backup hook failed."
  STEP=migrate
  if [[ -f $top/deploy/hooks/migrate ]]; then MIGRATED=1; fi
  run_hook migrate "$top" "$from" "$target" || refuse "The migrate hook failed. The data may be partly migrated; the last backup is from just before."

  # The port is this project's from now on, whoever had it before.
  update_ports

  # 7. files. From the pending file on, this run or the next one either finishes the switch or undoes it.
  STEP=files
  say "Installing the files"
  begin_switch "$from" "$target"
  install_rendered
  switch_to "$RELEASE"
  finish_install || exit 1
  printf '%s\n' "${INSTALLED[@]}" >"$STATE/installed"

  # 8–9. restart, health
  RESTARTED=1
  if [[ -z $STATIC ]]; then
    STEP=restart
    say "Restarting"
    restart_service
    STEP=health
    if ! healthy; then
      refuse "The health check failed: $HEALTH_PATH didn't answer 200 on port $PORT. See: journalctl -u $NAME -n 50"
    fi
  fi
  finish_switch
  say "Deployed ${target:0:7}."
}

# Sets NEEDS when a commit has no deploy/app.conf.
needs_app_conf() {
  if ! git_p cat-file -e "$1:deploy/app.conf" 2>/dev/null; then
    NEEDS="${1:0:7} has no deploy/app.conf, so it can't be deployed (docs/projects.md)."
  fi
}

# ---- The repo ------------------------------------------------------------------------------------------------------

# The project's own bare clone, which only its account touches. The address and key are set every time, so a change in
# the project's settings counts.
prepare_repo() {
  mkdir -p "$DIR/releases" "$CACHE"
  chmod 755 "$DIR" "$DIR/releases"
  own "root:root" "$DIR" "$DIR/releases"
  chmod 700 "$CACHE"
  own "$NAME:$NAME" "$CACHE"
  # HEAD is the last thing git init needs to have made: without it a run was cut off, and init finishes it.
  if [[ ! -f $REPO_DIR/HEAD ]]; then
    mkdir -p "$REPO_DIR"
    own "$NAME:$NAME" "$REPO_DIR"
    as_account env HOME="$DIR" git init --quiet --bare "$REPO_DIR"
  fi
  # This runs under the deploy lock, so a lock of git's that is still here was left by one that was killed.
  local left
  while IFS= read -r -d '' left; do remove_path "$left"; done \
    < <(find "$REPO_DIR" -name objects -prune -o -type f -name '*.lock' -print0)
  if [[ $(git_p config remote.origin.url || true) != "$REPO" ]]; then
    git_p config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
    git_p config remote.origin.url "$REPO"
  fi
  if [[ -f $ROOT/etc/$NAME/deploy_key ]] && ! git_p config core.sshCommand >/dev/null; then
    git_p config core.sshCommand "$(ssh_command "$NAME")"
  fi
}

# The ssh command git uses for a project: its own key and known_hosts, and no other key.
ssh_command() {
  echo "ssh -i /etc/$1/deploy_key -o UserKnownHostsFile=/etc/$1/known_hosts -o IdentitiesOnly=yes -o BatchMode=yes"
}

# Gives up after FETCH_TIMEOUT, and never asks for a password.
fetch_project() {
  as_account_for "$FETCH_TIMEOUT" env HOME="$DIR" GIT_TERMINAL_PROMPT=0 git --git-dir="$REPO_DIR" fetch --quiet --prune origin
}

# ---- Checks (H15) --------------------------------------------------------------------------------------------------

# A PORT in the env file would replace the server's, and the health check would ask the wrong one.
check_port() {
  local port
  port=$(env_value "$ENV_FILE" PORT)
  if [[ -z $STATIC && -n $port && $port != "$PORT" ]]; then
    refuse "${ENV_FILE#"$ROOT"} says PORT=$port, but the server gives $NAME port $PORT. Take the line out."
  fi
}

# The installed Node must satisfy engines.node in package.json, in the >=MAJOR form.
check_node() {
  local package wanted
  if ! package=$(git_p show "$1:package.json" 2>/dev/null); then return 0; fi
  if ! wanted=$(node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(String(p.engines?.node ?? ""))' <<<"$package"); then
    refuse "package.json at ${1:0:7} isn't valid JSON."
  fi
  if [[ -z $wanted ]]; then return 0; fi
  local form='^>= *([0-9]+)(\.0){0,2}$'
  if [[ ! $wanted =~ $form ]]; then
    refuse "package.json's engines.node is \"$wanted\"; cbvps understands only >=MAJOR, such as >=24 (host.md H15)."
  fi
  local need=${BASH_REMATCH[1]} have
  have=$(node -p 'process.versions.node.split(".")[0]')
  if ((have < need)); then refuse "package.json needs Node $wanted, but this server has $(node -v)."; fi
}

# ---- Releases (H29) ------------------------------------------------------------------------------------------------

# The folder `current` points to, or nothing.
current_release() {
  local to
  to=$(readlink "$DIR/current" 2>/dev/null || true)
  to=${to##*/}
  if [[ $to =~ $RELEASE_PATTERN ]]; then echo "$to"; fi
}

# The releases, oldest first. Every one but the one named in the building marker is finished: built, tested and root's.
releases() {
  find "$DIR/releases" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' 2>/dev/null | grep -E "$RELEASE_PATTERN" | sort -t- -k2,2n || true
}

# Sets RELEASE to a finished release of the commit: one that is still there, for a rollback, or a new one.
build_release() {
  local commit=$1 stamp
  drop_unfinished
  if [[ $MODE == rollback ]]; then
    RELEASE=$(releases | grep "^$commit-" | tail -n 1 || true)
    if [[ -n $RELEASE ]]; then
      say "Using the release built before, already installed and tested."
      return 0
    fi
  fi
  STEP=checkout
  stamp=$(date +%s)
  while [[ -e $DIR/releases/$commit-$stamp ]]; do stamp=$((stamp + 1)); done
  RELEASE=$commit-$stamp
  local top=$DIR/releases/$RELEASE
  echo "$RELEASE" >"$STATE/building"
  mkdir "$top"
  chmod 750 "$top"
  own "$NAME:$NAME" "$top"
  # Through an index of its own; not `git archive`, which leaves out what .gitattributes says to.
  local -a git=(as_account env HOME="$DIR" GIT_INDEX_FILE="$REPO_DIR/cbvps-index" git --git-dir="$REPO_DIR" --work-tree="$top")
  "${git[@]}" read-tree "$commit"
  "${git[@]}" checkout-index --all --force --quiet
  # What the engine reads of a release later, it reads from these (running_file).
  local kept=$STATE/release/$RELEASE
  mkdir -p "$kept"
  git_p show "$commit:deploy/app.conf" >"$kept/app.conf"
  git_p show "$commit:.env.example" >"$kept/env.example" 2>/dev/null || true
  STEP=install
  if [[ -f $top/deploy/hooks/install ]]; then say "Installing"; fi
  run_hook install "$top" "${PREVIOUS%-*}" "$commit" || refuse "The install hook failed."
  STEP='test'
  if [[ -f $top/deploy/hooks/test ]]; then say "Testing"; fi
  run_hook test "$top" "${PREVIOUS%-*}" "$commit" || refuse "The tests failed."
  # From here it is root's, so nothing the project runs can change what runs, and nothing its hooks started still runs
  # (in_project). Its account can read it, and Caddy too when the project is static.
  if [[ -z $ROOT ]]; then chown -hR "root:$NAME" "$top"; fi
  if [[ -n $STATIC ]]; then
    chmod -R a+rX,go-w,ug-s "$top"
    check_public "$top"
  else
    chmod -R g+rX,go-w,ug-s "$top"
    chmod o-rwx "$top"
  fi
  remove_path "$STATE/building"
}

# H24: Caddy follows links, and can read more than the project: a link in the folder it serves has to stay in there.
check_public() {
  local folder link
  folder=$(realpath "$1")/$PUBLIC
  if [[ ! -d $folder || $(realpath "$folder") != "$folder" ]]; then
    refuse "The project is static (no START in deploy/app.conf), and has no folder $PUBLIC to serve."
  fi
  while IFS= read -r -d '' link; do
    if [[ $(realpath -m -- "$link") != "$folder"/* ]]; then
      refuse "${link#"$folder/"} in $PUBLIC is a link that leads out of it."
    fi
  done < <(find "$folder" -type l -print0)
}

# Deletes a release that never finished: this run's, or one a killed run left.
drop_unfinished() {
  local left
  left=$(marker "$STATE/building")
  if [[ $left =~ $RELEASE_PATTERN ]]; then remove_release "$left"; fi
  if [[ -f $STATE/building ]]; then remove_path "$STATE/building"; fi
}

remove_release() {
  remove_path "$DIR/releases/$1"
  remove_path "$STATE/release/$1"
}

# Keeps the newest KEEP_RELEASES and the current one.
prune_releases() {
  local release current
  current=$(current_release)
  for release in $(releases | head -n -"$KEEP_RELEASES"); do
    if [[ $release != "$current" ]]; then remove_release "$release"; fi
  done
}

# Points `current` at a release in one step, or removes it when there is none.
switch_to() {
  if [[ -z $1 ]]; then
    if [[ -L $DIR/current ]]; then remove_path "$DIR/current"; fi
    return 0
  fi
  ln -sfn "releases/$1" "$DIR/current.new"
  mv -Tf "$DIR/current.new" "$DIR/current"
}

# ---- The switch, and undoing it ------------------------------------------------------------------------------------

# Notes down on the disk what the switch replaces, before anything changes, so it can be undone after a power cut too.
#   $1 the commit that was deployed, $2 the one being deployed
begin_switch() {
  # The whole release, before anything points to it.
  on_disk -f "$DIR/releases/$RELEASE"
  begin_install "$STATE/replaced"
  if [[ -f $STATE/installed ]]; then cp "$STATE/installed" "$SAVED/installed"; else : >"$SAVED/installed"; fi
  printf '%s\n' "PREVIOUS=$PREVIOUS" "RELEASE=$RELEASE" "FROM=$1" "TO=$2" "WAS_RUNNING=$WAS_RUNNING" \
    "MIGRATED=$MIGRATED" "ROLLBACK_AFTER_MIGRATE=$ROLLBACK_AFTER_MIGRATE" "MODE=$MODE" >"$STATE/pending.new"
  on_disk "$SAVED/installed" "$STATE/pending.new"
  mv -f "$STATE/pending.new" "$STATE/pending"
}

# Installs the generated files, and removes those an earlier deploy installed that aren't among them (H17).
install_rendered() {
  local rel
  local -a old=()
  RENDERED=$(temp_dir)
  render_project "$RENDERED"
  mapfile -t INSTALLED < <(cd "$RENDERED" && find etc -type f | LC_ALL=C sort)
  mapfile -t old <"$SAVED/installed"
  # For settle_pending, which can't render them again.
  printf '%s\n' "${INSTALLED[@]}" >"$SAVED/installing"
  # A project that has the bare domain among its own host names takes it over (H42): two sites can't share one.
  if [[ " $HOSTS " == *" $DOMAIN "* || " $HOSTS " == *" www.$DOMAIN "* ]]; then remove_one etc/caddy/sites/cbvps.caddy; fi
  for rel in "${INSTALLED[@]}"; do
    # A site with a password holds its hash, which is Caddy's to read and no other project's.
    if [[ $rel == etc/caddy/* && -n $PRIVATE_USER ]]; then
      install_one "$RENDERED/$rel" "$rel" 640 caddy
    else
      install_one "$RENDERED/$rel" "$rel" 644
    fi
  done
  for rel in "${old[@]}"; do
    if [[ -z $rel ]] || ! own_file "$rel" || printf '%s\n' "${INSTALLED[@]}" | grep -xF -- "$rel" >/dev/null; then continue; fi
    remove_one "$rel"
    if [[ $rel == *.timer || $rel == etc/cron.d/* ]]; then
      say "   /$rel is gone for good unless deploy/app.conf has a JOB_ line for it (docs/projects.md §1)."
    fi
  done
  remove_path "$RENDERED"
  RENDERED=
}

# Whether a file is one a project may have installed: what the engine writes, or a file v1 let a project ship.
own_file() {
  [[ $1 =~ ^etc/systemd/system/$NAME(\.job-[a-z0-9-]+|-[a-z0-9-]+)?\.(service|timer)$ ]] ||
    [[ $1 =~ ^etc/cron\.d/$NAME(-[a-z0-9-]+)?$ ]] ||
    [[ $1 =~ ^etc/caddy/sites/$NAME(-[a-z0-9-]+)?\.caddy$ ]]
}

# The new release is up.
finish_switch() {
  remove_path "$STATE/pending"
  keep_install
  if [[ -f $STATE/parked ]]; then remove_path "$STATE/parked"; fi
  retire_legacy
  prune_releases
  follow_default_site
}

# The switch failed. Before anything was restarted, everything goes back and the old release never noticed. After a
# failed restart or health check the old release comes back too (H32), unless the data was migrated under it.
go_back() {
  if [[ -n $RESTARTED && -n $WAS_RUNNING && -n $MIGRATED && $ROLLBACK_AFTER_MIGRATE != yes ]]; then
    NOTE=kept
    remove_path "$STATE/pending"
    keep_install
    warn "Not going back by itself: the migrate hook ran, and the old code may not understand the data now."
    if [[ -n $PREVIOUS ]]; then warn "To go back anyway: deploy $NAME ${PREVIOUS%-*}"; fi
    return 0
  fi
  switch_to "$PREVIOUS"
  if [[ -f $SAVED/installed ]]; then cp "$SAVED/installed" "$STATE/installed"; fi
  if [[ -n $RESTARTED && -z $WAS_RUNNING ]]; then
    systemctl stop "$NAME.service" 2>/dev/null
  fi
  restore_install
  remove_path "$STATE/pending"
  if [[ -z $RESTARTED ]]; then
    warn "Nothing was restarted; everything is as it was."
  elif [[ -z $WAS_RUNNING ]]; then
    warn "Stopped it and took its files off the server again: there is no earlier release to go back to."
  else
    NOTE=rolled-back
    if ! old_health; then
      warn "Back on the release before."
    elif restart_service && healthy; then
      warn "Back on the release before; its health check passed."
    else
      warn "Back on the release before, but it isn't healthy either. See: journalctl -u $NAME -n 50"
    fi
  fi
  if [[ -n $RELEASE && $RELEASE != "$PREVIOUS" && $MODE != rollback ]]; then remove_release "$RELEASE"; fi
}

# Sets HEALTH_PATH to the old release's. Returns 1 when it was static.
old_health() {
  local conf
  if [[ -n $PREVIOUS ]]; then
    conf=$(running_file "$NAME" app.conf)
    if [[ -z $(conf_value "$conf" START) ]]; then return 1; fi
    HEALTH_PATH=$(conf_value "$conf" HEALTH_PATH)
    HEALTH_PATH=${HEALTH_PATH:-/healthz}
  else
    HEALTH_PATH=$(legacy_value HEALTH_PATH)
    [[ -n $HEALTH_PATH ]]
  fi
}

# A run that was cut off between the switch and the health check left a pending file. Healthy is kept; anything else is
# undone. In a process of its own, so it has its own line in the history.
settle() {
  if [[ -f $STATE_ROOT/$1/pending ]]; then bash "$SELF" --settle "$1" || true; fi
}

settle_pending() {
  set_project "$1"
  local pending
  pending=$(cat "$STATE/pending")
  read_project_conf
  local key
  for key in PREVIOUS RELEASE WAS_RUNNING MIGRATED ROLLBACK_AFTER_MIGRATE MODE; do
    printf -v "$key" '%s' "$(conf_value "$pending" "$key")"
  done
  trap on_exit EXIT
  SAVED=$STATE/replaced
  begin_action deploy "$(conf_value "$pending" FROM)" "$(conf_value "$pending" TO)"
  if [[ $MODE == auto || $MODE == manual ]]; then RECORD=$TO; fi
  say "The last deploy, of ${TO:0:7}, was cut off while it was switching."
  STEP=files
  if [[ $(current_release) != "$RELEASE" ]]; then refuse "It hadn't switched yet."; fi
  # Every file was in place before the switch. What came after may not have happened: it all happens again.
  RESTARTED=1
  mapfile -t INSTALLED <"$SAVED/installing"
  mapfile -t CHANGED <"$SAVED/changed"
  finish_install || exit 1
  enable_units "${INSTALLED[@]}"
  cp "$SAVED/installing" "$STATE/installed"
  STEP=health
  read_app_conf "$(running_file "$NAME" app.conf)"
  if [[ -z $STATIC ]]; then
    restart_service
    if ! healthy; then refuse "The new release isn't healthy."; fi
  fi
  finish_switch
  say "It is up and healthy, so it stays."
}

# The exit trap of everything here.
on_exit() {
  local status=$?
  trap - EXIT
  keep_going
  stop_hook
  # Every step here runs, even when one fails.
  set +e
  if [[ -n $RENDERED ]]; then remove_path "$RENDERED"; fi
  if [[ $ACTION == settings ]]; then
    if [[ $status -ne 0 && -n $OLD_ENV ]]; then undo_settings; fi
  elif [[ $status -ne 0 && -f $STATE/pending && $ACTION != restart && $ACTION != park ]]; then
    go_back
  elif [[ $status -ne 0 && $ACTION =~ ^(deploy|redeploy|rollback)$ && -n $WAS_RUNNING ]]; then
    warn "Nothing changed: ${FROM:0:7} is still running."
  fi
  drop_unfinished
  if [[ $ACTION == rollback && ($status -eq 0 || $NOTE == kept) ]]; then
    echo "$TO" >"$STATE/hold"
    say "Automatic deploys of $NAME are on hold until \`deploy $NAME\` runs with no commit."
  elif [[ $ACTION == deploy && $status -eq 0 && -f $STATE/hold ]]; then
    remove_path "$STATE/hold"
  fi
  if [[ -n $RECORD ]]; then
    if [[ $status -eq 0 ]]; then
      if [[ -f $STATE/failed ]]; then remove_path "$STATE/failed"; fi
    else
      echo "$RECORD" >"$STATE/failed"
      warn "Automatic deploys skip ${RECORD:0:7} until the branch moves on; \`deploy $NAME\` tries it again."
    fi
  fi
  end_action "$status"
  exit "$status"
}

# ---- Hooks (H14) ---------------------------------------------------------------------------------------------------

# Runs a hook, when the release has it, as the project's account in the release's folder.
#   $1 the hook, $2 the release's folder, $3 DEPLOY_FROM, $4 DEPLOY_TO
run_hook() {
  if [[ ! -f $2/deploy/hooks/$1 ]]; then return 0; fi
  in_project "$2" "$3" "$4" bash "deploy/hooks/$1"
}

# Loads an env file as systemd's EnvironmentFile= does, KEY=value lines with quotes around the value dropped, without
# running anything in it, then runs the command. The project's account runs it (in_project), so it reads the file
# itself and the settings never appear in a command line.
#   $1 the env file, then the command
with_env() {
  local line key value
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    if [[ ! $line =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then continue; fi
    key=${BASH_REMATCH[1]}
    value=${BASH_REMATCH[2]}
    if [[ $value =~ ^\"(.*)\"$ || $value =~ ^\'(.*)\'$ ]]; then value=${BASH_REMATCH[1]}; fi
    export "$key=$value"
  done <"$1"
  shift
  exec "$@"
}

# Runs a command as the project's account with what the app gets (projects.md §2) and the deploy's values, for
# HOOK_TIMEOUT at most. In a unit of its own, so systemd ends everything it started when it ends: nothing is left to
# change the release once it is root's, or to hold up the engine. It can't see the clone: what it wrote there, git would
# act on. It runs in the background and is waited for, since bash acts on a signal while
# it waits but not while a command runs in front. The lock is closed to it (take_lock).
#   $1 the folder, $2 DEPLOY_FROM, $3 DEPLOY_TO, then the command
in_project() {
  local folder=$1 from=$2 to=$3 status=0 started=$SECONDS
  shift 3
  # One that a killed engine left would keep the name.
  systemctl stop "$HOOK_UNIT-$NAME.service" 2>/dev/null || true
  systemd-run --quiet --wait --pipe --collect --expand-environment=no --unit="$HOOK_UNIT-$NAME" \
    --description="A hook of $NAME's deploy" -p Type=exec -p User="$NAME" -p Group="$NAME" -p WorkingDirectory="$folder" \
    -p RuntimeMaxSec="$HOOK_TIMEOUT" -p TimeoutStopSec=10 -p NoNewPrivileges=yes -p PrivateTmp=yes -p PrivateDevices=yes \
    -p ProtectHome=yes -p ProtectProc=invisible -p InaccessiblePaths="$REPO_DIR" -- \
    env HOME="$CACHE" PORT="$PORT" HOST=127.0.0.1 DATA_DIR="$DATA" \
    DEPLOY_FROM="$from" DEPLOY_TO="$to" KEEP_BACKUPS="$KEEP_BACKUPS" \
    bash -c "$(declare -f with_env); with_env \"\$@\"" with-env "$ENV_FILE" "$@" </dev/null 9>&- &
  HOOK_PID=$!
  wait "$HOOK_PID" || status=$?
  # While things are put back (keep_going), a signal ends the wait but not the hook: wait for it again.
  while kill -0 "$HOOK_PID" 2>/dev/null; do
    status=0
    wait "$HOOK_PID" || status=$?
  done
  HOOK_PID=
  if [[ $status -ne 0 ]] && ((SECONDS - started >= HOOK_TIMEOUT)); then
    warn "The hook was stopped: it took longer than $HOOK_TIMEOUT seconds."
  fi
  return "$status"
}

# Stops the hook that was running when the engine was stopped.
stop_hook() {
  if [[ -z $HOOK_PID ]]; then return 0; fi
  systemctl stop "$HOOK_UNIT-$NAME.service" 2>/dev/null || true
  kill -TERM "$HOOK_PID" 2>/dev/null || true
  wait "$HOOK_PID" 2>/dev/null || true
  HOOK_PID=
}

# Asks http://127.0.0.1:$PORT$HEALTH_PATH for a 200, HEALTH_TRIES times, half a second apart.
healthy() {
  local url="http://127.0.0.1:$PORT$HEALTH_PATH" attempt code
  for ((attempt = 1; attempt <= HEALTH_TRIES; attempt++)); do
    # Quiet: the first tries usually come before the app is listening.
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url" || true)
    # Its own answer, not that of something else on the port while it can't start.
    if [[ $code == 200 ]] && systemctl is-active --quiet "$NAME.service"; then return 0; fi
    sleep 0.5
  done
  return 1
}

# ---- Restarting, parking, removing ---------------------------------------------------------------------------------

# `deploy <name> --restart`: restarts <name>.service only, not the jobs, and checks its health as a deploy does.
restart_project() {
  set_project "$1"
  MODE=restart
  mkdir -p "$STATE"
  trap on_exit EXIT
  if legacy_here; then adopt_legacy; fi
  read_project_conf
  PREVIOUS=$(current_release)
  local commit=${PREVIOUS%-*}
  if [[ -z $PREVIOUS ]]; then
    if ! legacy_here; then refuse "Nothing is deployed yet."; fi
    commit=$(legacy_commit)
  fi
  if [[ -f $STATE/parked ]]; then refuse "$NAME is parked. Bring it back with: deploy $NAME"; fi
  if ! old_health; then refuse "$NAME is static: it has no service to restart."; fi
  begin_action restart "$commit" "$commit"
  STEP=restart
  say "Restarting $NAME.service at ${commit:0:7}."
  restart_service
  STEP=health
  if ! healthy; then refuse "The health check failed after the restart. See: journalctl -u $NAME -n 50"; fi
  say "Restarted; the health check passed."
}

# The env file as it was before change_settings wrote to it, and a dot, which keeps its last newlines.
OLD_ENV=

# `deploy <name> --set NAME=value ...` (H41): changes settings in the project's env file, each to one of the choices the
# running release's app.conf lists, then restarts the service. When it isn't healthy with them, the old ones come back.
#   $1 the name, then NAME=value
change_settings() {
  set_project "$1"
  shift
  MODE=settings
  mkdir -p "$STATE"
  trap on_exit EXIT
  read_project_conf
  local conf commit change key value text
  PREVIOUS=$(current_release)
  commit=${PREVIOUS%-*}
  if [[ -z $PREVIOUS ]]; then refuse "Nothing is deployed yet."; fi
  if [[ -f $STATE/parked ]]; then refuse "$NAME is parked. Bring it back with: deploy $NAME"; fi
  conf=$(running_file "$NAME" app.conf)
  for change in "$@"; do
    key=${change%%=*} value=${change#*=}
    # What was asked for isn't repeated: it may be a secret, typed in the wrong place.
    if [[ ! $change =~ ^$SETTING_PATTERN=$CHOICE_PATTERN$ || " $(setting_choices "$conf" "$key") " != *" $value "* ]]; then
      refuse "That isn't a choice deploy/app.conf offers (docs/projects.md §1). Any other setting: sudoedit /etc/$NAME/env, then: deploy $NAME --restart"
    fi
  done
  begin_action settings "$commit" "$commit"
  STEP=files
  text=$(cat -- "$ENV_FILE" && echo .)
  OLD_ENV=$text
  text=${text%.}
  text=${text%$'\n'}
  for change in "$@"; do
    text=$(with_setting "$text" "$change")
    say "${change%%=*} is now ${change#*=}."
  done
  write_env_file "$text"$'\n'
  if old_health; then
    STEP=restart
    restart_service
    STEP=health
    if ! healthy; then refuse "The health check failed with the new settings. See: journalctl -u $NAME -n 50"; fi
    say "Restarted; the health check passed."
  fi
  OLD_ENV=
}

# Prints an env file's text with one setting changed where it is, or added at the end.
#   $1 the text, without its last newline, $2 NAME=value
with_setting() {
  local line key=${2%%=*} written=
  while IFS= read -r line; do
    if [[ $line =~ ^[[:space:]]*$key= ]]; then
      if [[ -z $written ]]; then printf '%s\n' "$2"; fi
      written=1
    else
      printf '%s\n' "$line"
    fi
  done < <(printf '%s' "$1${1:+$'\n'}")
  if [[ -z $written ]]; then printf '%s\n' "$2"; fi
}

# Replaces the env file at once, readable by the same accounts as before. One chain, since set -e is off in the exit trap:
# a file that was only half written must never replace the real one.
write_env_file() {
  (umask 077 && printf '%s' "$1" >"$ENV_FILE.new") &&
    own "root:$NAME" "$ENV_FILE.new" &&
    chmod --reference="$ENV_FILE" "$ENV_FILE.new" &&
    on_disk "$ENV_FILE.new" &&
    mv -f "$ENV_FILE.new" "$ENV_FILE"
}

# From the exit trap: the change failed.
undo_settings() {
  if ! write_env_file "${OLD_ENV%.}"; then
    warn "Putting the old settings back failed. See /etc/$NAME/env."
    return 0
  fi
  if [[ $STEP == files ]]; then
    warn "Nothing changed."
    return 0
  fi
  NOTE=rolled-back
  if restart_service && healthy; then
    warn "Back on the settings from before; the health check passed."
  else
    warn "Back on the settings from before, but it isn't healthy either. See: journalctl -u $NAME -n 50"
  fi
}

# `deploy <name> --park` (H23): stops the project and takes its files off the server. Its releases, data, settings and
# account stay, and the timer leaves it alone until a deploy by hand brings it back.
park_project() {
  set_project "$1"
  MODE=park
  mkdir -p "$STATE"
  trap on_exit EXIT
  if legacy_here; then adopt_legacy; fi
  if [[ -f $STATE/parked ]]; then refuse "$NAME is already parked. Bring it back with: deploy $NAME"; fi
  local commit
  commit=$(current_release)
  commit=${commit%-*}
  if [[ -z $commit ]] && legacy_here; then commit=$(legacy_commit); fi
  begin_action park "$commit" "$commit"
  STEP=files
  say "Parking."
  remove_installed
  date -u +%Y-%m-%dT%H:%M:%SZ >"$STATE/parked"
  follow_default_site
  say "Parked. Its releases, data and settings are kept. Bring it back with: deploy $NAME"
}

# Stops and disables the project's units, deletes every file the engine installed for it, and reloads systemd and Caddy.
remove_installed() {
  local rel
  local -a old=()
  if [[ -f $STATE/installed ]]; then mapfile -t old <"$STATE/installed"; fi
  begin_install "$STATE/replaced"
  for rel in "${old[@]}"; do
    if [[ -n $rel ]] && own_file "$rel"; then remove_one "$rel"; fi
  done
  if ! finish_install; then
    restore_install
    if [[ ! -f $STATE/parked && -f $ROOT/etc/systemd/system/$NAME.service ]]; then restart_service || true; fi
    refuse "It is still there, as it was."
  fi
  keep_install
  : >"$STATE/installed"
}

confirm_remove() {
  local name=$1 answer=
  echo "This removes $name from this server: its service, jobs and site, /srv/$name, /etc/$name, /var/lib/$name and the"
  echo "account $name. A final copy of its data and settings is kept in /root."
  read -r -p "Type $name to go on: " answer || true
  if [[ $answer != "$name" ]]; then
    echo "Nothing was removed." >&2
    exit 1
  fi
}

#   $1 the folder
final_copy() {
  mkdir -p "$1" && chmod 700 "$1" || return 1
  if [[ -d $DATA ]]; then cp -a "$DATA" "$1/data" || return 1; fi
  if [[ -f $ENV_FILE ]]; then cp -a "$ENV_FILE" "$1/env" || return 1; fi
  if [[ -f $PROJECT_CONF ]]; then cp -a "$PROJECT_CONF" "$1/project.conf" || return 1; fi
}

# `deploy <name> --remove` (H20): the final copy comes first, so a failure there removes nothing. The app is stopped for
# it, so the copy is whole and nothing is written after it.
remove_project() {
  set_project "$1"
  local final path
  final=$ROOT/root/$NAME-final-$(date -u +%Y%m%dT%H%M%SZ)
  say "Final copy: ${final#"$ROOT"}"
  local -a units=()
  mapfile -t units < <(project_units)
  if [[ ${#units[@]} -gt 0 ]]; then systemctl stop "${units[@]}"; fi
  if ! final_copy "$final"; then
    for path in "${units[@]}"; do
      if [[ $path == "$NAME.service" || $path == *.timer ]]; then systemctl start "$path" || true; fi
    done
    refuse "The final copy failed, so nothing was removed."
  fi
  say "Its units and site"
  mkdir -p "$STATE"
  remove_installed
  if [[ $(default_site) == "$NAME" ]]; then
    remove_path "$SERVER_STATE/default-site"
    bash "$SELF" --domain || warn "Updating what $DOMAIN shows failed; the timer tries again within a minute."
    say "It was the default site, so $DOMAIN shows no project now."
  fi
  say "Its folders and account"
  for path in "$DIR" "$ROOT/etc/$NAME" "$DATA" "$CACHE" "$STATUS_ROOT/$NAME" "$LOG_ROOT/$NAME" "$PROJECT_CONF" "$SPOOL/$NAME"; do
    if [[ -e $path ]]; then remove_path "$path"; fi
  done
  if getent passwd "$NAME" >/dev/null 2>&1; then
    # userdel refuses while anything of the account runs.
    if pkill -KILL -u "$NAME"; then sleep 1; fi
    userdel "$NAME"
  fi
  # Last, under the lock all along: until here the name is still a project, so a run that stopped can be run again.
  local kept
  kept=$(grep -vx -- "$NAME" "$SITES" || true)
  printf '%s' "$kept${kept:+$'\n'}" >"$SITES.cbvps-new"
  mv -f "$SITES.cbvps-new" "$SITES"
  remove_path "$STATE"
  update_ports
  say "Removed. Left to do by hand (host.md §4): delete its deploy key on GitHub, its DNS record unless a wildcard covers"
  echo "it, and ${final#"$ROOT"} once nothing more is needed from it."
}
