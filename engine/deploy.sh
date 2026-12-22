#!/usr/bin/env bash
# The deploy engine (host.md H13–H18). The server repo's deploy installs it as /usr/local/lib/cbvps/deploy.sh; the
# `deploy` command runs it with sudo, and cbvps-deploy.timer runs it with --auto every minute.
#   deploy                    list each project's commit, its hold and failed state, and its last deploy
#   deploy <name>             deploy the newest commit of the project's BRANCH, and clear a hold
#   deploy <name> <commit>    deploy that commit (a rollback), and hold automatic deploys of the project
#   deploy <name> --current   deploy the commit that is checked out again: no fetch, and a hold stays (H18)
#   deploy <name> --restart   restart the project's service and check its health (admin.md A10)
#   deploy <name> --park      stop the project and take its files off the server, keeping its clone and data (H23)
#   deploy <name> --remove    remove the project from the server, keeping a final copy of its data (H20; `remove-site`)
#   deploy cbvps              deploy the server repo's newest master, then run the projects as the timer does
#   deploy cbvps --check      print how the server files would change, and change nothing
#   deploy.sh --auto          the timer: the server repo, then each project in /etc/cbvps/sites, when they moved
#   deploy.sh --requests      the admin page's requests in /var/spool/cbvps-admin (admin.md §3.3)
# Each project's steps are in host.md §4. Git and the hooks run as the project's account; only installing files,
# systemctl and reloading Caddy run as root. Every deploy, rollback and restart writes the project's status folder
# and a line of its history in /var/lib/cbvps/status/<name>/, for the admin page (admin.md §3.1, §3.2); so does every
# timer pass, without the history line. CBVPS_ROOT puts every absolute path under another folder, for the tests
# (test/support/FakeServer.js).
set -euo pipefail

ROOT=${CBVPS_ROOT:-}
SERVER_NAME=cbvps
SERVER_DIR=$ROOT/srv/$SERVER_NAME
SERVER_BRANCH=master
SERVER_STATE=$ROOT/var/lib/$SERVER_NAME/deploy
SITES=$ROOT/etc/cbvps/sites
ENGINE=$ROOT/usr/local/lib/cbvps/deploy.sh
LOCK_FILE=$ROOT/run/cbvps-deploy.lock
CADDYFILE=$ROOT/etc/caddy/Caddyfile
STATUS_ROOT=$ROOT/var/lib/cbvps/status
SPOOL=$ROOT/var/spool/cbvps-admin
NAME_PATTERN='^[a-z][a-z0-9-]*$'
HEALTH_TRIES=20
# How long a fetch from GitHub may take, in seconds: one that hangs would hold up every project after it (H16).
FETCH_TIMEOUT=120
# How long one hook may take, in seconds, before it is stopped and the deploy fails (H14). A test can shorten it.
HOOK_TIMEOUT=600
if [[ -n $ROOT && -n ${CBVPS_TEST_HOOK_TIMEOUT:-} ]]; then HOOK_TIMEOUT=$CBVPS_TEST_HOOK_TIMEOUT; fi
# The admin page's account (admin.md A4): the only owner a request file may have. A test can name its own user.
ADMIN_ACCOUNT=cbvps-admin
if [[ -n $ROOT && -n ${CBVPS_TEST_ADMIN_ACCOUNT:-} ]]; then ADMIN_ACCOUNT=$CBVPS_TEST_ADMIN_ACCOUNT; fi

SELF=$(readlink -f "${BASH_SOURCE[0]}")
# What this copy of the engine is, to tell whether the server repo's deploy installed a different one.
SELF_SUM=$(cksum <"$SELF")
# Installed files belong to root; the tests run as whoever runs them.
OWNER=()
if [[ $EUID -eq 0 ]]; then OWNER=(-o root -g root); fi

# Set for one project's deploy (set_project, read_site_conf).
NAME= DIR= ENV_FILE= STATE= PORT= HEALTH_PATH= KEEP_BACKUPS=
# 1 for a static project: no PORT and no HEALTH_PATH in site.conf, so no service; Caddy serves its files (H24).
STATIC=
# What on_exit does when a deploy stops: the commit to put back, and the commit to record as failed.
PUT_BACK= DEPLOYING= RECORD=
# The same for the server repo's deploy (server_step).
SERVER_COPY= SERVER_PUT_BACK= SERVER_FAILED=
# Files being installed (begin_install): where the ones they replace are kept, and which changed. On a failure, the
# exit trap puts them all back.
SAVED= CHANGED=()
# The project's files as the commit being deployed holds them, copied out for installing (install_project_files).
PROJECT_FILES=
# The hook that is running, for the exit trap to stop when the engine itself is stopped.
HOOK_PID=
# Who started this run, for the history: timer, hand or admin (set_trigger).
TRIGGER=hand
# The deploy, rollback or restart under way (begin_action), for the exit trap's history line: the action, its commits,
# when it started, and the step it is on (host.md §4), which is where it stopped if it fails.
ACTION= FROM= TO= START_EPOCH= START_TIME= STEP=
# The request being read (read_request): the engine's arguments for it, or why it was dropped.
REQUEST=() WHY=

# Everything is in functions, and the last line runs main, so bash has read the whole file before it runs any of it:
# the server repo's deploy can replace this file while it runs.
main() {
  if [[ -z $ROOT && $EUID -ne 0 ]]; then
    echo "Run as root: deploy [name [commit | --current | --restart | --park | --remove]]" >&2
    exit 1
  fi
  # Stopped by systemd (a timeout, a shutdown) or by Ctrl+C: leave with a failing status, so the exit traps put things
  # back and record a failure. Without these, bash runs the exit trap with the status of the last command that ended,
  # which is a success. Every process of a run has them, so the outer ones wait for the one that is putting things back.
  trap 'exit 143' TERM
  trap 'exit 130' INT
  trap 'exit 129' HUP
  set_trigger "${1:-}"
  case ${1:-} in
    '') list_status ;;
    --auto) take_lock --auto; auto_run ;;
    --requests) shift; handle_requests "$@" ;;
    # Internal: started by this script, which holds the lock.
    --projects) internal; projects_pass ;;
    --server-step) internal; server_step "$2" ;;
    --auto-project) internal; deploy_project "$2" auto ;;
    "$SERVER_NAME") shift; server_manual "$@" ;;
    -*) usage ;;
    *) project_manual "$@" ;;
  esac
}

usage() {
  echo "Usage: deploy                    list the projects" >&2
  echo "       deploy <name> [commit]    deploy a project, or roll it back to a commit" >&2
  echo "       deploy <name> --current   deploy the commit that is checked out again, without fetching" >&2
  echo "       deploy <name> --restart   restart a project's service and check its health" >&2
  echo "       deploy <name> --park      stop a project and take its files off the server; deploy <name> brings it back" >&2
  echo "       deploy <name> --remove    remove a project from the server, keeping a final copy of its data" >&2
  echo "       deploy cbvps [--check]    deploy the server repo, or show what it would change" >&2
  exit 1
}

# The timer's runs are `timer`, the admin page's requests `admin`, and anything else `hand` (admin.md §3.2). The
# processes this one starts get it in CBVPS_TRIGGER, the only place another value is taken from.
#   $1 the first argument
set_trigger() {
  case $1 in
    --auto) TRIGGER=timer ;;
    --requests) TRIGGER=admin ;;
    *)
      case ${CBVPS_TRIGGER:-} in
        timer | hand | admin) TRIGGER=$CBVPS_TRIGGER ;;
        *) TRIGGER=hand ;;
      esac
      ;;
  esac
  export CBVPS_TRIGGER=$TRIGGER
}

