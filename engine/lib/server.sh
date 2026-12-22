# cbvps itself (host.md H12, H31): fetching and installing its own versions, and the files written from host.conf.
# shellcheck shell=bash disable=SC2034,SC2154

SERVER_COPY= SERVER_PUT_BACK= SERVER_TARGET= SERVER_VERSION=

# `deploy cbvps [<version> | --check | --install | --auto-update on|off]`: then the projects, as the timer does.
server_manual() {
  case ${1:-} in
    '') ;;
    --check)
      server_step check
      return
      ;;
    --auto-update)
      if [[ $# -ne 2 || ! $2 =~ ^(on|off)$ ]]; then usage; fi
      take_lock
      set_auto_update "$SERVER_NAME" "$2"
      return
      ;;
    # What cbvps-setup runs: installs the version that is checked out, without fetching.
    --install)
      take_lock
      bash "$SELF" --server-step install
      run_projects
      return
      ;;
    v*)
      if [[ ! $1 =~ $VERSION_PATTERN ]]; then refuse "\"$1\" isn't a version, such as v2.0.0."; fi
      ;;
    --restart | --park | --remove) refuse 'cbvps itself has no service to restart, park or remove. To take it off the server: cbvps uninstall' ;;
    *) refuse "cbvps goes to a version (v2.0.0), or to its channel's newest: $CHANNEL." ;;
  esac
  take_lock
  bash "$SELF" --server-step manual "${1:-}"
  run_projects
}

git_s() { git -C "$SERVER_DIR" "$@"; }

# What is installed: the version whose signature was checked, or on edge v2.0.0-5-g1a2b3c4, five commits after one. Not
# git's word alone: a commit can have other tags than the one that was checked.
installed_version() {
  if [[ -s $SERVER_STATE/version ]]; then
    marker "$SERVER_STATE/version"
    return
  fi
  git_s describe --tags --match 'v[0-9]*' --always HEAD 2>/dev/null || true
}

# The newer version the last check found (find_target), for the status folder.
offered_version() { marker "$SERVER_STATE/offered"; }

# Whether a tag is a version signed by one of this server's signers (H31). The name is in what was signed, so a tag
# that points at an older version's signature is refused.
version_signed() {
  local ref=refs/tags/$1 named
  if [[ ! -s $SIGNERS || $(git_s cat-file -t "$ref" 2>/dev/null) != tag ]]; then return 1; fi
  named=$(git_s cat-file tag "$ref" | sed '/^$/q' | sed -n 's/^tag //p')
  if [[ $named != "$1" ]]; then return 1; fi
  git_s -c gpg.ssh.program=ssh-keygen -c gpg.ssh.allowedSignersFile="$SIGNERS" -c gpg.minTrustLevel=fully verify-tag "$ref" >/dev/null 2>&1
}

# Sets SERVER_TARGET to the commit to go to, and SERVER_VERSION to its version when it has one. Empty: nothing to do.
#   $1 auto, manual or check; $2 a version, asked for by hand
find_target() {
  local mode=$1 wanted=${2:-} tag newest= head
  SERVER_TARGET= SERVER_VERSION=
  head=$(git_s rev-parse HEAD)
  if [[ -z $wanted && $CHANNEL == edge ]]; then
    SERVER_TARGET=$(git_s rev-parse "refs/remotes/origin/$EDGE_BRANCH")
  else
    if [[ -z $wanted && $CHANNEL != stable ]]; then wanted=$CHANNEL; fi
    if [[ -n $wanted ]]; then
      if ! git_s rev-parse --verify --quiet "refs/tags/$wanted^{commit}" >/dev/null; then refuse "There is no version $wanted."; fi
      # On edge everything is taken unsigned anyway.
      if [[ $CHANNEL != edge ]] && ! version_signed "$wanted"; then
        refuse "$wanted isn't signed by anyone in ${SIGNERS#"$ROOT"}, so it isn't installed (host.md H31)."
      fi
      newest=$wanted
    else
      while read -r tag; do
        if [[ $tag =~ $VERSION_PATTERN ]] && version_signed "$tag"; then
          newest=$tag
          break
        fi
      done < <(git_s tag --list 'v*' --sort=-version:refname | head -n 50)
    fi
    if [[ -n $newest ]]; then
      SERVER_TARGET=$(git_s rev-parse "refs/tags/$newest^{commit}")
      SERVER_VERSION=$newest
      # Following a channel never goes back: what is installed may be newer than the newest release.
      if [[ -z ${2:-} ]] && git_s merge-base --is-ancestor "$SERVER_TARGET" HEAD; then SERVER_TARGET= SERVER_VERSION=; fi
      if [[ -z ${2:-} && -n $SERVER_VERSION ]] && ! newer_version "$SERVER_VERSION" "$(marker "$SERVER_STATE/version")"; then
        SERVER_TARGET= SERVER_VERSION=
      fi
    fi
  fi
  if [[ $SERVER_TARGET == "$head" && $mode != manual ]]; then SERVER_TARGET=; fi
}

