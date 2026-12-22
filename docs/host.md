# The Server: Decisions

**Status:** v2.0 (the overhaul: cbvps installs on any fresh Ubuntu 26.04 VPS from one config file; projects describe themselves and the server writes their files; each deploy is a release folder; versions, monitoring, backups, a web admin page and a production environment) · **Updated:** 2026-12-22
**Related:** [install.md](install.md) (installing, upgrading, moving a v1 server over) · [projects.md](projects.md) (what a project provides) · [formats.md](formats.md) (the files the parts share) · [admin.md](admin.md) (the admin page, A1–A25) · [releasing.md](releasing.md) (making a version) · [plan.md](plan.md) (the bare domain, C1–C10)

## 1. Decisions
| # | Decision |
|---|---|
| H1 | **Scripted:** everything server-wide is in this repo. `cbvps-setup` sets up the host (H11); the engine installs and updates the files cbvps owns (H12) |
| H2 | **Shared front door:** a server hosts several projects, each on its own subdomain of `DOMAIN` (`<name>.<DOMAIN>`), or on host names of its own (`HOSTS`, H28). Caddy is the only web server |
| H3 | **SSH:** key-only sign-in, password and root sign-in off, `fail2ban` installed. Setup refuses while the admin account has no key |
| H4 | **Firewall:** `ufw` allows 80, 443 and **every port `sshd` listens on** (as `sshd -T` and `ssh.socket` say, and the port of the SSH session running setup), so a server with SSH on another port can't be locked out. It doesn't log what it blocks. App ports listen on `127.0.0.1` only |
| H5 | **Updates:** `unattended-upgrades` installs security updates every day, with no automatic reboot. `cbvps updates`, or the admin page, runs it now, in a unit of its own (`cbvps-updates.service`): an update restarts the services that use what it replaced, which must not stop the update itself. Node comes from NodeSource, on the line `NODE_MAJOR` in `cbvps-setup` names. Running setup after `NODE_MAJOR` changed moves the server to it, once every project's `engines.node` allows it, and restarts the projects |
| H6 | **Logs:** the journal keeps 30 days and holds only what matters: no blocked packets, no requests, no idle timer passes. Every deploy's output is also kept in `/var/log/cbvps/<name>/` (the last 20 per project), whoever started it |
| H7 | **Caddy:** `/etc/caddy/Caddyfile` holds the certificate email, a `(common)` snippet, and `import /etc/caddy/sites/*.caddy`. The engine writes every file there. **Caddy's own API, which can rewrite every site and asks for no password, is on a socket in `/run/caddy`**, a folder setup makes that only Caddy can open, not on its usual port, which every project could reach. `(common)`: HSTS, `zstd`/`gzip`, access logs off. **On a staging server every site also gets `X-Robots-Tag: noindex, nofollow`**, with no way out of it; on a production server none does |
| H8 | **DNS:** one record per project, or one wildcard record (`*.<DOMAIN>`), which also covers `admin.<DOMAIN>`. `add-site` prints the record to add when the name doesn't resolve |
| H9 | **OS:** Ubuntu 26.04 LTS, and only that: setup refuses any other. (Was 24.04) |
| H10 | **Plain services, no containers.** Each project gets a system account with no password, shell or sign-in; `/srv/<name>` (root-owned: its releases, H29), `/var/lib/<name>` (its data, the only folder the app can write), `/etc/<name>/env` (its settings, `640`, `root:<name>`), `/var/cache/cbvps/<name>` (its `HOME`, for package caches); a service and a Caddy site |
| H11 | **Host setup:** `cbvps-setup`, safe to run again and **always run by hand**. It checks everything first and changes nothing when a check fails (`--check` stops there). It makes the admin account when it is missing (root's keys, and `sudo` without a password, since the account has none), then H3–H5, Caddy, restic, the accounts `cbvps-admin` and `cbvps-monitor`, the group `cbvps-web` that lets Caddy reach the admin page, the folders, the first install of the engine, and the units. `SETUP_VERSION` in the engine rises when a new version needs setup run again; until it is, the parts that need it stay off and `deploy`, `cbvps doctor` and the admin page say so |
| H12 | **Files cbvps owns:** `engine/files` lists what is copied as it is (the engine, its units, the commands). The Caddyfile, the bare domain's and the admin page's Caddy sites and the plain page (plan.md) are written by the engine from `/etc/cbvps/host.conf` on every pass, when they differ |
| H13 | **What a project provides:** `deploy/app.conf`, `KEY=value` lines saying what it is, and optional hooks. **It ships no units, no Caddy files and no cron files; the server writes them (H30)**, so pushing to a project never decides what runs as root. Details: [projects.md](projects.md) |
| H14 | **Hooks run as the project:** with `bash`, as its account, in the new release's folder, with its env file loaded as systemd loads it. A non-zero exit, or more than ten minutes, stops the deploy. **Each runs in a systemd unit of its own** (`systemd-run`), so whatever it started ends with it: nothing is left that could change the release after it became root's, or hold up the engine. It can't see the project's clone, where git would act on what it wrote |
| H15 | **Checks before each deploy:** `app.conf` is valid and names the project; a `PORT` in the env file, if there is one, equals the server's; the installed Node satisfies `engines.node` (only `>=MAJOR`); a project with `PRIVATE=yes` has a password on this server |
| H16 | **One timer, one lock:** `cbvps-deploy.timer` runs the engine every minute: cbvps itself first (H31), then each project in `/etc/cbvps/sites`. One project's failure doesn't stop the next, and a fetch is given up on after two minutes. A run that is stopped partway is a failed deploy. What the engine does is recorded in the status folder ([formats.md](formats.md)) |
| H17 | **Leftover files:** the engine keeps a list of what it installed for each project, and stops, disables and deletes what a later commit no longer needs |
| H18 | **`deploy`:** `deploy <name> [commit]`, `--current`, `--restart`, `--park`, `--auto-update on\|off`; `deploy` alone lists the projects. `deploy cbvps` upgrades cbvps (H31). `cbvps <command>` is the same and everything else (`cbvps help`) |
| H19 | **`add-site <name> <git-url> [branch]`** (`cbvps add`): makes the account and folders, picks the next free port from 3001, makes a read-only deploy key for an SSH address and waits until it is accepted (a public `https://` repo needs none), lists the settings `.env.example` names and waits for them, deploys. Run again, it carries on from where it stopped. The names `cbvps`, `cbvps-*`, `admin`, `www` and `server` are taken |
| H20 | **`remove-site <name>`** retires a project after asking for its name, keeping a final copy of its data and settings in `/root`. The app is stopped first, so the copy is whole |
| H21 | **The admin page's requests:** `deploy.sh --requests`, run as root when a file appears in the spool folder. It trusts nothing in it ([formats.md](formats.md) §3) |
| H22 | **Environments:** a server is `ENVIRONMENT=staging` or `production`; the same product runs on both, on separate servers with nothing in common: neither holds a credential for the other. **What goes to production is a commit staging has run (H35).** (Was: this server is for staging only and nothing here may serve production) |
| H23 | **Parking:** `deploy <name> --park` takes a project's service, jobs and site off the server and keeps everything else; any deploy by hand brings it back |
| H24 | **Static projects:** an `app.conf` without `START`. No service, port or health check; Caddy serves the release's `public/` folder. A link in it that leads out of that folder is refused, since Caddy would follow it |
| H25 | **A password for a site:** `cbvps settings <name> --password <user>`. It is kept on the server, not in the repo. `PRIVATE=yes` in `app.conf` makes the engine refuse to deploy without one, so a private site can't be published by mistake |
| H26 | **A memory cap per app:** `MEMORY` in `app.conf`, 512M when it says nothing |
| H27 | **Starting a project:** `npm run new-project -- <name> <folder> [--static]` writes a starting `deploy/` from `template/` |
| H28 | **The server's settings for a project** are in `/etc/cbvps/projects/<name>.conf` (root only): repo, branch, port (1024–32767, no two alike), host names, password. They were in the project's repo, which tied a commit to one server; now the same commit runs on staging and production |
| H29 | **Release folders:** each deploy checks its commit out into a new `/srv/<name>/releases/<commit>-<time>/`, installs and tests there, and only then switches `/srv/<name>/current` to it. So untested code is never served or run, and a rollback is a switch. A finished release belongs to root. The last five are kept |
| H30 | **Generated files:** the engine writes the unit, the jobs' units and timers, and the Caddy site from `app.conf` and H28's settings, checking every value against a strict pattern first. The unit is locked down: its own account, no privileges, a read-only system, one writable folder. What the engine needs of a release's `app.conf` and `.env.example` later, it copies from git into its own state folder: a hook could have put a link or a pipe in their place |
| H31 | **Versions:** `CHANNEL=stable` follows the newest release tag (`v1.2.3`), which must be **signed** by a key in `/etc/cbvps/release-signers`; a version (`v1.2.3`) stays on that one; `edge` follows `master`, unsigned, for the server cbvps is developed on. Tests run in CI, not on the server: every push runs them, checks the shell scripts and installs cbvps on a bare Ubuntu container (`test/install/`). After installing, the new engine checks itself, and everything goes back if that fails. `cbvps upgrade <version>` goes to a version by hand, older ones too |
| H32 | **Automatic rollback:** when the health check fails, the engine switches back to the release that was running, unless the project has a `migrate` hook: old code may not understand migrated data. `ROLLBACK_AFTER_MIGRATE=yes` in `app.conf` says it does |
| H33 | **Auto update:** a switch per project, and for cbvps, kept on the server. Off, the timer still fetches and shows what is waiting, and deploys nothing. It stays off through deploys by hand, unlike a rollback's hold. Default: on for staging, off for production |
| H34 | **Monitoring and alerts:** `cbvps-monitor.timer` checks each project every minute as an account with no privileges, and keeps outages, daily uptime, response time, memory, CPU and restarts. With `ALERT_URL` it posts when a site goes down or comes back, a deploy or backup fails, a certificate nears its end or the disk fills. `HEARTBEAT_URL` is asked for on every pass, so an outside service can notice when the whole server is down |
| H35 | **Promote:** `npm run promote -- <name> <folder>`, on the owner's computer, checks that the commit staging runs deployed and is healthy, then moves the project's `production` branch to it, fast-forward only. Production follows that branch |
| H36 | **Backups:** with `BACKUP_TARGET`, `cbvps-backup.timer` runs each project's `backup` hook every night, then copies its data and settings off the server with restic, encrypted. `cbvps restore <name>` brings a project back, onto a new server too (its data before its first deploy, and another port if its own is taken), and keeps what it replaces. restic is an Ubuntu package, the one tool added for this |
| H37 | **Production asks for more:** setup refuses `ENVIRONMENT=production` without `BACKUP_TARGET` and `ALERT_URL` |
| H38 | **This repo holds no server's details:** the config is `/etc/cbvps/host.conf` on the server; the addresses `npm run admin` and `promote` use are in `servers.conf`, which git ignores |
| H39 | **The engine is several files** in `/usr/local/lib/cbvps/`: `deploy.sh`, and `lib/*.sh`, which it reads before doing anything. One of them, `lib/remove.sh`, does all the deleting, and refuses any path that isn't cbvps's or the project's own |
| H40 | **A project's port is its own:** the engine writes a firewall rule for each project (`/etc/cbvps/ports.nft`, loaded by `cbvps-ports.service`) that drops answers from its port sent by any other account. Without it, a project could listen on another's port while that one restarts or is parked, and get its visitors and their cookies. The health check also asks systemd that the service itself is running. nftables is Ubuntu's own. (systemd's `SocketBindDeny=` did nothing on 24.04, built without BPF. 26.04's is built with it, but the rule stays: it is tested and does the job) |
| H41 | **Settings the admin page may change:** those a project's `app.conf` lists the values of (`CHOICES_<SETTING>`), to one of those values and nothing else, by request or with `deploy <name> --set <NAME>=<value> …`. The engine checks both against the running release's own `app.conf`, as git had it, changes only those lines of `/etc/<name>/env`, and restarts the service; if that isn't healthy, the old settings come back. The choices are in the repo, so they are no secret, and the page may show them. Everything else in the env file is changed by hand on the server: whoever gets into the page can neither read a key nor replace one |
| H42 | **The default site:** the project `<DOMAIN>` itself shows, chosen on the admin page or with `cbvps default-site <name>` (`--none` for none), at any time. It is the same on staging and production. **Served there, not redirected:** on a production server the one project belongs on the main address. Its own address keeps working, so choosing another takes nothing down. What the bare domain serves is copied from the site file the project's last deploy installed, so a password, a port and its headers are always the ones in use; a deploy, parking and removal of the default site update it at once. It must be up to be chosen. Parked, it stays chosen, and the plain page (plan.md C1) stands in until it is back; removed, none is chosen. **A project with `<DOMAIN>` among its own `HOSTS` (H28) has it for good**, and its deploy takes it over: nothing else can be chosen then |

## 2. The Config
`/etc/cbvps/host.conf`, `KEY=value`, read as text and never run; root only, since `ALERT_URL` may be a secret. [host.conf.example](../host/host.conf.example) explains each.

| Key | |
|---|---|
| `ADMIN_USER` | signs in over SSH and uses `sudo`; made by setup when missing |
| `DOMAIN` | the projects are its subdomains |
| `CERT_EMAIL` | for Let's Encrypt |
| `ENVIRONMENT` | `staging` (default) or `production` |
| `CHANNEL` | `stable` (default), `edge`, or a version |
| `ADMIN_ACCESS` | `web` (default): `https://admin.<DOMAIN>` with passkeys, and SSH; `ssh`: the tunnel only |
| `LANDING_PAGE` | `yes` or `no`: whether `<DOMAIN>` shows a plain page while no default site is chosen (H42); default `yes` on staging, `no` on production |
| `ALERT_URL`, `HEARTBEAT_URL` | optional (H34) |
| `BACKUP_TARGET` | optional: a restic repository (H36). Its password and credentials are in `/etc/cbvps/backup.env` |
| `CERTS` | `public` (default) or `internal`: Caddy's own certificates, for a server with no public name |

## 3. A Deploy, Step by Step
The timer skips a project that is parked, on hold, has auto update off, hasn't moved, or whose new commit already failed.
1. **check:** fetch, as the project's account; read and check `app.conf` (H15)
2. **checkout:** the commit, into a new release folder
3. **install**, 4. **test:** the hooks, there
5. **backup**, 6. **migrate:** the hooks, on the live data; the old release still runs
7. **files:** the generated files that changed, checked with `caddy validate`; `current` switches to the new release
8. **restart** the service, 9. **health:** a 200, from a service that is running; 20 tries, half a second apart

A failure up to step 7 leaves the old release running, untouched. A failure in 8 or 9 rolls back (H32). A deploy of the branch that fails marks its commit `failed`, and the timer leaves it until the branch moves. A power cut between 7 and 9 is settled by the next pass: healthy is kept, anything else is rolled back.

## 4. Retiring a Project
`sudo remove-site <name>`. Then by hand: delete its deploy key on GitHub, its DNS record, and `/root/<name>-final-<time>/` once nothing more is needed from it.

## 5. Open Decisions
- **Accounts for more than one person** on the admin page, other languages' runtimes, and one page for several servers: left out until someone needs them.