internal() {
  if [[ ${CBVPS_LOCK_HELD:-} != 1 ]]; then usage; fi
}

# One deploy at a time. The timer leaves quietly when another deploy is running; a deploy by hand waits.
take_lock() {
  mkdir -p "$(dirname "$LOCK_FILE")"
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    if [[ ${1:-} == --auto ]]; then exit 0; fi
    echo "Waiting for the deploy that is running to finish."
    flock 9
  fi
  # The engine's own processes inherit the lock through file descriptor 9. Git and the hooks don't (as_account): one
  # that left something running in the background would hold the lock, and stop every deploy, until that ended.
  export CBVPS_LOCK_HELD=1
  # Every running marker is written under the lock, so one still there now was left by a run that was killed.
  rm -f "$STATUS_ROOT"/*/running
}

# --auto: the server repo first, then the projects (H16). The server repo's step runs as its own process, so its failure
# can't stop the projects; when it installed a new engine, that engine runs the projects.
auto_run() {
  bash "$SELF" --server-step auto || true
  run_projects
}

# Runs the projects with the engine that is installed now, which the server repo's deploy may just have replaced.
run_projects() {
  if [[ -f $ENGINE && $(cksum <"$ENGINE") != "$SELF_SUM" ]]; then
    exec bash "$ENGINE" --projects
  fi
  projects_pass
}

# Each project in /etc/cbvps/sites, in order, as its own process: one project's failure doesn't stop the next.
projects_pass() {
  local name
  for name in $(site_names); do
    bash "$SELF" --auto-project "$name" || true
  done
}

site_names() {
  if [[ ! -f $SITES ]]; then return 0; fi
  local name
  while read -r name; do
    if [[ -z $name || $name == \#* ]]; then continue; fi
    if [[ ! $name =~ $NAME_PATTERN ]]; then
      echo "Skipping \"$name\" in $SITES: not a project name." >&2
      continue
    fi
    echo "$name"
  done <"$SITES"
}

# ---- Projects ----------------------------------------------------------------------------------------------------

set_project() {
  NAME=$1
  DIR=$ROOT/srv/$NAME
  ENV_FILE=$ROOT/etc/$NAME/env
  STATE=$ROOT/var/lib/$NAME/deploy
}

say() { echo "$NAME: $*"; }
refuse() {
  echo "$NAME: $*" >&2
  exit 1
}

# Runs a command as the project's account, with the account's HOME, USER and PATH and nothing else of root's
# environment (as sudo -H would). setpriv, not sudo: it goes through neither sudo's log nor a PAM session, so the
# timer's checks every minute leave nothing in the journal.
as_account() { setpriv --reuid="$NAME" --regid="$NAME" --init-groups --reset-env -- "$@" 9>&-; }
git_p() { as_account git -C "$DIR" "$@"; }
# Fetches the project's repo, giving up after FETCH_TIMEOUT.
fetch_p() { as_account timeout "$FETCH_TIMEOUT" git -C "$DIR" fetch --quiet origin; }

# `deploy <name> [commit | --current | --restart | --park | --remove]`: waits for the lock, then deploys, restarts, parks
# or removes. A commit holds automatic deploys until a deploy with no commit (H18).
project_manual() {
  if [[ $# -gt 2 ]]; then usage; fi
  local name=$1 commit=${2:-}
  if [[ ! $name =~ $NAME_PATTERN ]] || ! grep -qx -- "$name" <<<"$(site_names)"; then
    echo "$name isn't a project in $SITES. Projects: $(site_names | tr '\n' ' ')" >&2
    exit 1
  fi
  if [[ $commit == --remove ]]; then
    # Asks before it waits for the lock, so a question nobody answers holds up no deploy.
    confirm_remove "$name"
    take_lock
    remove_project "$name"
    return
  fi
  if [[ $commit == -* && $commit != --current && $commit != --restart && $commit != --park ]]; then usage; fi
  take_lock
  if [[ $commit == --restart ]]; then
    restart_project "$name"
  elif [[ $commit == --park ]]; then
    park_project "$name"
  elif [[ $commit == --current ]]; then
    deploy_project "$name" current
  elif [[ -n $commit ]]; then
    deploy_project "$name" rollback "$commit"
  else
    deploy_project "$name" manual
  fi
}

# Deploys one project (host.md §4).
#   $1 the name; $2 auto (the timer), manual (`deploy <name>`), current (`deploy <name> --current`) or rollback
#   (`deploy <name> <commit>`); $3 the commit
deploy_project() {
  set_project "$1"
  local mode=$2
  if [[ ! -d $DIR/.git ]]; then refuse "There is no clone at $DIR."; fi
  mkdir -p "$STATE"
  # From here, however the run ends, the exit trap rewrites the status folder.
  trap on_exit EXIT

  # 1–2. The markers, and fetching. A parked project is left alone (H23). A project on hold is still fetched, quietly,
  # so its status counts the commits waiting.
  if [[ $mode == auto && -f $STATE/parked ]]; then return 0; fi
  if [[ $mode == auto && -f $STATE/hold ]]; then
    fetch_p 2>/dev/null || true
    return 0
  fi
  # Deploying the current commit again needs nothing from GitHub, so it works when GitHub can't be reached.
  if [[ $mode != current ]] && ! fetch_p; then refuse "Fetching from origin failed, or took longer than $FETCH_TIMEOUT seconds. Nothing changed."; fi
  local previous target branch=
  previous=$(git_p rev-parse HEAD)
  if [[ $mode == current ]]; then
    target=$previous
    begin_action redeploy "$previous" "$target"
    # The hold stays. The failed marker is this run's to update only when it names this commit: one naming a newer
    # commit still keeps the timer from trying that one again.
    if [[ $(marker "$STATE/failed") == "$target" ]]; then RECORD=$target; fi
  elif [[ $mode == rollback ]]; then
    if ! target=$(git_p rev-parse --verify --quiet "$3^{commit}"); then refuse "There is no commit $3."; fi
    begin_action rollback "$previous" "$target"
    echo "$target" >"$STATE/hold"
    say "Automatic deploys of $NAME are on hold until \`deploy $NAME\` runs with no commit."
  else
    branch=$(branch_at HEAD)
    target=$(git_p rev-parse "origin/$branch")
    if [[ $mode == auto ]]; then
      if [[ $target == "$previous" || $target == "$(cat "$STATE/failed" 2>/dev/null)" ]]; then return 0; fi
      begin_action deploy "$previous" "$target"
      say "$branch moved to ${target:0:7}; deploying."
    else
      begin_action deploy "$previous" "$target"
      rm -f "$STATE/hold"
    fi
    RECORD=$target
  fi
  DEPLOYING=$target
  # A deploy by hand brings a parked project back: its files are installed again in step 8.
  if [[ -f $STATE/parked ]]; then
    rm -f "$STATE/parked"
    say "$NAME was parked; this deploy brings it back."
  fi

  # 3. What the commit being deployed says, then the backup
  read_site_conf "$target"
  check_port
  check_node "$target"
  check_files "$target"
  check_static "$target"
  STEP=backup
  say "1. Back up"
  if ! run_backup_hook "$previous" "$target"; then refuse "The backup hook failed. Nothing changed."; fi

  # 4. Fast-forward, or check out the commit
  STEP=checkout
  say "2. Check out"
  PUT_BACK=$previous
  if [[ $mode == current ]]; then
    say "   Staying on ${target:0:7} $(git_p log -1 --format=%s)"
  elif [[ -n $branch ]]; then
    # Checked before leaving the current commit, so a failure here leaves the code where it was.
    if git_p rev-parse --verify --quiet "refs/heads/$branch" >/dev/null &&
      ! git_p merge-base --is-ancestor "$branch" "origin/$branch"; then
      refuse "origin/$branch doesn't continue from the local $branch, so it can't be fast-forwarded."
    fi
    git_p checkout --quiet "$branch"
    git_p merge --quiet --ff-only "origin/$branch"
  else
    git_p checkout --quiet --detach "$target"
  fi
  if [[ $mode != current ]]; then say "   ${previous:0:7} -> ${target:0:7} $(git_p log -1 --format=%s)"; fi

  # 5–7. The hooks
  STEP=install
  say "3. Install"
  run_hook install "$previous" "$target" || refuse "The install hook failed."
  STEP=test
  say "4. Test"
  run_hook test "$previous" "$target" || refuse "The tests failed."
  STEP=migrate
  say "5. Migrate"
  run_hook migrate "$previous" "$target" || refuse "The migrate hook failed."

  # 8–9. The files
  STEP=files
  say "6. Install files"
  install_project_files "$target"
  PUT_BACK=

  # 10–11. Restart and check. A static project has no service: Caddy serves the files that were just checked out.
  if [[ -n $STATIC ]]; then
    say "7. No service to restart: Caddy serves the files."
    say "Deployed ${target:0:7}."
    return 0
  fi
  STEP=restart
  say "7. Restart"
  systemctl restart "$NAME.service"
  STEP=health
  say "8. Health check"
  if healthy; then
    say "Deployed ${target:0:7}."
    return 0
  fi
  echo "$NAME: The health check failed. See: journalctl -u $NAME -n 50" >&2
  echo "$NAME: Roll back with: deploy $NAME $previous" >&2
  exit 1
}

# 11. Asks http://127.0.0.1:$PORT$HEALTH_PATH for a 200, HEALTH_TRIES times, half a second apart.
healthy() {
  local url="http://127.0.0.1:$PORT$HEALTH_PATH" attempt code
  for ((attempt = 1; attempt <= HEALTH_TRIES; attempt++)); do
    # Quiet: the first tries usually come before the app is listening.
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url" || true)
    if [[ $code == 200 ]]; then return 0; fi
    sleep 0.5
  done
  return 1
}

# `deploy <name> --restart` (admin.md A10): restarts <name>.service only, not the project's other units, and checks its
# health as a deploy does. No hooks, no checkout, and the hold and failed markers stay as they are. The caller holds
# the lock.
restart_project() {
  set_project "$1"
  if [[ ! -d $DIR/.git ]]; then refuse "There is no clone at $DIR."; fi
  mkdir -p "$STATE"
  trap on_exit EXIT
  local head
  head=$(git_p rev-parse HEAD)
  # The port and health path the running commit says.
  read_site_conf "$head"
  if [[ -n $STATIC ]]; then refuse "$NAME is static: it has no service to restart."; fi
  if [[ -f $STATE/parked ]]; then refuse "$NAME is parked. Bring it back with: deploy $NAME"; fi
  begin_action restart "$head" "$head"
  STEP=restart
  say "Restarting $NAME.service at ${head:0:7}."
  systemctl restart "$NAME.service"
  STEP=health
  say "Health check"
  if healthy; then
    say "Restarted; the health check passed."
    return 0
  fi
  echo "$NAME: The health check failed after the restart. See: journalctl -u $NAME -n 50" >&2
  exit 1
}

# `deploy <name> --park` (H23): stops the project and takes every file it installed off the server (its units, cron
# files and Caddy site), as a deploy does with a file that dropped out of deploy/files/. The clone, the data, the env
# file and the account stay, and the timer leaves the project alone until `deploy <name>` installs it again. The
# caller holds the lock.
park_project() {
  set_project "$1"
  if [[ ! -d $DIR/.git ]]; then refuse "There is no clone at $DIR."; fi
  if [[ -f $STATE/parked ]]; then refuse "$NAME is already parked. Bring it back with: deploy $NAME"; fi
  mkdir -p "$STATE"
  trap on_exit EXIT
  local head
  head=$(git_p rev-parse HEAD)
  begin_action park "$head" "$head"
  STEP=files
  say "Parking $NAME at ${head:0:7}."
  remove_installed
  date -u +%Y-%m-%dT%H:%M:%SZ >"$STATE/parked"
  say "Parked. Its clone, data and settings are kept. Bring it back with: deploy $NAME"
}

# Stops and disables the units the project installed, deletes every file it installed, and reloads systemd and Caddy:
# what parking and removing a project share. Only files a project may install are touched (allowed_file).
remove_installed() {
  local -a old=() gone=()
  local rel
  if [[ -f $STATE/installed ]]; then mapfile -t old <"$STATE/installed"; fi
  for rel in "${old[@]}"; do
    if [[ -z $rel ]] || ! allowed_file "$rel"; then continue; fi
    if [[ $rel == etc/systemd/system/* ]]; then systemctl disable --now --quiet "${rel##*/}" || true; fi
    rm -f "$ROOT/${rel:?}"
    say "   Removed /$rel"
    gone+=("$rel")
  done
  reload_for "${gone[@]}"
  : >"$STATE/installed"
}

