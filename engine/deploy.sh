#!/usr/bin/env bash
# The deploy engine (host.md H12–H42), installed as /usr/local/lib/cbvps/deploy.sh with lib/ next to it. The `deploy`
# and `cbvps` commands run it with sudo; cbvps-deploy.timer runs it with --auto every minute, and
# cbvps-admin-run.service with --requests when the admin page asks for something.
# Git and the hooks run as each project's account; only installing files, systemctl and reloading Caddy run as root.
# What each part does is at the top of its file in lib/.
set -euo pipefail
# Whatever the caller's is: what this makes for others to read must be readable, and nothing writable by them.
umask 022

SELF=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/${BASH_SOURCE[0]##*/}
for part in remove common render status project migrate server requests backup updates; do
  # shellcheck source=/dev/null
  . "$(dirname "$SELF")/lib/$part.sh"
done
# This engine as it is now, to notice when an upgrade has replaced it (run_projects).
SELF_SUM=$(cat "$SELF" "$(dirname "$SELF")"/lib/*.sh | cksum)

# Everything is in functions, and the last line runs main, so bash has read every file before it runs any of it: an
# upgrade can replace them while this runs.
main() {
  if [[ -z $ROOT && $EUID -ne 0 ]]; then
    echo 'Run as root: sudo deploy' >&2
    exit 1
  fi
  # Hooks and git run in other folders, as accounts that may not read this one.
  cd /
  leave_on_signals
  set_trigger "${1:-}"
  if [[ ${1:-} == --self-check ]]; then
    self_check
    return
  fi
  if [[ ! -f $HOST_CONF && -d $SERVER_DIR/.git ]]; then adopt_host_conf || true; fi
  read_host_conf "$HOST_CONF" || exit 1
  case ${1:-} in
    '') list_status ;;
    --auto) take_lock --auto; auto_run ;;
    --requests) shift; handle_requests "$@" ;;
    --backup) backup_all ;;
    --restore) shift; restore "$@" ;;
    --updates) start_updates ;;
    --default-site) shift; set_default_site "$@" ;;
    --install-updates) install_updates ;;
    # Internal: started by this script, which holds the lock.
    --projects) internal; projects_pass ;;
    --server-step) internal; server_step "$2" "${3:-}" ;;
    --refresh) internal; refresh_server ;;
    --domain) internal; refresh_domain ;;
    --settle) internal; settle_pending "$2" ;;
    --auto-project) internal; deploy_project "$2" auto ;;
    # Internal, and takes the lock itself.
    --backup-hook) backup_hook "$2" ;;
    "$SERVER_NAME") shift; server_manual "$@" ;;
    -*) usage ;;
    *) project_manual "$@" ;;
  esac
}

usage() {
  cat >&2 <<'USAGE'
Usage: deploy                              list the projects
       deploy <name>                       deploy the newest commit of the project's branch
       deploy <name> <commit>              go to a commit, and hold automatic deploys there
       deploy <name> --current             deploy the current commit again, without fetching
       deploy <name> --restart             restart the project's service and check its health
       deploy <name> --park                take the project off the server, keeping everything; deploy brings it back
       deploy <name> --remove              remove the project, keeping a final copy of its data
       deploy <name> --auto-update on|off  whether a new commit deploys by itself
       deploy <name> --set <NAME>=<value> ...  change settings, to choices deploy/app.conf lists
       deploy cbvps [<version>]            upgrade cbvps
       deploy cbvps --check                what an upgrade would bring
USAGE
  exit 1
}

# The timer's runs are `timer`, the admin page's requests `admin`, and anything else `hand` (formats.md §1). The
# processes this one starts get it in CBVPS_TRIGGER, the only place another value is taken from.
#   $1 the first argument
set_trigger() {
  case $1 in
    --auto) TRIGGER=timer ;;
    --requests) TRIGGER='admin' ;;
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

# --auto: cbvps first, then the projects (H16). Its step is its own process, so its failure can't stop the projects.
auto_run() {
  bash "$SELF" --server-step auto || true
  run_projects
}

# Runs the projects with the engine that is installed now, which the step before may just have replaced.
run_projects() {
  if [[ -f $ENGINE && $(cat "$ENGINE" "$LIB_DIR"/lib/*.sh 2>/dev/null | cksum) != "$SELF_SUM" ]]; then
    exec bash "$ENGINE" --projects
  fi
  projects_pass
}

# What host.conf says, then each project, as its own process: one project's failure doesn't stop the next.
projects_pass() {
  local name
  bash "$SELF" --refresh || warn "Writing the server's own files failed; the projects carry on."
  for name in $(site_names); do
    settle "$name"
    bash "$SELF" --auto-project "$name" || true
  done
}

# One line, so bash has read the exit before running main: nothing after it is read from a replaced file.
main "$@"; exit $?
