# What every part of the engine uses (host.md H39): the paths, the server's config, the lock, running things as a
# project's account, and installing a set of files as one change. Read by deploy.sh, add-site and cbvps-setup; it only
# defines things. CBVPS_ROOT puts every absolute path under another folder, for the tests.
# shellcheck shell=bash disable=SC2034

ROOT=${CBVPS_ROOT:-}
SERVER_NAME=cbvps
SERVER_DIR=$ROOT/srv/$SERVER_NAME
EDGE_BRANCH=master
CONFIG_DIR=$ROOT/etc/cbvps
HOST_CONF=$CONFIG_DIR/host.conf
SITES=$CONFIG_DIR/sites
PROJECTS_DIR=$CONFIG_DIR/projects
SIGNERS=$CONFIG_DIR/release-signers
BACKUP_ENV=$CONFIG_DIR/backup.env
SETUP_MARK=$CONFIG_DIR/setup-version
LIB_DIR=$ROOT/usr/local/lib/cbvps
ENGINE=$LIB_DIR/deploy.sh
STATE_ROOT=$ROOT/var/lib/cbvps/state
SERVER_STATE=$STATE_ROOT/$SERVER_NAME
STATUS_ROOT=$ROOT/var/lib/cbvps/status
RESTORE_ROOT=$ROOT/var/lib/cbvps/restore
LANDING=$ROOT/var/lib/cbvps/landing
LOG_ROOT=$ROOT/var/log/cbvps
CACHE_ROOT=$ROOT/var/cache/cbvps
LOCK_FILE=$ROOT/run/cbvps-deploy.lock
PORT_RULES=$CONFIG_DIR/ports.nft
CADDYFILE=$ROOT/etc/caddy/Caddyfile
SPOOL=$ROOT/var/spool/cbvps-admin
NAME_PATTERN='^[a-z][a-z0-9-]*$'
COMMIT_PATTERN='^[0-9a-f]{40}$'
RELEASE_PATTERN='^[0-9a-f]{40}-[0-9]+$'
VERSION_PATTERN='^v[0-9]+\.[0-9]+\.[0-9]+$'
HOSTNAME_PATTERN='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
# git@host:owner/repo.git, ssh://, https:// or a folder on this server.
REPO_PATTERN='^([A-Za-z0-9._-]+@[A-Za-z0-9.-]+:|ssh://[A-Za-z0-9]|https://[A-Za-z0-9]|/)[A-Za-z0-9._/:@~+-]+$'
# Raised when a new version needs cbvps-setup run again (H11): new accounts, folders or packages.
SETUP_VERSION=2
# The line in the Caddyfile that puts Caddy's API on a socket only Caddy opens (H7).
CADDY_API=$'\tadmin unix//run/caddy/admin.sock'
FIRST_PORT=3001
HEALTH_TRIES=20
# How long a fetch may take, in seconds: one that hangs would hold up every project after it (H16).
FETCH_TIMEOUT=120
# How long one hook may take (H14). A test can shorten it.
HOOK_TIMEOUT=600
KEEP_RELEASES=5
# The admin page's account: the only owner a request file may have.
ADMIN_ACCOUNT=cbvps-admin
if [[ -n $ROOT ]]; then
  HOOK_TIMEOUT=${CBVPS_TEST_HOOK_TIMEOUT:-$HOOK_TIMEOUT}
  ADMIN_ACCOUNT=${CBVPS_TEST_ADMIN_ACCOUNT:-$ADMIN_ACCOUNT}
fi
# Installed files belong to root; the tests run as whoever runs them.
OWNER=()
if [[ $EUID -eq 0 ]]; then OWNER=(-o root -g root); fi

NAME=$SERVER_NAME

say() { echo "$NAME: $*"; }
warn() { echo "$NAME: $*" >&2; }
refuse() {
  echo "$NAME: $*" >&2
  exit 1
}

# A folder of its own for something short-lived, deleted with remove_path.
temp_dir() { mktemp -d /tmp/cbvps.XXXXXXXX; }

# ---- The config (host.md §2) ---------------------------------------------------------------------------------------

# A KEY=value line's value from text. Config is read, never run: this runs as root.
conf_value() {
  sed -n "s/^$2=//p" <<<"$1" | tail -n 1 | tr -d '\r'
}

HOST_KEYS=(ADMIN_USER DOMAIN CERT_EMAIL ENVIRONMENT CHANNEL ADMIN_ACCESS LANDING_PAGE ALERT_URL HEARTBEAT_URL BACKUP_TARGET CERTS)
for key in "${HOST_KEYS[@]}"; do printf -v "$key" '%s' ''; done
unset key