# `deploy <name> --remove` asks for the project's name before anything is removed.
confirm_remove() {
  local name=$1 answer=
  echo "This removes $name from this server: its service, timers, cron files and Caddy site, /srv/$name, /etc/$name,"
  echo "/var/lib/$name and the account $name. A final copy of its data and settings is kept in /root."
  read -r -p "Type $name to go on: " answer || true
  if [[ $answer != "$name" ]]; then
    echo "Nothing was removed." >&2
    exit 1
  fi
}

# `deploy <name> --remove` (H20; the `remove-site` command): takes a project off the server. The final copy comes
# first, so a failure there removes nothing. What is left to do by hand is printed at the end. The caller holds the
# lock, and has asked (confirm_remove).
remove_project() {
  set_project "$1"
  # NAME is a project in the sites list (project_manual); the :? stops every removal below if it were ever empty.
  local final
  final=$ROOT/root/${NAME:?}-final-$(date -u +%Y%m%dT%H%M%SZ)
  say "1. Final copy"
  mkdir -p "$final"
  chmod 700 "$final"
  if [[ -d $ROOT/var/lib/$NAME ]]; then cp -a "$ROOT/var/lib/$NAME" "$final/data"; fi
  if [[ -f $ENV_FILE ]]; then cp -a "$ENV_FILE" "$final/env"; fi
  say "   ${final#"$ROOT"}"

  say "2. Its units and files"
  mkdir -p "$STATE"
  remove_installed

  say "3. Its folders and account"
  rm -rf -- "$ROOT/srv/${NAME:?}" "$ROOT/etc/${NAME:?}" "$ROOT/var/lib/${NAME:?}" "$STATUS_ROOT/${NAME:?}"
  rm -f -- "$SPOOL/${NAME:?}"
  if getent passwd "$NAME" >/dev/null 2>&1; then userdel "$NAME"; fi

  # Last, under the lock all along: until here the name is still a project, so a run that stopped can be run again.
  say "4. Off the list of projects"
  local kept
  kept=$(grep -vx -- "$NAME" "$SITES" || true)
  printf '%s' "$kept${kept:+$'\n'}" >"$SITES.cbvps-new"
  mv -f "$SITES.cbvps-new" "$SITES"

  say "Removed. Left to do by hand (host.md §6):"
  echo "   - delete its deploy key on GitHub (the repo's Settings → Deploy keys)"
  echo "   - remove its DNS record, unless a wildcard record covers it"
  echo "   - remove its row in docs/host.md §2 and its <li> in public/Index.html, and merge"
  echo "   - delete ${final#"$ROOT"} once nothing more is needed from it"
}

