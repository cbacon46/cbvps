# The only place the engine deletes anything. It runs as root, so a path is checked first: it must be spelled out in
# full, hold no "..", and lie inside a folder that is cbvps's own, never be such a folder itself. Anything else stops the
# script. (Temporary folders are mktemp's.)
# shellcheck shell=bash

# Deletes a file or a folder with everything in it. A path that isn't there is fine; a link is removed, not followed.
#   $1 the path
remove_path() {
  local path=${1:?remove_path needs a path}
  if ! may_remove "$path"; then
    echo "Refusing to delete \"$path\": it isn't one of cbvps's own." >&2
    exit 1
  fi
  rm -rf -- "${path:?}"
}

# Whether the engine may delete a path. Only decides, and deletes nothing, so the tests can ask it about any path.
#   $1 the path
may_remove() {
  local path=$1 inside
  if [[ $path != /* || $path == *//* || $path == */ || $path =~ /\.\.?(/|$) ]]; then return 1; fi
  # Nothing of cbvps's has a new line in its name; what the admin account leaves in the spool folder may.
  if [[ $path == *$'\n'* && $path != "$ROOT"/var/spool/cbvps-admin/* ]]; then return 1; fi
  if [[ $path =~ ^/tmp/cbvps\.[A-Za-z0-9]+$ ]]; then return 0; fi
  if [[ -n $ROOT && $path != "$ROOT"/* ]]; then return 1; fi
  inside=${path#"$ROOT"}
  # Of cbvps's own clone, only the locks a git that was killed left.
  if [[ $inside == /srv/cbvps/* ]]; then [[ $inside =~ ^/srv/cbvps/\.git/(index|HEAD|config|packed-refs)\.lock$ ]]; return; fi
  # Inside a project's folder, or one of cbvps's.
  if [[ $inside =~ ^/(srv/[^/]+|var/lib/cbvps/(state|status|restore)|var/cache/cbvps|var/log/cbvps|var/spool/cbvps-admin|etc/cbvps/projects)/.+$ ]]; then return 0; fi
  # A file the engine or an upgrade of it installs, or the note add-site keeps while it works.
  if [[ $inside =~ ^/(etc/systemd/system|etc/caddy/sites|etc/cron\.d|etc/systemd/journald\.conf\.d|usr/local/bin|usr/local/lib/cbvps)/.+$ ]]; then return 0; fi
  if [[ $inside == /var/lib/cbvps/landing || $inside =~ ^/etc/[^/]+/add-site$ || $inside == /etc/cbvps/release-signers || $inside == /etc/cbvps/ports.nft ]]; then return 0; fi
  # The folders of the project being removed (NAME), and of no other.
  [[ ${NAME:-} =~ ^[a-z][a-z0-9-]*$ && $NAME != cbvps ]] || return 1
  [[ $inside == "/srv/$NAME" || $inside == "/etc/$NAME" || $inside == "/var/lib/$NAME" ]]
}