# Reads a host.conf into variables of the same names and checks each value. Prints what is wrong; returns 1 if anything is.
#   $1 the file
read_host_conf() {
  local text line key
  CONF_BAD=0
  if ! text=$(cat -- "$1" 2>/dev/null); then
    echo "There is no config at ${1#"$ROOT"} (docs/install.md)." >&2
    return 1
  fi
  while IFS= read -r line; do
    line=${line%$'\r'}
    if [[ -z $line || $line == \#* ]]; then continue; fi
    if [[ " ${HOST_KEYS[*]} " != *" ${line%%=*} "* ]]; then bad_conf "\"${line%%=*}\" isn't a setting."; fi
  done <<<"$text"
  for key in "${HOST_KEYS[@]}"; do printf -v "$key" '%s' "$(conf_value "$text" "$key")"; done
  ENVIRONMENT=${ENVIRONMENT:-staging}
  CHANNEL=${CHANNEL:-stable}
  ADMIN_ACCESS=${ADMIN_ACCESS:-web}
  CERTS=${CERTS:-public}
  if [[ -z $LANDING_PAGE ]]; then
    if [[ $ENVIRONMENT == production ]]; then LANDING_PAGE=no; else LANDING_PAGE=yes; fi
  fi
  if [[ $ADMIN_USER == root ]]; then bad_conf 'ADMIN_USER must not be root.'; fi
  check_conf ADMIN_USER '^[a-z_][a-z0-9_-]{0,31}$' 'an account name'
  check_conf DOMAIN "$HOSTNAME_PATTERN" 'a domain, such as example.org'
  check_conf CERT_EMAIL '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$' 'an email address'
  check_conf ENVIRONMENT '^(staging|production)$' 'staging or production'
  check_conf CHANNEL '^(stable|edge|v[0-9]+\.[0-9]+\.[0-9]+)$' 'stable, edge or a version such as v2.0.0'
  check_conf ADMIN_ACCESS '^(web|ssh)$' 'web or ssh'
  check_conf LANDING_PAGE '^(yes|no)$' 'yes or no'
  check_conf CERTS '^(public|internal)$' 'public or internal'
  local url='^(https://[A-Za-z0-9.-]+(:[0-9]+)?(/[^[:space:]]*)?)?$'
  check_conf ALERT_URL "$url" 'an https:// address'
  check_conf HEARTBEAT_URL "$url" 'an https:// address'
  check_conf BACKUP_TARGET '^([A-Za-z0-9/][^[:space:]]*)?$' 'a restic repository, such as s3:https://host/bucket'
  # H37: a production server that can't be restored, or that fails in silence, isn't one.
  if [[ $ENVIRONMENT == production ]]; then
    if [[ -z $BACKUP_TARGET ]]; then bad_conf 'a production server needs BACKUP_TARGET (host.md H37).'; fi
    if [[ -z $ALERT_URL ]]; then bad_conf 'a production server needs ALERT_URL (host.md H37).'; fi
  fi
  return "$CONF_BAD"
}

CONF_BAD=0
bad_conf() {
  echo "host.conf: $*" >&2
  CONF_BAD=1
}
check_conf() {
  if [[ ! ${!1} =~ $2 ]]; then bad_conf "$1 must be $3."; fi
}

# Whether cbvps-setup has run for this version (H11): until then, what needs it stays off.
setup_done() {
  local done_for
  done_for=$(cat "$SETUP_MARK" 2>/dev/null || true)
  [[ $done_for =~ ^[0-9]+$ ]] && ((done_for >= SETUP_VERSION))
}

site_names() {
  if [[ ! -f $SITES ]]; then return 0; fi
  local name
  while read -r name; do
    if [[ -z $name || $name == \#* ]]; then continue; fi
    if [[ ! $name =~ $NAME_PATTERN || $name == "$SERVER_NAME" ]]; then
      echo "Skipping \"$name\" in ${SITES#"$ROOT"}: not a project name." >&2
      continue
    fi
    echo "$name"
  done <"$SITES"
}

is_site() {
  local names
  names=$(site_names 2>/dev/null)
  grep -qx -- "$1" <<<"$names"
}

# ---- One project's paths and settings ------------------------------------------------------------------------------

set_project() {
  NAME=$1
  DIR=$ROOT/srv/$NAME
  REPO_DIR=$DIR/repo
  ENV_FILE=$ROOT/etc/$NAME/env
  DATA=$ROOT/var/lib/$NAME
  STATE=$STATE_ROOT/$NAME
  CACHE=$CACHE_ROOT/$NAME
  PROJECT_CONF=$PROJECTS_DIR/$NAME.conf
}

# The server's settings for the project (H28), checked: they end up in files root installs.
read_project_conf() {
  local text
  if ! text=$(cat -- "$PROJECT_CONF" 2>/dev/null); then refuse "There is no ${PROJECT_CONF#"$ROOT"}. Add the project with add-site (host.md H19)."; fi
  local key
  for key in REPO BRANCH PORT HOSTS PRIVATE_USER PRIVATE_HASH; do printf -v "$key" '%s' "$(conf_value "$text" "$key")"; done
  if [[ ! $REPO =~ $REPO_PATTERN ]]; then refuse "${PROJECT_CONF#"$ROOT"} needs REPO, a git address."; fi
  if [[ ! $BRANCH =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]]; then refuse "${PROJECT_CONF#"$ROOT"} needs BRANCH."; fi
  # Up to 32767: the kernel hands out the ports above that, so one may be taken when the project starts.
  if [[ ! $PORT =~ ^[1-9][0-9]{3,4}$ ]] || ((PORT < 1024 || PORT > 32767)); then refuse "${PROJECT_CONF#"$ROOT"} needs PORT, from 1024 to 32767."; fi
  local other
  for other in $(grep -lx -- "PORT=$PORT" "$PROJECTS_DIR"/*.conf 2>/dev/null || true); do
    if [[ $other != "$PROJECT_CONF" ]]; then refuse "${PROJECT_CONF#"$ROOT"} and ${other#"$ROOT"} both say PORT=$PORT. Give one of them another."; fi
  done
  local host
  for host in $HOSTS; do
    if [[ ! $host =~ $HOSTNAME_PATTERN ]]; then refuse "${PROJECT_CONF#"$ROOT"}: \"$host\" in HOSTS isn't a host name."; fi
  done
  HOSTS=${HOSTS:-$NAME.$DOMAIN}
  if [[ -n $PRIVATE_USER || -n $PRIVATE_HASH ]]; then
    if [[ ! $PRIVATE_USER =~ ^[A-Za-z0-9._-]+$ || ! $PRIVATE_HASH =~ ^\$2[aby]\$[0-9]+\$[A-Za-z0-9./]+$ ]]; then
      refuse "${PROJECT_CONF#"$ROOT"}: PRIVATE_USER and PRIVATE_HASH don't go together as a name and a bcrypt hash. Set them with: cbvps settings $NAME --password <user>"
    fi
  fi
}

# Changes one line of the project's settings file, or adds it. An empty value removes it.
#   $1 the key, $2 the value
set_project_setting() {
  local kept
  mkdir -p "$PROJECTS_DIR"
  chmod 700 "$PROJECTS_DIR"
  kept=$(grep -v "^$1=" "$PROJECT_CONF" 2>/dev/null || true)
  (
    umask 077
    printf '%s' "${kept:+$kept$'\n'}${2:+$1=$2$'\n'}" >"$PROJECT_CONF.new"
  )
  mv -f "$PROJECT_CONF.new" "$PROJECT_CONF"
}

# A setting from an env file, read as with_env reads it: quotes around the value dropped.
env_value() {
  local value
  value=$(sed -n "s/^[[:space:]]*$2=//p" "$1" 2>/dev/null | tail -n 1 | tr -d '\r')
  if [[ $value =~ ^\"(.*)\"$ || $value =~ ^\'(.*)\'$ ]]; then value=${BASH_REMATCH[1]}; fi
  echo "$value"
}

# The values an app.conf's text lets a setting have (H41), with one space between them; nothing when it offers none.
#   $1 the text, $2 the setting
setting_choices() {
  local -a values=()
  read -r -a values <<<"$(conf_value "$1" "CHOICES_$2")"
  echo "${values[*]}"
}

# Whether a project, or cbvps, updates by itself (H33): its switch, or the environment's default.
auto_update() {
  local switch
  switch=$(cat "$STATE_ROOT/$1/auto-update" 2>/dev/null || true)
  if [[ $switch != on && $switch != off ]]; then
    if [[ $ENVIRONMENT == production ]]; then switch=off; else switch=on; fi
  fi
  echo "$switch"
}

# A marker file's line, or nothing when there is no marker.
marker() {
  if [[ -f $1 ]]; then head -n 1 "$1" | tr -d '\r'; fi
}

# ---- Running things as the project ---------------------------------------------------------------------------------

# Runs a command as the project's account, with none of root's environment (setpriv, not sudo: it logs nothing, so the
# timer's checks every minute leave nothing in the journal). HOME is a folder the account can write, for package caches.
# The deploy lock is closed to it (take_lock).
as_account() { as_account_for 300 "$@"; }

# The same, for so many seconds at most. root does the timing: what runs as the account, its app could stop.
as_account_for() {
  local seconds=$1
  shift
  timeout --kill-after=5 "$seconds" setpriv --reuid="$NAME" --regid="$NAME" --init-groups --reset-env -- env HOME="$CACHE" "$@" 9>&-
}

# Git on the project's clone. Its home is root's folder, not the one hooks write to: a config left there could have git
# run a program outside a hook's limits (in_project).
git_p() { as_account env HOME="$DIR" git --git-dir="$REPO_DIR" "$@"; }

# What the kernel must have on the disk before the next step counts on it, after a power cut too.
#   the arguments of sync
on_disk() {
  if [[ -n $ROOT ]]; then return 0; fi
  sync "$@"
}

# What deploy/app.conf or .env.example said in the release that is running, as git had it: a copy only root can write.
# The files in the release itself passed through the project's hooks, which can put a link or a pipe in their place.
#   $1 the project, $2 app.conf or env.example
running_file() {
  local release
  release=$(readlink "$ROOT/srv/$1/current" 2>/dev/null || true)
  release=${release##*/}
  if [[ $release =~ $RELEASE_PATTERN ]]; then cat "$STATE_ROOT/$1/release/$release/$2" 2>/dev/null || true; fi
}

# Sets an owner. Under CBVPS_ROOT the accounts don't exist, so the tests leave owners as they are.
#   $1 owner:group, then the paths
own() {
  if [[ -n $ROOT ]]; then return 0; fi
  chown -h "$@"
}

# ---- One run at a time ---------------------------------------------------------------------------------------------

# The timer leaves quietly when another deploy is running; anything else waits.
take_lock() {
  mkdir -p "$(dirname "$LOCK_FILE")"
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    if [[ ${1:-} == --auto ]]; then exit 0; fi
    echo "Waiting for the deploy that is running to finish."
    flock 9
  fi
  # The engine's own processes inherit the lock through file descriptor 9. Git and the hooks don't: one that left
  # something running in the background would hold it, and stop every deploy, until that ended.
  export CBVPS_LOCK_HELD=1
  # Every running marker is written under the lock, so one still there now was left by a run that was killed.
  local left
  for left in "$STATUS_ROOT"/*/running; do
    if [[ -e $left ]]; then remove_path "$left"; fi
  done
}

# Stopped by systemd (a timeout, a shutdown) or by Ctrl+C: leave with a failing status, so the exit traps put things
# back. Without these, bash runs the exit trap with the status of the last command that ended, which is a success.
leave_on_signals() {
  trap 'exit 143' TERM
  trap 'exit 130' INT
  trap 'exit 129' HUP
}

# For the exit traps: another signal doesn't stop them halfway. `:` and not '', which every child would inherit.
keep_going() { trap : TERM INT HUP; }

# ---- Installing a set of files as one change -----------------------------------------------------------------------

# begin_install, then install_one and remove_one for each file, then finish_install, which checks Caddy's config and
# reloads what changed. Until keep_install, restore_install puts every file back as it was. What it needs for that is
# on disk ($SAVED), so it works after a power cut too.
SAVED= CHANGED=()

#   $1 the folder to keep the replaced files in
begin_install() {
  SAVED=$1
  remove_path "$SAVED"
  mkdir -p "$SAVED/files"
  : >"$SAVED/changed"
  CHANGED=()
}

save_one() {
  if [[ -e $ROOT/$1 ]]; then
    mkdir -p "$(dirname "$SAVED/files/$1")"
    cp -p "$ROOT/$1" "$SAVED/files/$1"
    on_disk "$SAVED/files/$1"
  fi
  echo "$1" >>"$SAVED/changed"
  on_disk "$SAVED/changed"
  CHANGED+=("$1")
}

# Installs one file when it differs, through a new file and a rename, so a script that is replaced while it runs keeps
# reading its old copy. $1 the source, $2 its path from /, $3 the mode, $4 the group that may read it, for a file not
# everyone may.
install_one() {
  if cmp -s "$1" "$ROOT/$2" && [[ $(stat -c %a "$ROOT/$2") == "$3" ]]; then return 0; fi
  save_one "$2"
  mkdir -p "$(dirname "$ROOT/$2")"
  install -m "$3" "${OWNER[@]}" "$1" "$ROOT/$2.cbvps-new"
  if [[ -n ${4:-} ]]; then own "root:$4" "$ROOT/$2.cbvps-new"; fi
  on_disk "$ROOT/$2.cbvps-new"
  mv -f "$ROOT/$2.cbvps-new" "$ROOT/$2"
  echo "   Installed /$2"
}

remove_one() {
  if [[ ! -e $ROOT/$1 ]]; then return 0; fi
  save_one "$1"
  if [[ $1 == etc/systemd/system/* ]]; then systemctl disable --now --quiet "${1##*/}" || true; fi
  remove_path "$ROOT/$1"
  echo "   Removed /$1"
}

finish_install() {
  if printf '%s\n' "${CHANGED[@]}" | grep '^etc/caddy/' >/dev/null && ! caddy_valid; then
    warn "The new Caddy config doesn't validate, so every file goes back as it was."
    return 1
  fi
  reload_for "${CHANGED[@]}" || return 1
  enable_units "${CHANGED[@]}"
}

keep_install() {
  if [[ -n $SAVED ]]; then remove_path "$SAVED"; fi
  SAVED= CHANGED=()
}

restore_install() {
  if [[ -z $SAVED || ! -d $SAVED ]]; then return 0; fi
  local rel
  mapfile -t CHANGED <"$SAVED/changed"
  for rel in "${CHANGED[@]}"; do
    if [[ -e $SAVED/files/$rel ]]; then
      mkdir -p "$(dirname "$ROOT/$rel")"
      cp -p "$SAVED/files/$rel" "$ROOT/$rel.cbvps-new" && mv -f "$ROOT/$rel.cbvps-new" "$ROOT/$rel"
    else
      if [[ $rel == etc/systemd/system/* ]]; then systemctl disable --now --quiet "${rel##*/}" || true; fi
      remove_path "$ROOT/$rel"
    fi
  done
  reload_for "${CHANGED[@]}" || true
  enable_units "${CHANGED[@]}" || true
  keep_install
}

# Units that say when they start (an [Install] section) are turned on. Timers and paths start now, again if they were
# running, so a new schedule counts; services start when they are next restarted.
enable_units() {
  local rel unit
  for rel in "$@"; do
    if [[ $rel != etc/systemd/system/* || ! -f $ROOT/$rel ]] || ! grep -q '^\[Install\]' "$ROOT/$rel"; then continue; fi
    unit=${rel##*/}
    if ! unit_wanted "$unit"; then continue; fi
    systemctl enable --quiet "$unit" || return 1
    if [[ $unit != *.service ]]; then systemctl restart "$unit" || return 1; fi
  done
}

# cbvps's own units that wait for something: setup's accounts (H11), or a setting in host.conf.
unit_wanted() {
  case $1 in
    cbvps-admin-web.*) [[ $ADMIN_ACCESS == web ]] && setup_done ;;
    cbvps-admin*) getent passwd "$ADMIN_ACCOUNT" >/dev/null 2>&1 ;;
    cbvps-monitor.* | cbvps-ports.*) setup_done ;;
    cbvps-backup.*) [[ -n $BACKUP_TARGET ]] && setup_done ;;
    *) return 0 ;;
  esac
}

caddy_valid() {
  if caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then return 0; fi
  caddy validate --config "$CADDYFILE" --adapter caddyfile >&2 || true
  return 1
}

# Reloads Caddy. A reload goes through its API, at the address the new file names, so when that address changes only a
# restart works.
reload_caddy() {
  local wanted= has=
  if grep -qxF -- "$CADDY_API" "$CADDYFILE"; then wanted=1; fi
  if [[ -e $ROOT/run/caddy/admin.sock ]]; then has=1; fi
  if [[ $wanted == "$has" ]]; then systemctl reload-or-restart caddy; else systemctl restart caddy; fi
}

# Reloads what the changed files need: systemd for units, Caddy for its files, journald for its settings.
reload_for() {
  local list
  list=$(printf '%s\n' "$@")
  if grep -q '^etc/systemd/system/' <<<"$list"; then systemctl daemon-reload || return 1; fi
  if grep -q '^etc/caddy/' <<<"$list"; then reload_caddy || return 1; fi
  if grep -q '^etc/systemd/journald.conf.d/' <<<"$list"; then systemctl restart systemd-journald || return 1; fi
}