# 12. When a deploy stops: a failure before the restart puts the old commit back; a deploy of the branch records how it
# went, so the timer doesn't try a failed commit again (and make another backup) every minute. Then, however it went,
# the history gets its line and the status folder is rewritten.
on_exit() {
  local status=$?
  trap - EXIT
  keep_going
  stop_hook
  # Every step here runs, even when one fails.
  set +e
  if [[ $status -ne 0 ]]; then restore_files; fi
  if [[ -n $PROJECT_FILES ]]; then rm -rf "$PROJECT_FILES"; fi
  if [[ $status -ne 0 && -n $PUT_BACK ]]; then
    git_p checkout --quiet --detach "$PUT_BACK" || true
    if ! run_hook install "$DEPLOYING" "$PUT_BACK"; then
      echo "$NAME: Reinstalling ${PUT_BACK:0:7}'s packages failed; fix that before the service restarts." >&2
    fi
    echo "$NAME: Nothing was restarted; the code is back on ${PUT_BACK:0:7}." >&2
  fi
  if [[ -n $RECORD ]]; then
    if [[ $status -eq 0 ]]; then
      rm -f "$STATE/failed"
    else
      echo "$RECORD" >"$STATE/failed"
      echo "$NAME: Automatic deploys skip ${RECORD:0:7} until the branch moves on; \`deploy $NAME\` tries it again." >&2
    fi
  fi
  end_action "$status"
  exit "$status"
}

# For the exit traps: another signal doesn't stop them halfway. `:` and not '', which every child would inherit.
keep_going() { trap : TERM INT HUP; }

# Stops the hook that was running when the engine was stopped, so nothing changes the code while it is put back.
stop_hook() {
  if [[ -z $HOOK_PID ]]; then return 0; fi
  kill -TERM "$HOOK_PID" 2>/dev/null || true
  wait "$HOOK_PID" 2>/dev/null || true
  HOOK_PID=
}

# The project's BRANCH from deploy/site.conf at a commit, or master when it has none.
branch_at() {
  local conf branch=
  if conf=$(git_p show "$1:deploy/site.conf" 2>/dev/null); then branch=$(conf_value "$conf" BRANCH); fi
  echo "${branch:-master}"
}

# A KEY=value line's value from text. site.conf is read, never run: it comes from the repo, and this runs as root.
conf_value() {
  sed -n "s/^$2=//p" <<<"$1" | tail -n 1 | tr -d '\r'
}

