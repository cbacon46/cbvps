#!/usr/bin/env bash
# The deploy engine (host.md H13–H18). The server repo's deploy installs it as /usr/local/lib/cbvps/deploy.sh; the
# `deploy` command runs it with sudo, and cbvps-deploy.timer runs it with --auto every minute.
#   deploy                    list each project's commit and its hold and failed state
#   deploy <name>             deploy the newest commit of the project's BRANCH, and clear a hold
#   deploy <name> <commit>    deploy that commit (a rollback), and hold automatic deploys of the project
#   deploy cbvps              deploy the server repo's newest master, then run the projects as the timer does
#   deploy cbvps --check      print how the server files would change, and change nothing
#   deploy.sh --auto          the timer: the server repo, then each project in /etc/cbvps/sites, when they moved
# Each project's steps are in host.md §4. Git and the hooks run as the project's account; only installing files,
# systemctl and reloading Caddy run as root. CBVPS_ROOT puts every absolute path under another folder, for the
# tests (test/support/FakeServer.js).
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
NAME_PATTERN='^[a-z][a-z0-9-]*$'
HEALTH_TRIES=20

SELF=$(readlink -f "${BASH_SOURCE[0]}")
# What this copy of the engine is, to tell whether the server repo's deploy installed a different one.
SELF_SUM=$(cksum <"$SELF")
# Installed files belong to root; the tests run as whoever runs them.
OWNER=()
if [[ $EUID -eq 0 ]]; then OWNER=(-o root -g root); fi

# Set for one project's deploy (set_project, read_site_conf).
NAME= DIR= ENV_FILE= STATE= PORT= HEALTH_PATH= KEEP_BACKUPS=
# What on_exit does when a deploy stops: the commit to put back, and the commit to record as failed.
PUT_BACK= DEPLOYING= RECORD=
# The same for the server repo's deploy (server_step).
SERVER_COPY= SERVER_PUT_BACK= SERVER_FAILED=
# Files being installed (begin_install): where the ones they replace are kept, and which changed. On a failure, the
# exit trap puts them all back.
SAVED= CHANGED=()

# Everything is in functions, and the last line runs main, so bash has read the whole file before it runs any of it:
# the server repo's deploy can replace this file while it runs.
main() {
  if [[ -z $ROOT && $EUID -ne 0 ]]; then
    echo "Run as root: deploy [name [commit]]" >&2
    exit 1
  fi
  case ${1:-} in
    '') list_status ;;
    --auto) take_lock --auto; auto_run ;;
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
  echo "Usage: deploy                  list the projects" >&2
  echo "       deploy <name> [commit]  deploy a project, or roll it back to a commit" >&2
  echo "       deploy cbvps [--check]  deploy the server repo, or show what it would change" >&2
  exit 1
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
  # Children inherit the lock through file descriptor 9.
  export CBVPS_LOCK_HELD=1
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
as_account() { setpriv --reuid="$NAME" --regid="$NAME" --init-groups --reset-env -- "$@"; }
git_p() { as_account git -C "$DIR" "$@"; }

