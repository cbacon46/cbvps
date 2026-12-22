# Moving a v1 server over (docs/install.md §5). In v1 the config was in this repo, a project's port and branch were in
# its deploy/site.conf, its code ran straight from a clone at /srv/<name>, and its markers were in /var/lib/<name>/deploy.
# A v1 project keeps running untouched until a commit with a deploy/app.conf arrives; that deploy moves it over.
# shellcheck shell=bash disable=SC2034,SC2154

# A v1 project's code is a clone in the project's folder itself.
legacy_here() { [[ -d $DIR/.git ]]; }
# --git-dir, not -C: git refuses a folder of another owner, and /srv/<name> becomes root's (adopt_legacy).
legacy_git() { as_account git --git-dir="$DIR/.git" "$@"; }
legacy_commit() { legacy_git rev-parse HEAD 2>/dev/null || true; }
legacy_value() { conf_value "$(legacy_git show HEAD:deploy/site.conf 2>/dev/null || true)" "$1"; }

# Once per project: writes its settings file from what v1 knew, and copies its markers. Changes nothing that runs.
adopt_legacy() {
  if [[ -f $STATE/adopted ]]; then return 0; fi
  local entry
  for entry in repo releases current before-releases; do
    if [[ -e $DIR/$entry || -L $DIR/$entry ]]; then
      cannot "Its code has a \"$entry\" at the top, where cbvps now keeps its own. Rename it in the repo before moving over (docs/install.md §5)."
    fi
  done
  if [[ ! -f $PROJECT_CONF ]]; then
    local site=$ROOT/etc/caddy/sites/$NAME.caddy url branch port host user= hash=
    url=$(legacy_git config remote.origin.url || true)
    branch=$(legacy_value BRANCH)
    port=$(legacy_value PORT)
    # The password and the host name were in the Caddy site the project shipped. A site that has a password, but not in
    # the form v1 documented, isn't moved over without one.
    if [[ -f $site ]]; then
      read -r user hash < <(sed -nE 's/^[[:space:]]*import private "?([^" ]+)"? "?([^" ]+)"?.*$/\1 \2/p' "$site" | head -n 1) || true
      if [[ -z $hash ]] && grep -qE '^[[:space:]]*(import private|basic_?auth)' "$site"; then
        cannot "/etc/caddy/sites/$NAME.caddy asks for a password in a form cbvps can't read. Write ${PROJECT_CONF#"$ROOT"} by hand (docs/install.md §5)."
      fi
      host=$(sed -nE 's/^([a-z0-9][a-z0-9.-]*\.[a-z]+)[ ,{].*$/\1/p' "$site" | head -n 1)
    fi
    if [[ ${host:-} == "$NAME.$DOMAIN" ]]; then host=; fi
    mkdir -p "$PROJECTS_DIR"
    chmod 700 "$PROJECTS_DIR"
    (
      umask 077
      printf '%s\n' "REPO=$url" "BRANCH=${branch:-master}" "PORT=${port:-$(next_port)}" "HOSTS=${host:-}" \
        "PRIVATE_USER=$user" "PRIVATE_HASH=$hash" >"$PROJECT_CONF"
    )
  fi
  # The project's account could write to the old markers' folder, so only values of the right form are taken.
  local old=$DATA/deploy value rel
  for entry in hold failed; do
    value=$(marker "$old/$entry")
    if [[ $value =~ $COMMIT_PATTERN ]]; then echo "$value" >"$STATE/$entry"; fi
  done
  if [[ -f $old/parked ]]; then date -u +%Y-%m-%dT%H:%M:%SZ >"$STATE/parked"; fi
  if [[ -f $old/installed ]]; then
    while IFS= read -r rel; do
      if own_file "$rel" && ! anothers_file "$rel"; then echo "$rel"; fi
    done <"$old/installed" >"$STATE/installed"
  fi
  date -u +%Y-%m-%dT%H:%M:%SZ >"$STATE/adopted"
}

# Whether a file is named for a longer-named project: with projects shop and shop-api, shop-api.service is shop-api's.
anothers_file() {
  local stem=${1##*/} other
  stem=${stem%.*}
  for other in $(site_names 2>/dev/null); do
    if [[ $other == "$NAME"-* && ($stem == "$other" || $stem == "$other"-*) ]]; then return 0; fi
  done
  return 1
}

# After a v1 project's first release is up: its old code goes aside, and is deleted by hand.
retire_legacy() {
  if ! legacy_here; then return 0; fi
  local old=$DIR/before-releases entry
  mkdir -p "$old"
  chmod 700 "$old"
  while IFS= read -r -d '' entry; do
    case ${entry##*/} in
      repo | releases | current | before-releases | .git) continue ;;
    esac
    mv -f -- "$entry" "$old/"
  done < <(find "$DIR" -mindepth 1 -maxdepth 1 -print0)
  # Last: until it has moved, this is still a v1 project, and the next run carries on.
  mv -- "$DIR/.git" "$old/"
  say "Moved over to releases. Its old code is in ${old#"$ROOT"}; delete it once you don't miss it."
}

# Every port a project has, listening or not, or something listens on. One per line.
taken_ports() {
  local taken name
  taken=$(sed -n 's/^PORT=//p' "$PROJECTS_DIR"/*.conf 2>/dev/null || true)
  # v1 projects that aren't moved over yet.
  for name in $(site_names 2>/dev/null); do
    if [[ -f $ROOT/srv/$name/deploy/site.conf ]]; then
      taken+=$'\n'$(conf_value "$(cat "$ROOT/srv/$name/deploy/site.conf")" PORT)
    fi
  done
  taken+=$'\n'$(ss -Hltn 2>/dev/null | awk '{ sub(/.*:/, "", $4); print $4 }' || true)
  echo "$taken"
}

# The lowest port from FIRST_PORT that is free.
next_port() {
  local taken port=$FIRST_PORT
  taken=$(taken_ports)
  while grep -qx "$port" <<<"$taken"; do port=$((port + 1)); done
  echo "$port"
}

# The config a v1 server had in this repo, from the last commit that had it. It followed master, so it stays on edge.
adopt_host_conf() {
  local commit text
  commit=$(git -C "$SERVER_DIR" log -1 --format=%H --diff-filter=D -- host/host.conf 2>/dev/null || true)
  if [[ -z $commit ]] || ! text=$(git -C "$SERVER_DIR" show "$commit^:host/host.conf" 2>/dev/null); then return 1; fi
  mkdir -p "$CONFIG_DIR"
  (
    umask 077
    {
      echo '# This server (docs/host.md §2). Moved here from the cbvps repo; host/host.conf.example explains every setting.'
      grep -E '^(ADMIN_USER|DOMAIN|CERT_EMAIL)=' <<<"$text" | tr -d '\r'
      printf '%s\n' ENVIRONMENT=staging CHANNEL=edge
    } >"$HOST_CONF.new"
  )
  mv -f "$HOST_CONF.new" "$HOST_CONF"
  say "Moved this server's config to ${HOST_CONF#"$ROOT"}. Run sudo cbvps-setup once, to finish moving to this version."
}
