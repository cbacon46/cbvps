# The files the engine writes itself (host.md H30): a project's units and Caddy site from its deploy/app.conf, and the
# server's own Caddy files and landing page from host.conf. Everything from a project's repo is matched against a strict
# pattern before it goes into a file root installs.
# shellcheck shell=bash disable=SC2034,SC2154

# A command: no quotes, $, %, ; or backslash, which systemd or a shell would read as more than text.
COMMAND_PATTERN='^[A-Za-z0-9][A-Za-z0-9 ._/=:@,+-]*$'
# A setting the admin page may change, and one of its choices (H41): nothing an env file or a command line reads as more.
SETTING_PATTERN='[A-Z][A-Z0-9_]{0,63}'
CHOICE_PATTERN='[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}'
# deploy/app.conf's values (projects.md §1), set by read_app_conf. Jobs: "<name>|<calendar>|<command>".
TITLE= DESCRIPTION= LISTED= START= HEALTH_PATH= MEMORY= KEEP_BACKUPS= ROLLBACK_AFTER_MIGRATE= PRIVATE= PUBLIC= CSP= STATIC=
JOBS=()

# Reads and checks an app.conf's text. A bad line refuses the deploy.
read_app_conf() {
  local text=$1 line key value name=
  TITLE= DESCRIPTION= LISTED=yes START= HEALTH_PATH=/healthz MEMORY=512M KEEP_BACKUPS=10 ROLLBACK_AFTER_MIGRATE=no
  PRIVATE=no PUBLIC=public CSP="default-src 'self'; frame-ancestors 'none'" STATIC=
  JOBS=()
  while IFS= read -r line; do
    line=${line%$'\r'}
    if [[ -z ${line//[[:space:]]/} || $line == \#* ]]; then continue; fi
    if [[ $line == *[[:cntrl:]]* ]]; then refuse "deploy/app.conf holds a control character."; fi
    if [[ ! $line =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]]; then refuse "deploy/app.conf: \"$line\" isn't a KEY=value line."; fi
    key=${BASH_REMATCH[1]}
    value=$(trimmed "${BASH_REMATCH[2]}")
    case $key in
      NAME) name=$value ;;
      TITLE) check_value "$key" "$value" '^.{1,80}$'; TITLE=$value ;;
      DESCRIPTION) check_value "$key" "$value" '^.{0,200}$'; DESCRIPTION=$value ;;
      LISTED | ROLLBACK_AFTER_MIGRATE | PRIVATE)
        check_value "$key" "$value" '^(yes|no)$'
        printf -v "$key" '%s' "$value"
        ;;
      START) check_value "$key" "$value" "$COMMAND_PATTERN"; START=$value ;;
      HEALTH_PATH) check_value "$key" "$value" '^/[A-Za-z0-9._~/?=&-]{0,200}$'; HEALTH_PATH=$value ;;
      MEMORY) check_value "$key" "$value" '^[1-9][0-9]{0,4}[MG]$'; MEMORY=$value ;;
      KEEP_BACKUPS) check_value "$key" "$value" '^[0-9]{1,4}$'; KEEP_BACKUPS=$value ;;
      PUBLIC)
        check_value "$key" "$value" '^[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$'
        PUBLIC=$value
        ;;
      CSP) check_value "$key" "$value" "^[A-Za-z0-9 ;:'*./_=+-]{1,1000}\$"; CSP=$value ;;
      JOB_*) read_job "$key" "$value" ;;
      CHOICES_*) check_choices "$key" "$value" ;;
      *) refuse "deploy/app.conf: $key isn't a setting (docs/projects.md §1)." ;;
    esac
  done <<<"$text"
  if [[ $name != "$NAME" ]]; then refuse "deploy/app.conf says NAME=$name, but the project is $NAME."; fi
  TITLE=${TITLE:-$NAME}
  if [[ -z $START ]]; then STATIC=1; fi
}

check_value() {
  if [[ ! $2 =~ $3 ]]; then refuse "deploy/app.conf: $1 can't be \"$2\" (docs/projects.md §1)."; fi
}