# Reads deploy/site.conf from the commit being deployed and checks each value (host.md §3).
read_site_conf() {
  local conf
  if ! conf=$(git_p show "$1:deploy/site.conf" 2>/dev/null); then
    refuse "${1:0:7} has no deploy/site.conf, so it can't be deployed (host.md §3)."
  fi
  local name
  name=$(conf_value "$conf" NAME)
  if [[ $name != "$NAME" ]]; then refuse "deploy/site.conf says NAME=$name, but the project is $NAME."; fi
  PORT=$(conf_value "$conf" PORT)
  HEALTH_PATH=$(conf_value "$conf" HEALTH_PATH)
  KEEP_BACKUPS=$(conf_value "$conf" KEEP_BACKUPS)
  STATIC=
  if [[ -z $PORT && -z $HEALTH_PATH ]]; then
    # A static project (H24): neither line, so no service and no health check. It needn't keep backups either.
    STATIC=1
    KEEP_BACKUPS=${KEEP_BACKUPS:-0}
  else
    if [[ ! $PORT =~ ^[0-9]+$ ]]; then refuse "deploy/site.conf needs PORT, a number (or neither PORT nor HEALTH_PATH, for a static project)."; fi
    if [[ $HEALTH_PATH != /* ]]; then refuse "deploy/site.conf needs HEALTH_PATH, starting with /."; fi
  fi
  if [[ ! $KEEP_BACKUPS =~ ^[0-9]+$ ]]; then refuse "deploy/site.conf needs KEEP_BACKUPS, a number."; fi
  if [[ -z $(conf_value "$conf" BRANCH) ]]; then refuse "deploy/site.conf needs BRANCH."; fi
}

# A setting from an env file, read as with_env reads it: quotes around the value dropped.
env_value() {
  local value
  value=$(sed -n "s/^[[:space:]]*$2=//p" "$1" 2>/dev/null | tail -n 1 | tr -d '\r')
  if [[ $value =~ ^\"(.*)\"$ || $value =~ ^\'(.*)\'$ ]]; then value=${BASH_REMATCH[1]}; fi
  echo "$value"
}

# PORT in site.conf must be the one the app is told in its env file (H15).
check_port() {
  if [[ -n $STATIC ]]; then return 0; fi
  local port
  port=$(env_value "$ENV_FILE" PORT)
  if [[ $port != "$PORT" ]]; then
    refuse "PORT is $PORT in deploy/site.conf but ${port:-missing} in ${ENV_FILE#"$ROOT"}. Make them match (host.md H15)."
  fi
}

# The installed Node must satisfy engines.node in package.json, in the >=MAJOR form (H15).
check_node() {
  local package wanted
  if ! package=$(git_p show "$1:package.json" 2>/dev/null); then return 0; fi
  if ! wanted=$(node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(p.engines?.node ?? "")' <<<"$package"); then
    refuse "package.json at ${1:0:7} isn't valid JSON."
  fi
  if [[ -z $wanted ]]; then return 0; fi
  local form='^>= *([0-9]+)$'
  if [[ ! $wanted =~ $form ]]; then
    refuse "package.json's engines.node is \"$wanted\"; the deploy understands only the form >=MAJOR, such as >=24 (host.md H15)."
  fi
  local need=${BASH_REMATCH[1]} have
  have=$(node -p 'process.versions.node.split(".")[0]')
  if ((have < need)); then
    refuse "package.json needs Node $wanted, but this server has $(node -v). Nothing changed."
  fi
}

# The files in deploy/files/ at a commit, relative to it, sorted.
project_files() {
  git_p ls-tree -r --name-only "$1" -- deploy/files/ | sed 's|^deploy/files/||' | LC_ALL=C sort
}

# Where a project may install files, named for it (host.md §3). The engine installs as root, so nothing else.
allowed_file() {
  local rel=$1 name=$NAME
  if anothers_file "$rel"; then return 1; fi
  [[ $rel =~ ^etc/systemd/system/$name(-[a-z0-9-]+)?\.(service|timer)$ ]] ||
    [[ $rel =~ ^etc/cron\.d/$name(-[a-z0-9-]+)?$ ]] ||
    [[ $rel =~ ^etc/caddy/sites/$name(-[a-z0-9-]+)?\.caddy$ ]]
}

# Whether a file is named for a longer-named project: with projects shop and shop-api, shop-api.service is shop-api's,
# though shop may install shop-<anything else>.service.
anothers_file() {
  local stem=${1##*/} other
  stem=${stem%.*}
  for other in $(site_names 2>/dev/null); do
    if [[ $other == "$NAME"-* && ($stem == "$other" || $stem == "$other"-*) ]]; then return 0; fi
  done
  return 1
}

check_files() {
  local rel tree
  # A link would have the engine, as root, read whatever it points to. Ordinary files have modes 100644 and 100755.
  tree=$(git_p ls-tree -r "$1" -- deploy/files/)
  if [[ -n $tree ]] && grep -qv '^100' <<<"$tree"; then
    refuse "deploy/files/ holds a link or a submodule; only ordinary files can be installed (host.md §3). Nothing changed."
  fi
  for rel in $(project_files "$1"); do
    if ! allowed_file "$rel"; then
      refuse "deploy/files/$rel isn't a file a project may install (host.md §3). Nothing changed."
    fi
  done
}

# A static project is served by its Caddy site file and nothing else, so the commit must ship one (H24).
check_static() {
  if [[ -z $STATIC ]]; then return 0; fi
  if ! git_p cat-file -e "$1:deploy/files/etc/caddy/sites/$NAME.caddy" 2>/dev/null; then
    refuse "A static project needs deploy/files/etc/caddy/sites/$NAME.caddy, which serves its files (host.md §3). Nothing changed."
  fi
}

# Runs a hook from deploy/hooks/ as the project's account, from its folder, with its env file loaded (H14).
#   $1 the hook, $2 DEPLOY_FROM, $3 DEPLOY_TO
run_hook() {
  if [[ ! -f $DIR/deploy/hooks/$1 ]]; then return 0; fi
  in_project "$2" "$3" bash "deploy/hooks/$1"
}

# The backup hook runs before the checkout, so it comes from the commit being deployed.
run_backup_hook() {
  if ! git_p cat-file -e "$2:deploy/hooks/backup" 2>/dev/null; then return 0; fi
  local copy status=0
  copy=$(mktemp)
  # Called from `if`, where set -e doesn't apply: each step that can fail is checked.
  if ! git_p show "$2:deploy/hooks/backup" >"$copy" || ! chmod 644 "$copy"; then
    rm -f "$copy"
    return 1
  fi
  in_project "$1" "$2" bash "$copy" || status=$?
  rm -f "$copy"
  return "$status"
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

# Runs a hook's command as the project's account in its folder, with its env file and the deploy's values set, for
# HOOK_TIMEOUT at most. It runs in the background and is waited for, since bash acts on a signal while it waits but not
# while a command runs in front. The lock is closed to it (take_lock).
#   $1 DEPLOY_FROM, $2 DEPLOY_TO, then the command
in_project() {
  local from=$1 to=$2 status=0
  shift 2
  (
    cd "$DIR"
    exec setpriv --reuid="$NAME" --regid="$NAME" --init-groups --reset-env -- \
      env DEPLOY_FROM="$from" DEPLOY_TO="$to" KEEP_BACKUPS="$KEEP_BACKUPS" \
      timeout --kill-after=30 "$HOOK_TIMEOUT" \
      bash -c "$(declare -f with_env); with_env \"\$@\"" with-env "$ENV_FILE" "$@" 9>&-
  ) &
  HOOK_PID=$!
  wait "$HOOK_PID" || status=$?
  # While things are put back (keep_going), a signal ends the wait but not the hook: wait for it again.
  while kill -0 "$HOOK_PID" 2>/dev/null; do
    status=0
    wait "$HOOK_PID" || status=$?
  done
  HOOK_PID=
  if [[ $status -eq 124 || $status -eq 137 ]]; then
    echo "$NAME: The hook was stopped: it took longer than $HOOK_TIMEOUT seconds." >&2
  fi
  return "$status"
}

# 8–9. Installs the files in deploy/files/ that changed. They come from the commit, not from the folder, and each path is
# checked again: the hooks have run in that folder since check_files, and could have changed it. Checks Caddy's config
# when a Caddy file changed (putting every file back if it fails), reloads, then removes the files a previous deploy
# installed that are gone now (H17).
#   $1 the commit
install_project_files() {
  local -a files old=()
  mapfile -t files < <(project_files "$1")
  if [[ -f $STATE/installed ]]; then mapfile -t old <"$STATE/installed"; fi

  local rel
  PROJECT_FILES=$(mktemp -d)
  begin_install
  for rel in "${files[@]}"; do
    if ! allowed_file "$rel"; then refuse "deploy/files/$rel isn't a file a project may install (host.md §3)."; fi
    mkdir -p "$PROJECT_FILES/$(dirname "$rel")"
    git_p show "$1:deploy/files/$rel" >"$PROJECT_FILES/$rel"
    install_one "$PROJECT_FILES/$rel" "$rel" 644
  done
  rm -rf "$PROJECT_FILES"
  PROJECT_FILES=
  finish_install
  local unit
  for rel in "${files[@]}"; do
    unit=${rel##*/}
    if [[ $rel == etc/systemd/system/* ]] && grep -q '^\[Install\]' "$ROOT/$rel"; then
      if [[ $unit == *.timer ]]; then systemctl enable --now --quiet "$unit"; else systemctl enable --quiet "$unit"; fi
    fi
  done

  local -a gone=()
  for rel in "${old[@]}"; do
    if [[ -n $rel ]] && ! printf '%s\n' "${files[@]}" | grep -qxF -- "$rel"; then gone+=("$rel"); fi
  done
  for rel in "${gone[@]}"; do
    if ! allowed_file "$rel"; then continue; fi
    unit=${rel##*/}
    if [[ $rel == etc/systemd/system/* ]]; then systemctl disable --now --quiet "$unit" || true; fi
    rm -f "$ROOT/$rel"
    say "   Removed /$rel"
  done
  reload_for "${gone[@]}"
  printf '%s\n' "${files[@]}" >"$STATE/installed"
}

# ---- Installing files (the projects' and the server repo's) ------------------------------------------------------

# Copies a file into place, with a mode, owned by root. Through a new file and a rename, so a running script that is
# replaced (this engine) keeps reading its old copy.
put_file() {
  mkdir -p "$(dirname "$2")"
  install -m "$3" "${OWNER[@]}" "$1" "$2.cbvps-new"
  mv -f "$2.cbvps-new" "$2"
  echo "   Installed ${2#"$ROOT"}"
}

# Installing a set of files is one change: begin_install, install_one for each, then finish_install, which checks
# Caddy's config when a Caddy file changed. Until finish_install succeeds, any failure (the exit trap calls
# restore_files) puts every file back as it was, so Caddy and systemd keep the config they have.
begin_install() {
  SAVED=$(mktemp -d)
  CHANGED=()
}

# Installs one file when it differs, keeping the one it replaces. $1 the source, $2 its path from /, $3 the mode.
install_one() {
  if cmp -s "$1" "$ROOT/$2"; then return 0; fi
  if [[ -e $ROOT/$2 ]]; then
    mkdir -p "$(dirname "$SAVED/$2")"
    cp -p "$ROOT/$2" "$SAVED/$2"
  fi
  CHANGED+=("$2")
  put_file "$1" "$ROOT/$2" "$3"
}

finish_install() {
  if printf '%s\n' "${CHANGED[@]}" | grep -q '^etc/caddy/' && ! caddy_valid; then
    refuse "The new Caddy config doesn't validate, so every file is back as it was."
  fi
  # Kept until the reloads succeed, so a failed reload still puts every file back.
  reload_for "${CHANGED[@]}"
  rm -rf "$SAVED"
  SAVED=
}

# After a failure: puts back the files replaced since begin_install, and removes the ones that were new.
restore_files() {
  if [[ -z $SAVED ]]; then return 0; fi
  local rel
  for rel in "${CHANGED[@]}"; do
    if [[ -e $SAVED/$rel ]]; then
      cp -p "$SAVED/$rel" "$ROOT/$rel"
    else
      rm -f "$ROOT/$rel"
    fi
  done
  rm -rf "$SAVED"
  SAVED=
}

caddy_valid() {
  if caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then return 0; fi
  caddy validate --config "$CADDYFILE" --adapter caddyfile >&2 || true
  return 1
}

# Reloads what the changed files need: systemd for units, Caddy for its files, journald for its settings.
reload_for() {
  local list
  list=$(printf '%s\n' "$@")
  if grep -q '^etc/systemd/system/' <<<"$list"; then systemctl daemon-reload; fi
  if grep -q '^etc/caddy/' <<<"$list"; then systemctl reload caddy; fi
  if grep -q '^etc/systemd/journald.conf.d/' <<<"$list"; then systemctl restart systemd-journald; fi
}

# ---- The server repo ---------------------------------------------------------------------------------------------

# `deploy cbvps [--check]`: waits for the lock, deploys the server repo, then runs the projects as the timer does.
server_manual() {
  case ${1:-} in
    '') ;;
    --check) server_step check; return ;;
    --restart) echo "The server repo has no service to restart (admin.md A13)." >&2; exit 1 ;;
    *) echo "The server repo deploys master only. To go back, revert on master." >&2; exit 1 ;;
  esac
  take_lock
  bash "$SELF" --server-step manual
  run_projects
}

# Deploys the server repo (H16): when master moved (or always, by hand), runs its tests on a copy before installing
# anything, then checks it out and installs the files in engine/files. A failure keeps what was installed. Runs as its
# own process (or --check, which changes nothing), so its exit trap is its own.
#   $1 auto, manual or check
server_step() {
  local mode=$1
  NAME=$SERVER_NAME
  if [[ ! -d $SERVER_DIR/.git ]]; then
    if [[ $mode == auto ]]; then return 0; fi
    refuse "There is no server repo at $SERVER_DIR (host.md §5)."
  fi
  if [[ $mode != check ]]; then
    mkdir -p "$SERVER_STATE"
    # From here, however the run ends, the exit trap rewrites the status folder.
    trap server_on_exit EXIT
  fi
  # --check fetches too, to compare with GitHub's master, and changes nothing on the server.
  timeout "$FETCH_TIMEOUT" git -C "$SERVER_DIR" fetch --quiet origin 9>&-
  local latest previous
  latest=$(git -C "$SERVER_DIR" rev-parse "origin/$SERVER_BRANCH")
  previous=$(git -C "$SERVER_DIR" rev-parse HEAD)
  if [[ $mode == auto ]] && [[ $latest == "$previous" || $latest == "$(cat "$SERVER_STATE/failed" 2>/dev/null)" ]]; then
    return 0
  fi

  SERVER_COPY=$(mktemp -d)
  git -C "$SERVER_DIR" archive "$latest" | tar -x -C "$SERVER_COPY"
  if [[ $mode == check ]]; then
    show_differences "$SERVER_COPY"
    rm -rf "$SERVER_COPY"
    return 0
  fi
  begin_action deploy "$previous" "$latest"
  SERVER_FAILED=$latest

  STEP=test
  say "$SERVER_BRANCH at ${latest:0:7}; testing it before installing anything."
  # The tests run engines of their own: they get none of this run's variables, and not the lock.
  if ! (cd "$SERVER_COPY" && env -u CBVPS_TRIGGER -u CBVPS_LOCK_HELD node --test --test-reporter=dot 9>&-); then
    refuse "The server repo's tests failed at ${latest:0:7}; keeping the engine and files that are installed."
  fi
  STEP=files
  SERVER_PUT_BACK=$previous
  git -C "$SERVER_DIR" checkout --quiet --detach "$latest"
  say "   ${previous:0:7} -> ${latest:0:7} $(git -C "$SERVER_DIR" log -1 --format=%s)"
  local rendered destination mode
  rendered=$(mktemp -d)
  render_server_files "$SERVER_COPY" "$rendered" >"$rendered.list"
  begin_install
  while read -r destination mode; do
    install_one "$rendered/$destination" "$destination" "$mode"
  done <"$rendered.list"
  rm -rf "$rendered" "$rendered.list"
  finish_install
  SERVER_PUT_BACK=
  systemctl enable --now --quiet cbvps-deploy.timer
  enable_admin "$previous" "$latest" || true
  rm -f "$SERVER_STATE/failed"
  say "Deployed ${latest:0:7}."
}

# When the server repo's deploy stops: a failure puts its files and its checkout back, and records the commit, so the
# timer doesn't test it again every minute. Then, however it went, the history gets its line and the status folder
# is rewritten.
server_on_exit() {
  local status=$?
  trap - EXIT
  keep_going
  set +e
  if [[ -n $SERVER_COPY ]]; then rm -rf "$SERVER_COPY"; fi
  if [[ $status -ne 0 ]]; then
    restore_files
    if [[ -n $SERVER_PUT_BACK ]]; then
      git -C "$SERVER_DIR" checkout --quiet --detach "$SERVER_PUT_BACK" || true
      echo "$NAME: The repo is back on ${SERVER_PUT_BACK:0:7}, with the files that were installed." >&2
    fi
    if [[ -n $SERVER_FAILED ]]; then echo "$SERVER_FAILED" >"$SERVER_STATE/failed"; fi
  fi
  end_action "$status"
  exit "$status"
}

# admin.md A21: the admin page's units are enabled once `cbvps-setup` has made its account, and its service restarted
# when this deploy changed its code or its unit. The deploy never depends on the admin page, so nothing here fails it
# (the caller ignores the result too).
#   $1 the commit that was checked out, $2 the one just installed
enable_admin() {
  local unit
  for unit in cbvps-admin.service cbvps-admin-run.path; do
    if [[ ! -f $ROOT/etc/systemd/system/$unit ]]; then return 0; fi
  done
  if ! getent passwd "$ADMIN_ACCOUNT" >/dev/null 2>&1; then
    say "The admin page's units are installed but not enabled: run \`sudo cbvps-setup\` to make its account (admin.md A21)."
    return 0
  fi
  if ! systemctl enable --now --quiet cbvps-admin.service cbvps-admin-run.path; then
    echo "$NAME: Enabling the admin page's units failed; deploys carry on without it. See: systemctl status cbvps-admin" >&2
    return 0
  fi
  local changed
  changed=$(git -C "$SERVER_DIR" diff --name-only "$1" "$2" -- admin/ engine/cbvps-admin.service 2>/dev/null || true)
  if [[ -n $changed ]]; then
    say "   The admin page changed; restarting it."
    if ! systemctl restart cbvps-admin.service; then
      echo "$NAME: Restarting the admin page failed; deploys carry on without it. See: journalctl -u cbvps-admin" >&2
    fi
  fi
}

# Renders each file in engine/files into folder $2, laid out as on the server, with the double-brace values filled
# in from host.conf, and prints "<path> <mode>" for each.
#   $1 the repo copy
render_server_files() {
  local copy=$1 out=$2 source destination mode
  local -a fill=(-e '')
  local key value
  if [[ -f $copy/host/host.conf ]]; then
    while IFS='=' read -r key value; do
      value=${value%$'\r'}
      if [[ ! $key =~ ^[A-Z_]+$ ]]; then continue; fi
      value=$(printf '%s' "$value" | sed 's/[|&\\]/\\&/g')
      fill+=(-e "s|{{$key}}|$value|g")
    done <"$copy/host/host.conf"
  fi
  while read -r source destination mode; do
    mode=${mode%$'\r'}
    if [[ -z $source || $source == \#* ]]; then continue; fi
    mkdir -p "$(dirname "$out/$destination")"
    sed "${fill[@]}" "$copy/$source" >"$out/$destination"
    echo "$destination $mode"
  done <"$copy/engine/files"
}

# --check: how each file would change, as a diff against what is on the server. Changes nothing (H18).
show_differences() {
  local copy=$1 rendered destination mode differ=0
  rendered=$(mktemp -d)
  render_server_files "$copy" "$rendered" >"$rendered.list"
  while read -r destination mode; do
    local current=$ROOT/$destination
    if [[ ! -e $current ]]; then current=/dev/null; fi
    if ! diff -u --label "/$destination (on the server)" --label "/$destination (master)" "$current" "$rendered/$destination"; then
      differ=1
    fi
  done <"$rendered.list"
  rm -rf "$rendered" "$rendered.list"
  if [[ $differ -eq 0 ]]; then echo "No differences."; fi
}

# ---- Status ------------------------------------------------------------------------------------------------------

# `deploy` with no name: each project's commit, whether it is on hold or its newest commit failed, and its last
# deploy, rollback or restart.
list_status() {
  if [[ -d $SERVER_DIR/.git ]]; then
    printf '%-12s %s\n' "$SERVER_NAME" "$(git -C "$SERVER_DIR" log -1 --format='%h %s')"
    if [[ -f $SERVER_STATE/failed ]]; then printf '%-12s failed: %s\n' '' "$(cut -c1-7 "$SERVER_STATE/failed")"; fi
    last_entry "$SERVER_NAME"
  fi
  local name
  for name in $(site_names); do
    set_project "$name"
    if [[ ! -d $DIR/.git ]]; then
      printf '%-12s no clone at %s\n' "$name" "$DIR"
      continue
    fi
    printf '%-12s %s\n' "$name" "$(git_p log -1 --format='%h %s')"
    if [[ -f $STATE/parked ]]; then printf '%-12s parked: `deploy %s` brings it back\n' '' "$name"; fi
    if [[ -f $STATE/hold ]]; then printf '%-12s on hold at %s: `deploy %s` releases it\n' '' "$(cut -c1-7 "$STATE/hold")" "$name"; fi
    if [[ -f $STATE/failed ]]; then printf '%-12s failed: %s\n' '' "$(cut -c1-7 "$STATE/failed")"; fi
    last_entry "$name"
  done
}

# The last line of a project's history, as `last: deploy failed at test, 1a2b3c4 -> 5d6e7f8, by timer at <time> (12s)`.
#   $1 the name
last_entry() {
  local file=$STATUS_ROOT/$1/history line time trigger action from to result step seconds
  if [[ ! -s $file ]]; then return 0; fi
  # Tabs become a character read doesn't treat as white space, so an empty field (step, on success) stays a field.
  line=$(tail -n 1 "$file" | tr '\t' '\037')
  IFS=$'\037' read -r time trigger action from to result step seconds <<<"$line"
  printf '%-12s last: %s %s%s, %s -> %s, by %s at %s (%ss)\n' '' "$action" "$result" "${step:+ at $step}" \
    "${from:0:7}" "${to:0:7}" "$trigger" "$time" "$seconds"
}

# Starts a deploy, rollback or restart of the project in NAME (or the server repo): from here the exit trap writes its
# history line, and the running marker says it is under way (admin.md §3.1).
#   $1 deploy, redeploy, rollback, restart or park; $2 the commit it starts from; $3 the commit it deploys
begin_action() {
  ACTION=$1 FROM=$2 TO=$3 STEP=check
  START_EPOCH=$(date +%s)
  START_TIME=$(date -u -d "@$START_EPOCH" +%Y-%m-%dT%H:%M:%SZ)
  put_status running "$ACTION"$'\t'"$TRIGGER"$'\t'"$START_TIME" ||
    echo "$NAME: Writing the running marker in $STATUS_ROOT failed; deploying anyway." >&2
}

# Called by the exit traps, with set -e off: the history line when an action ran, then the status folder, then the
# running marker goes, so the admin page never sees the action finished before its line is there.
#   $1 the exit status
end_action() {
  if [[ -n $ACTION ]]; then
    append_history "$1" || echo "$NAME: Writing the history in $STATUS_ROOT failed." >&2
  fi
  write_status || echo "$NAME: Writing the status folder in $STATUS_ROOT failed." >&2
  if [[ -n $ACTION ]]; then rm -f "$STATUS_ROOT/$NAME/running"; fi
}

# One line in the history, oldest first, the last 20 kept (admin.md §3.2):
# <start> <trigger> <action> <from> <to> <result> <step> <seconds>, tab-separated. The step is where a failure stopped.
#   $1 the exit status
append_history() {
  local result=ok step= kept seconds=$(($(date +%s) - START_EPOCH))
  if [[ $1 -ne 0 ]]; then result=failed step=$STEP; fi
  kept=$(tail -n 19 "$STATUS_ROOT/$NAME/history" 2>/dev/null || true)
  put_status history "${kept:+$kept$'\n'}$(printf '%s\t' "$START_TIME" "$TRIGGER" "$ACTION" "$FROM" "$TO" "$result" "$step")$seconds"
}

# Rewrites the status folder (admin.md §3.1) of the project in NAME, or of the server repo: snapshot, commits and
# units. Read from the clone, as the project's account; nothing in it is run.
write_status() {
  local -a git
  local state branch conf= units
  if [[ $NAME == "$SERVER_NAME" ]]; then
    git=(git -C "$SERVER_DIR") state=$SERVER_STATE branch=$SERVER_BRANCH
    units=$(git -C "$SERVER_DIR" show HEAD:engine/files 2>/dev/null | server_units)
  else
    git=(git_p) state=$STATE
    conf=$(git_p show HEAD:deploy/site.conf 2>/dev/null || true)
    branch=$(conf_value "$conf" BRANCH)
    branch=${branch:-master}
    units=$(sed -n 's|^etc/systemd/system/\([^/]*\)$|\1|p' "$STATE/installed" 2>/dev/null || true)
  fi

  local head date subject waiting commits
  read -r head date subject < <("${git[@]}" log -1 --format='%H %cI %s' HEAD 2>/dev/null | tr '\t\r' '  ')
  if [[ ! $head =~ ^[0-9a-f]{40}$ ]]; then return 1; fi
  waiting=$("${git[@]}" rev-list --count "HEAD..origin/$branch" 2>/dev/null || echo 0)
  # <hash> <date> <subject>, with tabs in a subject made spaces, then the first two spaces made tabs.
  commits=$("${git[@]}" log -20 --format='%H %cI %s' "origin/$branch" -- 2>/dev/null | tr '\t\r' '  ' |
    sed -E 's/^([0-9a-f]{40}) ([^ ]+) /\1\t\2\t/' || true)

  local -a snapshot=("NAME=$NAME" "COMMIT=$head" "COMMIT_DATE=$date" "SUBJECT=$subject" "BRANCH=$branch")
  if [[ $NAME != "$SERVER_NAME" ]]; then
    local port health static=
    port=$(conf_value "$conf" PORT)
    health=$(conf_value "$conf" HEALTH_PATH)
    if [[ -n $conf && -z $port && -z $health ]]; then static=1; fi
    if [[ ! $port =~ ^[0-9]+$ ]]; then port=; fi
    if [[ $health != /* ]]; then health=; fi
    snapshot+=("PORT=$port" "HEALTH_PATH=$health" "STATIC=$static" "WAITING=$waiting" "HOLD=$(marker "$state/hold")"
      "PARKED=$(marker "$state/parked")")
  else
    snapshot+=("WAITING=$waiting")
  fi
  snapshot+=("FAILED=$(marker "$state/failed")" "UPDATED=$(date -u +%Y-%m-%dT%H:%M:%SZ)")

  put_status snapshot "$(printf '%s\n' "${snapshot[@]}")" &&
    put_status commits "$commits" &&
    put_status units "$units"
}

# The unit names engine/files installs, in its order: the basenames of its etc/systemd/system/ destinations.
server_units() {
  local source destination mode
  while read -r source destination mode; do
    if [[ -z $source || $source == \#* ]]; then continue; fi
    if [[ $destination == etc/systemd/system/* ]]; then echo "${destination##*/}"; fi
  done
}

# A marker file's commit, or nothing when there is no marker.
marker() {
  if [[ -f $1 ]]; then head -n 1 "$1" | tr -d '\r'; fi
}

# Writes one file of NAME's status folder, through a new file and a rename, so the admin page never reads half of one.
# The folder is 755 and the files 644, owned by whoever runs the engine: root, on the server.
#   $1 the file; $2 its lines, without the last newline
put_status() {
  local dir=$STATUS_ROOT/$NAME
  if ! mkdir -p "$dir" || ! chmod 755 "$STATUS_ROOT" "$dir"; then return 1; fi
  printf '%s' "$2${2:+$'\n'}" >"$dir/.$1.new" && chmod 644 "$dir/.$1.new" && mv -f "$dir/.$1.new" "$dir/$1"
}

# ---- Requests from the admin page --------------------------------------------------------------------------------

# --requests (admin.md §3.3): runs each request the admin page left in /var/spool/cbvps-admin, one at a time, until none
# is left. cbvps-admin-run.path starts it, as root, whenever a request appears. The folder is writable by the admin's
# unprivileged account, so nothing in it is trusted: each entry is checked, then removed whatever it held (never
# following a link), so a bad one can't start the handler again forever. Names starting with a dot are the admin's
# files being written, and are left alone.
handle_requests() {
  if [[ $# -ne 0 ]]; then usage; fi
  local entry found
  while true; do
    found=
    for entry in "$SPOOL"/*; do
      if [[ ! -e $entry && ! -L $entry ]]; then continue; fi
      found=1
      handle_request "$entry"
      if ! rm -rf -- "$entry"; then
        echo "Removing a request file in $SPOOL failed; stopping." >&2
        return 1
      fi
    done
    if [[ -z $found ]]; then return 0; fi
  done
}

# Runs one request as its own run of the engine, as `deploy` by hand would, with the trigger admin. Prints the file's
# name (only the characters a project's name may have) and, for a bad one, why it was dropped: never what it holds.
#   $1 the entry
handle_request() {
  local name=${1##*/}
  local shown=${name//[^a-z0-9-]/?}
  if ! read_request "$1" "$name"; then
    echo "Dropped the request file $shown: $WHY." >&2
    return 0
  fi
  echo "$name: The admin page asked for \`deploy ${REQUEST[*]}\`."
  bash "$SELF" "${REQUEST[@]}" </dev/null || echo "$name: The request failed; the history has the step." >&2
}

# Checks a request file and reads its one line (admin.md §3.3). On success sets REQUEST to the engine's arguments; on
# failure sets WHY. Only the name, matched against the sites list, and a commit matched as 40 hex digits ever reach
# the engine's command line.
#   $1 the entry, $2 its name
read_request() {
  local entry=$1 name=$2 size content line
  # Lengths in bytes.
  local LC_ALL=C
  REQUEST=() WHY=
  if [[ ! $name =~ $NAME_PATTERN ]] || { [[ $name != "$SERVER_NAME" ]] && ! grep -qx -- "$name" <<<"$(site_names)"; }; then
    WHY="not a project in ${SITES#"$ROOT"}"
    return 1
  fi
  # -L and stat without -L look at the entry itself, never at what a link points to.
  if [[ -L $entry || ! -f $entry ]]; then
    WHY='not a regular file'
    return 1
  fi
  if [[ $(stat -c %U -- "$entry" 2>/dev/null) != "$ADMIN_ACCOUNT" ]]; then
    WHY="not owned by $ADMIN_ACCOUNT"
    return 1
  fi
  # The longest request, "rollback <40 hex>" and a newline, is 50 bytes. The read is bounded and timed, so a file
  # swapped for a pipe since the checks can't hang the handler, and the length must match, so no other byte (not even
  # a NUL, which bash would drop) gets through.
  size=$(stat -c %s -- "$entry" 2>/dev/null || echo 0)
  if ((size > 50)); then
    WHY='too long'
    return 1
  fi
  { content=$(timeout 5 head -c 64 -- "$entry" && echo .); } 2>/dev/null
  if [[ $content != *. ]] || ((${#content} != size + 1)); then
    WHY="unreadable, or it changed while being read"
    return 1
  fi
  line=${content%.}
  line=${line%$'\n'}
  if [[ $line == *$'\n'* ]]; then
    WHY='more than one line'
    return 1
  fi
  local rollback='^rollback ([0-9a-f]{40})$'
  if [[ $name == "$SERVER_NAME" ]]; then
    if [[ $line == deploy ]]; then REQUEST=("$SERVER_NAME"); fi
  elif [[ $line == deploy ]]; then
    REQUEST=("$name")
  elif [[ $line == redeploy ]]; then
    REQUEST=("$name" --current)
  elif [[ $line == restart ]]; then
    REQUEST=("$name" --restart)
  elif [[ $line =~ $rollback ]]; then
    REQUEST=("$name" "${BASH_REMATCH[1]}")
  fi
  if [[ ${#REQUEST[@]} -eq 0 ]]; then
    WHY="not a request the file named $name may hold"
    return 1
  fi
}

# One line, so bash has read the exit before running main: nothing after it is read from a replaced file.
main "$@"; exit $?
