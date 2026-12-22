# The admin page's requests (host.md H21, formats.md §3). The page has no privilege: it can only leave a file saying
# what it wants. This runs as root, and trusts nothing in the folder.
# shellcheck shell=bash disable=SC2034,SC2154

# The request being read (read_request): the engine's arguments for it, or why it was dropped.
REQUEST=() WHY=

# Handles every entry, and looks again until there are none: one may arrive while another runs.
handle_requests() {
  if [[ $# -ne 0 ]]; then usage; fi
  local entry found
  while true; do
    found=
    for entry in "$SPOOL"/*; do
      if [[ ! -e $entry && ! -L $entry ]]; then continue; fi
      found=1
      handle_request "$entry"
      remove_path "$entry"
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
  # Of a setting, its name: its value hasn't been checked yet.
  echo "$name: The admin page asked for: ${REQUEST[*]%%=*}"
  bash "$SELF" "${REQUEST[@]}" </dev/null || echo "$name: The request failed; the history has the step." >&2
}

# Checks a request file and reads its one line. On success sets REQUEST to the engine's arguments; on failure sets WHY.
# Only the name, matched against the projects, a commit matched as 40 hex digits, and settings matched as NAME=value
# ever reach a command line; which settings and values, change_settings checks, and which project, set_default_site.
#   $1 the entry, $2 its name
read_request() {
  local entry=$1 name=$2 size content line
  # Lengths in bytes.
  local LC_ALL=C
  REQUEST=() WHY=
  if [[ ! $name =~ $NAME_PATTERN ]] || { [[ $name != "$SERVER_NAME" ]] && ! is_site "$name"; }; then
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
  # No request is longer than 1000 bytes; most are one word. The read is bounded and timed, so a file
  # swapped for a pipe since the checks can't hang the handler, and the length must match, so no other byte (not even
  # a NUL, which bash would drop) gets through.
  size=$(stat -c %s -- "$entry" 2>/dev/null || echo 0)
  if ((size > 1000)); then
    WHY='too long'
    return 1
  fi
  { content=$(timeout 5 head -c 1024 -- "$entry" && echo .); } 2>/dev/null
  if [[ $content != *. ]] || ((${#content} != size + 1)); then
    WHY='unreadable, or it changed while being read'
    return 1
  fi
  line=${content%.}
  line=${line%$'\n'}
  local rollback='^rollback ([0-9a-f]{40})$' settings="^set( $SETTING_PATTERN=$CHOICE_PATTERN)+\$"
  local default_site='^default-site ([a-z][a-z0-9-]*)$'
  local -a changes=()
  case $line in
    deploy) REQUEST=("$name") ;;
    'auto-update on') REQUEST=("$name" --auto-update on) ;;
    'auto-update off') REQUEST=("$name" --auto-update off) ;;
    backup) if [[ $name == "$SERVER_NAME" ]]; then REQUEST=(--backup); fi ;;
    'default-site --none') if [[ $name == "$SERVER_NAME" ]]; then REQUEST=(--default-site --none); fi ;;
    updates) if [[ $name == "$SERVER_NAME" ]]; then REQUEST=(--updates); fi ;;
    redeploy) if [[ $name != "$SERVER_NAME" ]]; then REQUEST=("$name" --current); fi ;;
    restart) if [[ $name != "$SERVER_NAME" ]]; then REQUEST=("$name" --restart); fi ;;
    park) if [[ $name != "$SERVER_NAME" ]]; then REQUEST=("$name" --park); fi ;;
    *)
      if [[ $name == "$SERVER_NAME" && $line =~ $default_site ]]; then
        REQUEST=(--default-site "${BASH_REMATCH[1]}")
      elif [[ $name != "$SERVER_NAME" && $line =~ $rollback ]]; then
        REQUEST=("$name" "${BASH_REMATCH[1]}")
      elif [[ $name != "$SERVER_NAME" && $line =~ $settings ]]; then
        read -r -a changes <<<"${line#set }"
        REQUEST=("$name" --set "${changes[@]}")
      fi
      ;;
  esac
  if [[ ${#REQUEST[@]} -eq 0 ]]; then
    WHY="not a request the file named $name may hold"
    return 1
  fi
}