# Whether version $1 is newer than $2 (empty: anything is).
newer_version() {
  [[ -z $2 ]] || [[ $1 != "$2" && $(printf '%s\n' "$1" "$2" | sort -V | tail -n 1) == "$1" ]]
}

# Installs a version of cbvps: when there is a newer one (or always, by hand). A failure keeps what was installed. Runs
# as its own process, so its exit trap is its own.
#   $1 auto, manual, install (what is checked out) or check (which changes nothing); $2 a version, for manual
server_step() {
  local mode=$1 wanted=${2:-} previous
  NAME=$SERVER_NAME
  if [[ ! -d $SERVER_DIR/.git ]]; then
    if [[ $mode == auto ]]; then return 0; fi
    refuse "There is no copy of cbvps at ${SERVER_DIR#"$ROOT"} (docs/install.md)."
  fi
  if [[ $mode != check ]]; then
    mkdir -p "$SERVER_STATE"
    chmod 700 "$STATE_ROOT" "$SERVER_STATE"
    trap server_on_exit EXIT
    # A lock of git's: an old one was left by a git that was killed. A new one may be held, so the timer waits.
    local left
    for left in index HEAD config packed-refs; do
      left=$SERVER_DIR/.git/$left.lock
      if [[ ! -e $left ]]; then continue; fi
      if [[ -z $(find "$left" -mmin +2) ]]; then
        if [[ $mode == auto ]]; then return 0; fi
        refuse "Another git is at work in ${SERVER_DIR#"$ROOT"}, or was cut off just now. Try again in a few minutes."
      fi
      remove_path "$left"
    done
    server_settle
  fi
  previous=$(git_s rev-parse HEAD)
  if [[ $mode == install ]]; then
    SERVER_TARGET=$previous
    SERVER_VERSION=$(git_s tag --points-at HEAD --list 'v*' --sort=-version:refname | grep -E "$VERSION_PATTERN" | head -n 1 || true)
  else
    timeout "$FETCH_TIMEOUT" git -C "$SERVER_DIR" fetch --quiet origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*' 9>&-
    find_target "$mode" "$wanted"
  fi
  if [[ $mode == check ]]; then
    if [[ -z $SERVER_TARGET ]]; then
      echo "$(installed_version) is the newest on the $CHANNEL channel."
      return 0
    fi
    echo "$(installed_version) -> ${SERVER_VERSION:-${SERVER_TARGET:0:7}}"
    git_s log --format='  %h %s' "$previous..$SERVER_TARGET" -- | head -n 30
    return 0
  fi
  if [[ -n $SERVER_VERSION && $SERVER_TARGET != "$previous" && -z $wanted ]]; then
    echo "$SERVER_VERSION" >"$SERVER_STATE/offered"
  elif [[ -f $SERVER_STATE/offered ]]; then
    remove_path "$SERVER_STATE/offered"
  fi
  if [[ $mode == auto ]]; then
    if [[ -z $SERVER_TARGET || $(auto_update "$NAME") == off || -f $SERVER_STATE/hold ]]; then return 0; fi
    if [[ $SERVER_TARGET == "$(marker "$SERVER_STATE/failed")" ]]; then return 0; fi
  elif [[ -z $SERVER_TARGET ]]; then
    # Asked for without a version, so a hold ends (H18), though there is nothing newer yet.
    if [[ $mode == manual && -z $wanted && -f $SERVER_STATE/hold ]]; then remove_path "$SERVER_STATE/hold"; fi
    say "$(installed_version) is the newest on the $CHANNEL channel."
    return 0
  fi
  begin_action deploy "$previous" "$SERVER_TARGET"
  say "Installing ${SERVER_VERSION:-${SERVER_TARGET:0:7} $(git_s log -1 --format=%s "$SERVER_TARGET")}."
  STEP=checkout
  SERVER_COPY=$(temp_dir)
  chmod 755 "$SERVER_COPY"
  git_s archive --format=tar "$SERVER_TARGET" | tar -x -C "$SERVER_COPY"
  STEP='test'
  # Its tests ran in CI (H31). Here: that it can run on this server, with this server's config, before anything changes.
  if ! bash "$SERVER_COPY/engine/deploy.sh" --self-check; then refuse "The new version doesn't work on this server. Nothing changed."; fi
  STEP=files
  install_version "$previous"
  STEP=health
  if ! bash "$ENGINE" --self-check >/dev/null; then refuse 'The new engine doesn'\''t work once installed.'; fi
  SERVER_PUT_BACK=
  remove_path "$SERVER_STATE/pending"
  keep_install
  if [[ -n $SERVER_VERSION ]]; then
    echo "$SERVER_VERSION" >"$SERVER_STATE/version"
  elif [[ -f $SERVER_STATE/version ]]; then
    remove_path "$SERVER_STATE/version"
  fi
  local old
  local -a over=(failed offered hold)
  # Setup installs what is there already: a version gone back to by hand stays held.
  if [[ $mode == install ]]; then over=(failed); fi
  for old in "${over[@]}"; do
    if [[ -f $SERVER_STATE/$old ]]; then remove_path "$SERVER_STATE/$old"; fi
  done
  # A version asked for by hand stays until `deploy cbvps` runs without one, as a project's rollback does (H18).
  if [[ -n $wanted ]]; then
    echo "$SERVER_TARGET" >"$SERVER_STATE/hold"
    say "Staying on $wanted until \`deploy cbvps\` runs without a version."
  fi
  restart_admin "$previous"
  say "Installed $(installed_version)."
  if ! setup_wanted_by "$SERVER_COPY"; then say 'This version needs setup run again: sudo cbvps-setup'; fi
}