# `deploy <name> [commit]`: waits for the lock, then deploys. A commit holds automatic deploys until a deploy with no
# commit (H18).
project_manual() {
  if [[ $# -gt 2 ]]; then usage; fi
  local name=$1 commit=${2:-}
  if [[ ! $name =~ $NAME_PATTERN ]] || ! site_names | grep -qx -- "$name"; then
    echo "$name isn't a project in $SITES. Projects: $(site_names | tr '\n' ' ')" >&2
    exit 1
  fi
  take_lock
  if [[ -n $commit ]]; then
    deploy_project "$name" rollback "$commit"
  else
    deploy_project "$name" manual
  fi
}

# Deploys one project (host.md §4).
#   $1 the name; $2 auto (the timer), manual (`deploy <name>`) or rollback (`deploy <name> <commit>`); $3 the commit
deploy_project() {
  set_project "$1"
  local mode=$2
  if [[ ! -d $DIR/.git ]]; then refuse "There is no clone at $DIR."; fi
  mkdir -p "$STATE"

  # 1–2. The markers, and fetching
  if [[ $mode == auto && -f $STATE/hold ]]; then return 0; fi
  git_p fetch --quiet origin
  local previous target branch=
  previous=$(git_p rev-parse HEAD)
  if [[ $mode == rollback ]]; then
    if ! target=$(git_p rev-parse --verify --quiet "$3^{commit}"); then refuse "There is no commit $3."; fi
    echo "$target" >"$STATE/hold"
    say "Automatic deploys of $NAME are on hold until \`deploy $NAME\` runs with no commit."
  else
    branch=$(branch_at HEAD)
    target=$(git_p rev-parse "origin/$branch")
    if [[ $mode == auto ]]; then
      if [[ $target == "$previous" || $target == "$(cat "$STATE/failed" 2>/dev/null)" ]]; then return 0; fi
      say "$branch moved to ${target:0:7}; deploying."
    else
      rm -f "$STATE/hold"
    fi
    RECORD=$target
  fi
  trap on_exit EXIT
  DEPLOYING=$target

  # 3. What the commit being deployed says, then the backup
  read_site_conf "$target"
  check_port
  check_node "$target"
  check_files "$target"
  say "1. Back up"
  if ! run_backup_hook "$previous" "$target"; then refuse "The backup hook failed. Nothing changed."; fi

  # 4. Fast-forward, or check out the commit
  say "2. Check out"
  PUT_BACK=$previous
  if [[ -n $branch ]]; then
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
  say "   ${previous:0:7} -> ${target:0:7} $(git_p log -1 --format=%s)"

  # 5–7. The hooks
  say "3. Install"
  run_hook install "$previous" "$target" || refuse "The install hook failed."
  say "4. Test"
  run_hook test "$previous" "$target" || refuse "The tests failed."
  say "5. Migrate"
  run_hook migrate "$previous" "$target" || refuse "The migrate hook failed."

  # 8–9. The files
  say "6. Install files"
  install_project_files
  PUT_BACK=

  # 10–11. Restart and check
  say "7. Restart"
  systemctl restart "$NAME.service"
  say "8. Health check"
  local url="http://127.0.0.1:$PORT$HEALTH_PATH" attempt code
  for ((attempt = 1; attempt <= HEALTH_TRIES; attempt++)); do
    # Quiet: the first tries usually come before the app is listening.
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url" || true)
    if [[ $code == 200 ]]; then
      say "Deployed ${target:0:7}."
      return 0
    fi
    sleep 0.5
  done
  echo "$NAME: The health check failed. See: journalctl -u $NAME -n 50" >&2
  echo "$NAME: Roll back with: deploy $NAME $previous" >&2
  exit 1
}

# 12. When a deploy stops: a failure before the restart puts the old commit back; a deploy of the branch records how it
# went, so the timer doesn't try a failed commit again (and make another backup) every minute.
on_exit() {
  local status=$?
  trap - EXIT
  # Every step here runs, even when one fails.
  set +e
  if [[ $status -ne 0 ]]; then restore_files; fi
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
  exit "$status"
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
  if [[ ! $PORT =~ ^[0-9]+$ ]]; then refuse "deploy/site.conf needs PORT, a number."; fi
  if [[ $HEALTH_PATH != /* ]]; then refuse "deploy/site.conf needs HEALTH_PATH, starting with /."; fi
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
  [[ $rel =~ ^etc/systemd/system/$name(-[a-z0-9-]+)?\.(service|timer)$ ]] ||
    [[ $rel =~ ^etc/cron\.d/$name(-[a-z0-9-]+)?$ ]] ||
    [[ $rel =~ ^etc/caddy/sites/$name(-[a-z0-9-]+)?\.caddy$ ]]
}

check_files() {
  local rel
  for rel in $(project_files "$1"); do
    if ! allowed_file "$rel"; then
      refuse "deploy/files/$rel isn't a file a project may install (host.md §3). Nothing changed."
    fi
  done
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

# Runs a command as the project's account in its folder, with its env file and the deploy's values set.
#   $1 DEPLOY_FROM, $2 DEPLOY_TO, then the command
in_project() {
  local from=$1 to=$2
  shift 2
  (
    cd "$DIR"
    as_account env DEPLOY_FROM="$from" DEPLOY_TO="$to" KEEP_BACKUPS="$KEEP_BACKUPS" \
      bash -c "$(declare -f with_env); with_env \"\$@\"" with-env "$ENV_FILE" "$@"
  )
}

# 8–9. Installs the files in deploy/files/ that changed, checks Caddy's config when a Caddy file changed (putting every
# file back if it fails), reloads, then removes the files a previous deploy installed that are gone now (H17).
install_project_files() {
  local -a files old=()
  mapfile -t files < <(project_files HEAD)
  if [[ -f $STATE/installed ]]; then mapfile -t old <"$STATE/installed"; fi

  local rel
  begin_install
  for rel in "${files[@]}"; do
    install_one "$DIR/deploy/files/$rel" "$rel" 644
  done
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
  # --check fetches too, to compare with GitHub's master, and changes nothing on the server.
  git -C "$SERVER_DIR" fetch --quiet origin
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
  mkdir -p "$SERVER_STATE"
  SERVER_FAILED=$latest
  trap server_on_exit EXIT

  say "$SERVER_BRANCH at ${latest:0:7}; testing it before installing anything."
  if ! (cd "$SERVER_COPY" && node --test --test-reporter=dot); then
    refuse "The server repo's tests failed at ${latest:0:7}; keeping the engine and files that are installed."
  fi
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
  one_off_switch_from_dndsheets_deploy
  rm -f "$SERVER_STATE/failed"
  say "Deployed ${latest:0:7}."
}

# When the server repo's deploy stops: a failure puts its files and its checkout back, and records the commit, so the
# timer doesn't test it again every minute.
server_on_exit() {
  local status=$?
  trap - EXIT
  set +e
  rm -rf "$SERVER_COPY"
  if [[ $status -ne 0 ]]; then
    restore_files
    if [[ -n $SERVER_PUT_BACK ]]; then
      git -C "$SERVER_DIR" checkout --quiet --detach "$SERVER_PUT_BACK" || true
      echo "$NAME: The repo is back on ${SERVER_PUT_BACK:0:7}, with the files that were installed." >&2
    fi
    echo "$SERVER_FAILED" >"$SERVER_STATE/failed"
  fi
  exit "$status"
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
  if [[ -e $ROOT/etc/systemd/system/dndsheets-deploy.timer || -e $ROOT/etc/systemd/system/dndsheets-deploy.service ]]; then
    echo "One-off: would remove dndsheets-deploy.timer and .service and /etc/systemd/journald.conf.d/dndsheets.conf, and add dndsheets to /etc/cbvps/sites."
    differ=1
  fi
  if [[ $differ -eq 0 ]]; then echo "No differences."; fi
}

# ---- ONE-OFF: the switch from dndsheets' own deploy (spec decision 22). Delete this function, its call in server_step
# and its lines in show_differences once the live server has run it. ---------------------------------------------
one_off_switch_from_dndsheets_deploy() {
  local units=$ROOT/etc/systemd/system
  if [[ ! -e $units/dndsheets-deploy.timer && ! -e $units/dndsheets-deploy.service ]]; then return 0; fi
  say "One-off: retiring dndsheets' own deploy timer."
  systemctl disable --now --quiet dndsheets-deploy.timer || true
  rm -f "$units/dndsheets-deploy.timer" "$units/dndsheets-deploy.service"
  systemctl daemon-reload
  if [[ -e $ROOT/etc/systemd/journald.conf.d/dndsheets.conf ]]; then
    rm -f "$ROOT/etc/systemd/journald.conf.d/dndsheets.conf"
    systemctl restart systemd-journald
  fi
  # The old /usr/local/bin/deploy was replaced with the server repo's files above.
  mkdir -p "$(dirname "$SITES")"
  touch "$SITES"
  if [[ -d $ROOT/srv/dndsheets ]] && ! grep -qx dndsheets "$SITES"; then
    echo dndsheets >>"$SITES"
    say "   Added dndsheets to ${SITES#"$ROOT"}"
  fi
}
# ---- END ONE-OFF ---------------------------------------------------------------------------------------------------

# ---- Status ------------------------------------------------------------------------------------------------------

# `deploy` with no name: each project's commit, and whether it is on hold or its newest commit failed.
list_status() {
  if [[ -d $SERVER_DIR/.git ]]; then
    printf '%-12s %s\n' "$SERVER_NAME" "$(git -C "$SERVER_DIR" log -1 --format='%h %s')"
    if [[ -f $SERVER_STATE/failed ]]; then printf '%-12s failed: %s\n' '' "$(cut -c1-7 "$SERVER_STATE/failed")"; fi
  fi
  local name
  for name in $(site_names); do
    set_project "$name"
    if [[ ! -d $DIR/.git ]]; then
      printf '%-12s no clone at %s\n' "$name" "$DIR"
      continue
    fi
    printf '%-12s %s\n' "$name" "$(git_p log -1 --format='%h %s')"
    if [[ -f $STATE/hold ]]; then printf '%-12s on hold at %s: `deploy %s` releases it\n' '' "$(cut -c1-7 "$STATE/hold")" "$name"; fi
    if [[ -f $STATE/failed ]]; then printf '%-12s failed: %s\n' '' "$(cut -c1-7 "$STATE/failed")"; fi
  done
}

# One line, so bash has read the exit before running main: nothing after it is read from a replaced file.
main "$@"; exit $?