#   $1 CHOICES_<SETTING>, $2 the values, with spaces between them
check_choices() {
  if [[ ! ${1#CHOICES_} =~ ^$SETTING_PATTERN$ || $1 =~ ^CHOICES_(PORT|HOST|DATA_DIR)$ ]]; then
    refuse "deploy/app.conf: $1 doesn't name a setting of the project's own (docs/projects.md §1)."
  fi
  check_value "$1" "$2" "^$CHOICE_PATTERN( +$CHOICE_PATTERN)*\$"
}

#   $1 JOB_<NAME>, $2 <calendar> | <command>
read_job() {
  local job=${1#JOB_} calendar command
  job=${job,,}
  job=${job//_/-}
  if [[ ! $job =~ ^[a-z0-9][a-z0-9-]*$ || $2 != *'|'* ]]; then
    refuse "deploy/app.conf: $1 must be <calendar time> | <command> (docs/projects.md §1)."
  fi
  calendar=$(trimmed "${2%%|*}")
  command=$(trimmed "${2#*|}")
  check_value "$1" "$calendar" '^[A-Za-z0-9*][A-Za-z0-9*:,./~ -]*$'
  check_value "$1" "$command" "$COMMAND_PATTERN"
  if ! systemd-analyze calendar "$calendar" >/dev/null 2>&1; then
    refuse "deploy/app.conf: $1: \"$calendar\" isn't a systemd calendar time."
  fi
  JOBS+=("$job|$calendar|$command")
}

trimmed() {
  local text=$1
  text=${text#"${text%%[![:space:]]*}"}
  echo "${text%"${text##*[![:space:]]}"}"
}

# ---- A project's files ---------------------------------------------------------------------------------------------

GENERATED='# Written by cbvps (docs/projects.md). Changes made here are lost.'

# Writes the project's files into folder $1, laid out as on the server. Job units have a dot after the project's name,
# which no project's name can hold, so two projects never want the same file.
render_project() {
  local out=$1 job name calendar command
  mkdir -p "$out/etc/systemd/system" "$out/etc/caddy/sites"
  if [[ -z $STATIC ]]; then
    {
      printf '%s\n' "$GENERATED" '[Unit]' "Description=$NAME, a cbvps project" 'After=network.target' '' \
        '[Service]' 'Type=exec'
      render_sandbox
      printf '%s\n' "ExecStart=/usr/bin/env -- $START" 'Restart=on-failure' 'RestartSec=5' 'TimeoutStopSec=15' \
        '' '[Install]' 'WantedBy=multi-user.target'
    } >"$out/etc/systemd/system/$NAME.service"
  fi
  for job in "${JOBS[@]}"; do
    IFS='|' read -r name calendar command <<<"$job"
    {
      printf '%s\n' "$GENERATED" '[Unit]' "Description=$NAME's job $name" '' '[Service]' 'Type=oneshot'
      render_sandbox
      printf '%s\n' "ExecStart=/usr/bin/env -- $command" 'TimeoutStartSec=1h'
    } >"$out/etc/systemd/system/$NAME.job-$name.service"
    printf '%s\n' "$GENERATED" '[Unit]' "Description=$NAME's job $name, on its schedule" '' '[Timer]' \
      "OnCalendar=$calendar" 'Persistent=true' '' '[Install]' 'WantedBy=timers.target' \
      >"$out/etc/systemd/system/$NAME.job-$name.timer"
  done
  render_project_site >"$out/etc/caddy/sites/$NAME.caddy"
}

# What the app and its jobs run in: their own account, the release read-only, and one folder they can write.
render_sandbox() {
  cat <<UNIT
User=$NAME
Group=$NAME
WorkingDirectory=/srv/$NAME/current
Environment=PORT=$PORT HOST=127.0.0.1 DATA_DIR=/var/lib/$NAME
EnvironmentFile=/etc/$NAME/env
MemoryMax=$MEMORY
UMask=0027
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=/var/lib/$NAME
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectProc=invisible
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
UNIT
}

render_project_site() {
  local first=${HOSTS%% *} others=
  if [[ $HOSTS == *' '* ]]; then others=${HOSTS#* }; fi
  echo "$GENERATED"
  echo "$first {"
  echo "	import common"
  if [[ -n $PRIVATE_USER ]]; then echo "	import private $PRIVATE_USER $PRIVATE_HASH"; fi
  if [[ -z $STATIC ]]; then
    echo "	reverse_proxy 127.0.0.1:$PORT"
  else
    cat <<SITE
	root * /srv/$NAME/current/$PUBLIC
	file_server
	header {
		Content-Security-Policy "$CSP"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "same-origin"
	}
SITE
  fi
  echo "}"
  if [[ -n $others ]]; then
    printf '\n%s {\n\timport common\n\tredir https://%s{uri} permanent\n}\n' "${others// /, }" "$first"
  fi
}

# ---- The server's own files ----------------------------------------------------------------------------------------

# Writes the Caddyfile and the server's own sites into folder $1.
render_server() {
  local out=$1
  mkdir -p "$out/etc/caddy/sites"
  render_caddyfile >"$out/etc/caddy/Caddyfile"
  if [[ $LANDING_PAGE == yes ]]; then render_landing_site >"$out/etc/caddy/sites/cbvps.caddy"; fi
  if [[ $ADMIN_ACCESS == web ]] && setup_done; then render_admin_site >"$out/etc/caddy/sites/cbvps-admin.caddy"; fi
}

# The firewall's rules for the projects' ports (H40): an answer from a project's port that another account sends is
# dropped, so a project that listens on another's, while that one restarts or is parked, gets none of its visitors.
# (Not systemd's SocketBindDeny=, which did nothing on Ubuntu 24.04, where this was decided.)
render_ports() {
  local name port uid
  printf '%s\n' '# Written by cbvps (docs/host.md H40). Changes made here are lost.' 'table inet cbvps' 'delete table inet cbvps' \
    'table inet cbvps {' '	chain answers {' '		type filter hook output priority filter; policy accept;'
  for name in $(site_names 2>/dev/null); do
    port=$(conf_value "$(cat "$PROJECTS_DIR/$name.conf" 2>/dev/null || true)" PORT)
    uid=$(getent passwd "$name" 2>/dev/null | cut -d: -f3 || true)
    if [[ $port =~ ^[1-9][0-9]{3,4}$ && $uid =~ ^[0-9]+$ ]]; then echo "		tcp sport $port meta skuid != $uid drop"; fi
  done
  printf '%s\n' '	}' '}'
}

render_caddyfile() {
  local robots= certs= admin=
  # Every staging site stays out of search engines (H7), through the header alone: a crawler that robots.txt turns away
  # never sees it. Deferred, so an app's own header can't replace it.
  if [[ $ENVIRONMENT == staging ]]; then
    robots=$'\n\theader {\n\t\tX-Robots-Tag "noindex, nofollow"\n\t\tdefer\n\t}'
  fi
  # Caddy's own API can rewrite every site, and asks for no password. By default it is on a port that every account here
  # reaches, projects too; this socket is in a folder only Caddy opens, which setup makes (H7).
  if setup_done; then admin=$'\n'$CADDY_API; fi
  if [[ $CERTS == internal ]]; then certs=$'\n\tlocal_certs\n\tskip_install_trust'; fi
  cat <<CADDY
# Written by cbvps from /etc/cbvps/host.conf (docs/host.md H7). Changes made here are lost.
{
	email $CERT_EMAIL$certs$admin
	# No access logs at all (H6), including requests for a host no site serves.
	log default {
		exclude http.log.access
	}
}

# What every site gets.
(common) {
	encode zstd gzip
	log {
		output discard
	}
	header Strict-Transport-Security "max-age=31536000"$robots
}

# A password on every request (H25): cbvps settings <name> --password <user>
(private) {
	basic_auth {
		{args[0]} {args[1]}
	}
}

import /etc/caddy/sites/*.caddy
CADDY
}

render_landing_site() {
  cat <<CADDY
# The landing page (docs/plan.md). Written by cbvps from /etc/cbvps/host.conf. Changes made here are lost.
$DOMAIN {
	import common
	root * /var/lib/cbvps/landing
	file_server
	header {
		Content-Security-Policy "default-src 'self'; frame-ancestors 'none'"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "same-origin"
	}
}

www.$DOMAIN {
	import common
	redir https://$DOMAIN{uri} permanent
}
CADDY
}

# The admin page on the web (docs/admin.md): Caddy only passes requests on; the page checks who is asking. It never
# belongs in a search engine, on production either.
render_admin_site() {
  cat <<CADDY
# The admin page (docs/admin.md). Written by cbvps from /etc/cbvps/host.conf. Changes made here are lost.
admin.$DOMAIN {
	import common
	request_body {
		max_size 64KB
	}
	header {
		X-Robots-Tag "noindex, nofollow"
		defer
	}
	reverse_proxy unix//run/cbvps-web/web.sock {
		# A body that never finishes waits here, not in one of the page's connections.
		request_buffers 64KB
	}
}
CADDY
}

html_text() {
  sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' <<<"$1"
}

# The landing page: a card for each project that is up, by its own TITLE and DESCRIPTION, except those with LISTED=no.
render_landing_page() {
  local name conf title description host shown cards=
  for name in $(site_names 2>/dev/null); do
    conf=$(running_file "$name" app.conf)
    if [[ -z $conf || -f $STATE_ROOT/$name/parked || $(conf_value "$conf" LISTED) == no ]]; then continue; fi
    title=$(conf_value "$conf" TITLE)
    description=$(conf_value "$conf" DESCRIPTION)
    host=$(conf_value "$(cat "$PROJECTS_DIR/$name.conf" 2>/dev/null || true)" HOSTS)
    host=${host%% *}
    host=${host:-$name.$DOMAIN}
    if [[ ! $host =~ $HOSTNAME_PATTERN ]]; then continue; fi
    shown=
    if [[ -n $description ]]; then shown=$'\n'"          <span class=\"project-text\">$(html_text "$description")</span>"; fi
    cards+="
      <li>
        <a class=\"project\" href=\"https://$host/\">
          <span class=\"project-name\">$(html_text "${title:-$name}")</span>$shown
          <span class=\"project-host\">$host</span>
        </a>
      </li>"
  done
  sed "s/{[{]DOMAIN}}/$DOMAIN/g" "$SERVER_DIR/public/Index.html" | while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line == *'<!-- projects -->'* ]]; then printf '%s\n' "${cards#$'\n'}"; else printf '%s\n' "$line"; fi
  done
}