# Checks the version out and installs the files its engine/files lists, removing those the last one listed and it
# doesn't. The checkout itself is in place: the admin page and the monitor run from it.
#   $1 the commit that is installed
install_version() {
  local source destination mode rel
  local -a new=() old=()
  begin_install "$SERVER_STATE/replaced"
  echo "$1" >"$SERVER_STATE/pending.new"
  on_disk "$SERVER_STATE/pending.new"
  mv -f "$SERVER_STATE/pending.new" "$SERVER_STATE/pending"
  SERVER_PUT_BACK=$1
  mapfile -t old < <(git_s show "$1:engine/files" 2>/dev/null | listed_files | cut -d' ' -f2)
  git_s checkout --quiet --force --detach "$SERVER_TARGET"
  while read -r source destination mode; do
    install_one "$SERVER_COPY/$source" "$destination" "$mode"
    new+=("$destination")
  done < <(listed_files <"$SERVER_COPY/engine/files")
  for rel in "${old[@]}"; do
    # What v1 copied and this version writes itself stays (render_server).
    if [[ -z $rel || $rel == etc/caddy/* ]] || printf '%s\n' "${new[@]}" | grep -xF -- "$rel" >/dev/null; then continue; fi
    remove_one "$rel"
  done
  finish_install || exit 1
}

# engine/files without its comments: "<source> <destination> <mode>" lines.
listed_files() { tr -d '\r' | grep -E '^[A-Za-z0-9._/-]+ [A-Za-z0-9._/-]+ [0-7]{3}$' || true; }

# Whether setup has run for the version in folder $1.
setup_wanted_by() {
  local wanted done_for
  wanted=$(sed -n 's/^SETUP_VERSION=//p' "$1/engine/lib/common.sh")
  done_for=$(marker "$SETUP_MARK")
  ((${done_for:-0} >= ${wanted:-0}))
}

# The admin page runs from the checkout, so it is started again when its code changed. Deploys never depend on it.
#   $1 the commit before
restart_admin() {
  if [[ -z $(git_s diff --name-only "$1" HEAD -- admin/ engine/cbvps-admin.service engine/cbvps-admin-web.service 2>/dev/null) ]]; then
    return 0
  fi
  local unit
  for unit in cbvps-admin.service cbvps-admin-web.service; do
    if [[ -f $ROOT/etc/systemd/system/$unit ]] && unit_wanted "$unit"; then
      systemctl restart "$unit" || warn "Restarting $unit failed; deploys carry on without it. See: journalctl -u $unit"
    fi
  done
}

# An upgrade that was cut off is undone, and tried again.
server_settle() {
  if [[ ! -f $SERVER_STATE/pending ]]; then return 0; fi
  warn 'The last upgrade was cut off; putting everything back first.'
  SAVED=$SERVER_STATE/replaced
  restore_install
  local to
  to=$(marker "$SERVER_STATE/pending")
  if [[ $to =~ $COMMIT_PATTERN ]]; then git_s checkout --quiet --force --detach "$to"; fi
  remove_path "$SERVER_STATE/pending"
}

server_on_exit() {
  local status=$?
  trap - EXIT
  keep_going
  set +e
  if [[ -n $SERVER_COPY ]]; then remove_path "$SERVER_COPY"; fi
  if [[ $status -ne 0 && -n $ACTION ]]; then
    if [[ -n $SERVER_PUT_BACK ]]; then
      restore_install
      git_s checkout --quiet --force --detach "$SERVER_PUT_BACK"
      remove_path "$SERVER_STATE/pending"
      warn "Back on $(installed_version), with the files that were installed."
    fi
    echo "$SERVER_TARGET" >"$SERVER_STATE/failed"
  fi
  end_action "$status"
  exit "$status"
}

# --self-check: whether this copy of the engine can run here. Reads and renders everything, and changes nothing.
self_check() {
  local file out
  for file in "$(dirname "$SELF")"/lib/*.sh "$SELF"; do bash -n "$file"; done
  if [[ -f $HOST_CONF ]] && ! read_host_conf "$HOST_CONF"; then return 1; fi
  if [[ ! -f $HOST_CONF ]]; then DOMAIN=example.org CERT_EMAIL=me@example.org ENVIRONMENT=staging CERTS=public LANDING_PAGE=yes ADMIN_ACCESS=web; fi
  out=$(temp_dir)
  render_server "$out"
  set_project example
  PORT=$FIRST_PORT HOSTS=example.$DOMAIN PRIVATE_USER= PRIVATE_HASH=
  read_app_conf $'NAME=example\nSTART=node Server.js'
  render_project "$out"
  # A copy of the config that imports only what was just rendered.
  sed -i "s|^import /etc/caddy/sites/|import $out/etc/caddy/sites/|" "$out/etc/caddy/Caddyfile"
  CADDYFILE=$out/etc/caddy/Caddyfile
  if ! caddy_valid; then
    remove_path "$out"
    return 1
  fi
  remove_path "$out"
  echo 'The engine works on this server.'
}

# ---- What host.conf says -------------------------------------------------------------------------------------------

# --refresh, on every pass: the Caddyfile, the server's own sites, the plain page, and which of cbvps's units are on.
refresh_server() {
  NAME=$SERVER_NAME
  mkdir -p "$SERVER_STATE"
  update_plain_page
  install_server_files etc/caddy/Caddyfile etc/caddy/sites/cbvps.caddy etc/caddy/sites/cbvps-admin.caddy
  update_ports
  switch_units
}

# Whether the last install_server_files put everything back.
NOT_INSTALLED=

# Writes the server's own files that differ, as one change, and takes away those that aren't wanted.
#   the files, from /
install_server_files() {
  local out rel
  NOT_INSTALLED=
  out=$(temp_dir)
  render_server "$out"
  begin_install "$SERVER_STATE/rendered"
  for rel in "$@"; do
    if [[ ! -f $out/$rel ]]; then
      remove_one "$rel"
    elif grep -q $'^\timport private ' "$out/$rel"; then
      # The default site's password, as in its own site file (install_rendered).
      install_one "$out/$rel" "$rel" 640 caddy
    else
      install_one "$out/$rel" "$rel" 644
    fi
  done
  remove_path "$out"
  if finish_install; then
    keep_install
  else
    restore_install
    NOT_INSTALLED=1
  fi
}

# Writes the rules for the projects' ports and loads them, when a project came, went or got another port (H40).
update_ports() {
  local rules unit=cbvps-ports.service
  rules=$(render_ports)
  if [[ -f $PORT_RULES && $(cat "$PORT_RULES") == "$rules" ]]; then return 0; fi
  echo "$rules" >"$PORT_RULES.new"
  mv -f "$PORT_RULES.new" "$PORT_RULES"
  if [[ -f $ROOT/etc/systemd/system/$unit ]] && unit_wanted "$unit"; then
    systemctl reload-or-restart "$unit" || warn "Loading the rules for the projects' ports failed. See: systemctl status $unit"
  fi
}

# Turns cbvps's units on or off when what they wait for changed: setup, or a setting.
switch_units() {
  local unit wanted='' rel
  local -a units=()
  mapfile -t units < <(server_units)
  for unit in "${units[@]}"; do
    rel=etc/systemd/system/$unit
    if [[ ! -f $ROOT/$rel ]] || ! grep -q '^\[Install\]' "$ROOT/$rel"; then continue; fi
    if unit_wanted "$unit"; then wanted+="$unit on"$'\n'; else wanted+="$unit off"$'\n'; fi
  done
  if [[ -f $SERVER_STATE/units && $wanted == "$(cat "$SERVER_STATE/units")"$'\n' ]]; then return 0; fi
  while read -r unit rel; do
    if [[ $rel == on ]]; then
      systemctl enable --now --quiet "$unit" || warn "Turning $unit on failed. See: systemctl status $unit"
    elif [[ $rel == off ]]; then
      systemctl disable --now --quiet "$unit" || true
    fi
  done <<<"$wanted"
  printf '%s' "$wanted" >"$SERVER_STATE/units"
}

# ---- The bare domain (H42) -----------------------------------------------------------------------------------------

# The project chosen for it, up or not.
default_site() {
  local name
  name=$(marker "$SERVER_STATE/default-site")
  if [[ $name =~ $NAME_PATTERN ]] && is_site "$name"; then echo "$name"; fi
}

# The project that has it, or its www, among its own host names (H28), as its last deploy installed them.
domain_owner() {
  local name hosts
  for name in $(site_names 2>/dev/null); do
    # The address lines: "shop.org {", or "www.shop.org, shop.net {".
    hosts=$(sed -n 's/^\([a-z0-9][a-z0-9., -]*\) {$/\1/p' "$ROOT/etc/caddy/sites/$name.caddy" 2>/dev/null | tr -d ' ' | tr ',' '\n' || true)
    if grep -xF -e "$DOMAIN" -e "www.$DOMAIN" <<<"$hosts" >/dev/null; then
      echo "$name"
      return 0
    fi
  done
}

# The project it shows now. Nothing when that is the plain page, or nothing at all.
domain_site() {
  local name
  name=$(domain_owner)
  if [[ -z $name ]]; then
    name=$(default_site)
    if [[ -n $name && -z $(installed_site "$name") ]]; then name=; fi
  fi
  echo "$name"
}

# Whether cbvps serves it: not when a project has it as its own, nor when nothing was asked for (LANDING_PAGE=no).
serves_domain() {
  if [[ -n $(domain_owner) ]]; then return 1; fi
  [[ $LANDING_PAGE == yes || -n $(default_site) ]]
}

# --default-site <name> | --none, by hand or from the admin page.
set_default_site() {
  NAME=$SERVER_NAME
  local wanted=${1:-} before owner file=$SERVER_STATE/default-site
  if [[ $# -ne 1 || ($wanted != --none && $wanted == -*) || -z $wanted ]]; then refuse 'Usage: cbvps default-site <name> | --none'; fi
  if [[ $wanted != --none ]] && ! is_site "$wanted"; then refuse "That isn't a project on this server. Projects: $(site_names | tr '\n' ' ')"; fi
  take_lock
  if [[ $wanted != --none ]]; then
    owner=$(domain_owner)
    if [[ -n $owner ]]; then refuse "$DOMAIN is one of $owner's own host names, so it shows $owner. See: cbvps settings $owner"; fi
    if [[ -z $(installed_site "$wanted") ]]; then refuse "$wanted isn't up, so it can't be the default site. Deploy it first: deploy $wanted"; fi
  fi
  mkdir -p "$SERVER_STATE"
  chmod 700 "$STATE_ROOT" "$SERVER_STATE"
  before=$(marker "$file")
  keep_default_site "${wanted#--none}"
  if ! bash "$SELF" --domain; then
    keep_default_site "$before"
    refuse 'Nothing was changed.'
  fi
  write_status || warn "Writing the status folder failed."
  if [[ $wanted == --none ]]; then say "There is no default site now."; else say "$DOMAIN shows $wanted now."; fi
}

#   $1 the project, or nothing for none
keep_default_site() {
  local file=$SERVER_STATE/default-site
  if [[ -z $1 ]]; then
    remove_path "$file"
  else
    echo "$1" >"$file.new"
    mv -f "$file.new" "$file"
  fi
}

# After a deploy, parking or removal of the project in NAME: what the bare domain shows, when that is this project.
follow_default_site() {
  if [[ $(default_site) != "$NAME" ]]; then return 0; fi
  bash "$SELF" --domain || warn "Updating what $DOMAIN shows failed; the timer tries again within a minute."
}

# --domain: only the bare domain's part of --refresh.
refresh_domain() {
  NAME=$SERVER_NAME
  mkdir -p "$SERVER_STATE"
  update_plain_page
  install_server_files etc/caddy/sites/cbvps.caddy
  if [[ -n $NOT_INSTALLED ]]; then exit 1; fi
}

# Writes the plain page and copies its files, when anything differs.
update_plain_page() {
  if [[ ! -d $SERVER_DIR/public ]] || ! serves_domain; then return 0; fi
  local out
  out=$(temp_dir)
  cp -R "$SERVER_DIR/public/." "$out/"
  render_plain_page >"$out/Index.html"
  # Caddy looks for index.html.
  mv "$out/Index.html" "$out/index.html"
  if ! diff -rq "$out" "$LANDING" >/dev/null 2>&1; then
    if [[ -d $LANDING ]]; then remove_path "$LANDING"; fi
    chmod -R a+rX "$out"
    mkdir -p "$(dirname "$LANDING")"
    cp -R "$out" "$LANDING"
    chmod 755 "$LANDING"
  fi
  remove_path "$out"
}
