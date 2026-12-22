# The Admin Page: Design and Build Plan

**Status:** v1.3 (A13: the server repo and the host's numbers are one **Server** card; v1.2: A9: **Fetch and deploy** and **Redeploy current commit** in place of the one **Redeploy**; A8: a link to each site; v1.1: static and parked projects: A8, A9, §3.1, §3.2, with host.md H23 and H24; v1.0: built: all four of §5's pieces in one pull request; §3 now records the details the build settled) · **Updated:** 2026-12-19
**Related:** [host.md](host.md) (the server and the engine, H1–H27) · [plan.md](plan.md) (the landing page, C1–C10)

One private page for the whole server: what is deployed, how each deploy went, whether each project is up, its logs, and buttons to redeploy, restart or roll back. It is reached through an SSH tunnel only and is never on the internet.

**For whoever changes this:** read `CLAUDE.md`, [host.md](host.md) and `engine/deploy.sh` first. §5 is kept as the plan it was built from. Every decision below was agreed with the owner. If the work needs one changed, stop and ask (CLAUDE.md). Where this document says "suggested", the detail is yours to change; everything else is fixed.

## 1. Decisions
| # | Decision |
|---|---|
| A1 | **Purpose:** mostly informational. Per project: the deployed commit, the last deploys and their results, whether the service is up and healthy, and its logs. Plus five actions (A9). The server itself has a card too (A13) |
| A2 | **Private, by SSH tunnel:** the admin has no Caddy site, no subdomain, no DNS record and no link on the landing page. It listens on a Unix socket, `/run/cbvps-admin/admin.sock`, that only the `cbvps-admin` group can open; `cbvps-setup` adds the admin account (`ADMIN_USER`) to that group. Not a TCP port: every project's app could reach a port on `127.0.0.1`, so a compromised app could press the buttons or read another project's logs. The firewall (H4) is unchanged. Reaching it: §4 |
| A3 | **A Node service:** `cbvps-admin.service`, Node built-ins only, no packages, run in place from `/srv/cbvps/admin` (root-owned, so the service can't change its own code). The server's first long-running process of its own. C2 (static, no Node process) still holds for the landing page |
| A4 | **No privilege in the web process:** it runs as the system account `cbvps-admin` (no password, no shell, no sign-in; a member of `systemd-journal` so it can read logs), locked down in its unit (suggested: `NoNewPrivileges`, `ProtectSystem=strict`, `PrivateTmp`, write access to the spool folder only). It has no `sudo` rule. It can't read a project's clone, state or env file |
| A5 | **Actions go through request files:** to act, the admin writes one small file into `/var/spool/cbvps-admin/`. A root path unit (`cbvps-admin-run.path`) starts `cbvps-admin-run.service`, which runs the engine's request handler: it validates each request and runs the engine. Format and checks: §3.3 |
| A6 | **The engine writes what the page reads:** for each project and the server repo, a root-owned, world-readable folder `/var/lib/cbvps/status/<name>/` holding a snapshot, the deploy history and a `running` marker (§3.1, §3.2). The admin reads only these files; it asks systemd for service state, runs the health check and reads host numbers itself, live on each page load |
| A7 | **History:** the engine appends one line per deploy, rollback or restart, whoever started it (the timer, a person, the admin), and keeps the last 20 per project. A timer pass that finds nothing to deploy writes nothing. The full output stays in the journal |
| A8 | **Status shown:** per project: a link to its site (`<name>.<DOMAIN>`, from `host/host.conf`, host.md H2; the landing page for the server repo; none for a project that is parked or not deployed yet), service state and since when, the live health check, the deployed commit (hash, subject, date), the branch, how many commits are waiting, the `hold` and `failed` markers, and whether a deploy is queued or running. A static project shows that it has no service, in place of the service state and health check, and a parked project shows since when it is parked. For the server: disk, memory, load, uptime, whether a reboot is pending, and when the deploy timer last ran |
| A9 | **Actions:** per project, **Fetch and deploy** (`deploy <name>`: fetches the branch and runs the full deploy on its newest commit, and releases a hold), **Redeploy current commit** (`deploy <name> --current`: the same full run on the commit that is checked out, with no fetch; a hold stays), **Restart** (A10) and **Roll back** to a chosen commit (`deploy <name> <commit>`, which sets a hold). For the server repo, **Fetch and deploy** (`deploy cbvps`) only. A static project (host.md H24) and a parked one (H23) have no **Restart**, having no service running; either deploy brings a parked project back. (Was: one **Redeploy**, which fetched, though its name said otherwise.) Nothing else: no stop or disable, no parking, no env editing, no `add-site`, no retiring, nothing on the host |
| A10 | **Restart:** a new engine command, `deploy <name> --restart`: waits for the deploy lock, restarts `<name>.service` only (not the project's other units), runs the same health check, and writes a `restart` line to the history. No hooks, no checkout, no marker changes |
| A11 | **The branch is shown, never changed.** It stays in the project's `deploy/site.conf` (H13). Changing it from the page was considered and dropped |
| A12 | **One request per project at a time:** a request waits for the deploy lock, as `deploy` by hand does. While a project has a request queued or a deploy running, the page shows that in place of its buttons, and a second request is refused |
| A13 | **The server repo is part of the server:** the first card, **Server**, holds the landing page's link, the host's numbers (A8) and the server repo's deploy: its commit, its `failed` marker, its own history, and the `cbvps-deploy` log. No restart and no rollback: H18 says to revert on `master`. The page calls it **Server**, never `cbvps`, which stays its name in the engine, the URLs, the request files and `deploy cbvps`. (Was: a host section, then a `cbvps` row of its own.) |
| A14 | **No script in the browser:** server-rendered HTML and plain forms, with the landing page's headers (C6: `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'`, `nosniff`, `Referrer-Policy: same-origin`) plus `Cache-Control: no-store`. No `<script>`, `<style>`, `style=` or `on*=`. A page showing a queued or running deploy reloads itself with `<meta http-equiv="refresh">` every few seconds until it finishes |
| A15 | **Request checks:** every request's `Host` must be `localhost` or `127.0.0.1` (any port), which stops DNS rebinding. Actions are `POST` only, and the `Origin` header must be present and match the `Host`, which stops another site posting through an open tunnel. Anything else gets a 403 and changes nothing. Everything from a repo or a log (commit subjects, log lines) is HTML-escaped |
| A16 | **Confirm pages:** every action goes through a page saying exactly what will run (for a deploy: from which commit to which, or for a redeploy which commit it stays on, and that backup, install, test, migrate and restart run), with one button that posts it. Restart too |
| A17 | **Rollback picks from a list:** the project's history entries and the branch's last 20 commits, each with its subject. No typed hash |
| A18 | **Logs:** for each project, every unit the engine installed for it (the main service by default), as the last 100, 500 or 2000 lines with a refresh; no live tail, no search, no Caddy logs (access logs are off, H7). Each history entry links to the deploy journal for the time it ran (§3.4). The journal keeps 30 days (H6) |
| A19 | **No alerts:** the page shows a failure when it is opened; nothing emails or pings. A later alert would read the history |
| A20 | **Layout and tests:** `admin/` in this repo (`Server.js` and its modules, `css/Admin.css`); units and config in `engine/` or `host/`, installed through `engine/files` (H12). `test/Admin.test.js` with `node:test`. `npm run preview:admin` serves it locally with made-up projects. The server takes a socket path or a port, since Windows has no Unix sockets: the tests and the preview use a port on `127.0.0.1` |
| A21 | **The admin can't break deploys:** the engine never depends on it. Until `cbvps-setup` has made the `cbvps-admin` account, the server repo's deploy installs the unit files but skips enabling them, with one line saying to run `sudo cbvps-setup`. Once the account exists, the deploy enables the units and restarts `cbvps-admin.service` when the commit changed anything under `admin/` or its unit. `cbvps-setup` also turns the units on once it has made the account, so the page works without waiting for the server repo's next commit |

## 2. What the Page Shows
Suggested routes; the content of each is fixed by §1.

| Route | Shows |
|---|---|
| `GET /` | The Server card (A13), then one card per project in `/etc/cbvps/sites` order: state, health, commit, branch, waiting, markers, the last history entry, and links to its page |
| `GET /project/<name>` | Everything in A8 for one project, its history (20), its buttons or its queued/running state (A12), the rollback list (A17), its units |
| `GET /project/<name>/logs?unit=…&lines=…` | A18. `unit` must be in the project's `units` file; `lines` one of the three sizes |
| `GET /project/<name>/deploy-log?at=…` | The deploy journal for one history entry (§3.4) |
| `GET /project/<name>/confirm?action=…&commit=…` | A16 |
| `POST /project/<name>/action` | Writes the request (§3.3), then redirects to the project's page |
| `GET /css/Admin.css` | The stylesheet. Same look as the landing page (C10): system fonts, light or dark with the system setting |

`<name>` is checked against `NAME_PATTERN` (`^[a-z][a-z0-9-]*$`) and must be `cbvps` or in `/etc/cbvps/sites`, the list the request handler checks too, before it touches a path or a command. A listed project with no status folder yet shows as such; a status folder left by a retired project isn't reachable. `cbvps` uses the same routes with its smaller set of actions.

## 3. Formats
All are text, one fact per line, read as text and never run, like `site.conf`. Every path goes through `CBVPS_ROOT` in the engine and in the admin, so the tests can't touch the real server.

### 3.1 The status folder
`/var/lib/cbvps/status/<name>/`, mode `755`, files `644`, all root-owned. The engine rewrites `snapshot`, `commits` and `units` for every project on every timer pass (including a project on hold, and one with nothing to deploy) and after every deploy, rollback and restart. Each is written to a new file and renamed into place, so the admin never reads half a file.

**`snapshot`:** `KEY=value` lines.
```
NAME=dndsheets
COMMIT=<40 hex>            what is checked out
COMMIT_DATE=<ISO 8601>
SUBJECT=<the commit's subject line>
BRANCH=master              from site.conf at that commit (branch_at)
PORT=3001
HEALTH_PATH=/healthz
STATIC=<1, or empty>        1 for a static project, which has no PORT or HEALTH_PATH (host.md H24)
WAITING=0                  commits on origin/BRANCH that aren't deployed
HOLD=<40 hex, or empty>
PARKED=<ISO 8601, UTC, or empty>   when it was parked (host.md H23)
FAILED=<40 hex, or empty>
UPDATED=<ISO 8601, UTC>    when the engine wrote this
```
The server repo's snapshot has no `PORT`, `HEALTH_PATH`, `STATIC`, `HOLD` or `PARKED`.

**`commits`:** the last 20 commits of `origin/BRANCH`, newest first: `<40 hex><TAB><ISO date><TAB><subject>`.

**`units`:** the unit names from the project's `installed` list (`dndsheets.service`, `dndsheets-backup.timer`, …), one per line. For `cbvps`: the units in `engine/files`, `cbvps-deploy.service` first, which is its default log.

Times the engine writes (`UPDATED`, `running`, the history) are UTC, `2026-12-19T10:00:00Z`; commit dates are git's `%cI`. Tabs and carriage returns in a subject are written as spaces. A `running` marker left by a killed run or a reboot is removed by the next run that takes the deploy lock.

**`running`:** exists only while the engine is working on the project: `<action><TAB><trigger><TAB><ISO start time>`. Written when a deploy, rollback or restart actually starts (after the timer's "nothing to do" checks), removed by the exit trap.

### 3.2 The history
`/var/lib/cbvps/status/<name>/history`, oldest first, the last 20 lines kept. Tab-separated:
```
<ISO start time, UTC>  <trigger>  <action>  <from>  <to>  <result>  <step>  <seconds>
```
- **trigger:** `timer`, `hand` (`deploy` in a terminal) or `admin` (a request file). The engine decides it, not the units: `--auto` is `timer`, `--requests` is `admin`, anything else `hand`; it passes it to the processes it starts in `CBVPS_TRIGGER`
- **action:** `deploy`, `redeploy` (`--current`), `rollback`, `restart` or `park` (host.md H23); from and to are the same for a redeploy, a restart and a park
- **from, to:** full commit hashes
- **result:** `ok` or `failed`
- **step:** empty on `ok`; otherwise where it stopped: `check`, `backup`, `checkout`, `install`, `test`, `migrate`, `files`, `restart` or `health` (host.md §4's steps). For the server repo: `test` or `files`
- **seconds:** how long it took

The history lives here, not in `/var/lib/<name>/deploy/` beside `hold` and `failed`, so the admin reads one root-owned folder and no project folder's permissions change.

### 3.3 Request files
`/var/spool/cbvps-admin/<name>`: the folder is owned by `cbvps-admin`, mode `700`, and `cbvps-setup` makes it. The file is named for the project (or `cbvps`), which is what makes it one request per project (A12): the admin creates it exclusively and treats "already exists" as "already queued". It writes the line to `.<name>.<random>` first, then links that to `<name>` (`EEXIST` is "already queued") and removes the temporary name, so a request appears whole and at once. Names starting with a dot start nothing (`cbvps-admin-run.path` watches `/var/spool/cbvps-admin/[a-z]*`) and the handler leaves them alone. One line, ending in a newline, and nothing else:
```
deploy                     fetch and deploy; the only one the file named cbvps may hold
redeploy                   the current commit again (--current)
restart
rollback <40 hex>
```
The handler is a new engine mode, `deploy.sh --requests` (host.md H21), started as root by `cbvps-admin-run.service`. The folder is writable by an unprivileged account, so the handler trusts nothing in it. For each entry it:
1. Skips anything that isn't a regular file owned by `cbvps-admin` (never following a symlink), whose name is `cbvps` or a name in `/etc/cbvps/sites`
2. Reads at most the first line and matches it against the four exact forms above; nothing from the file reaches a command line except a name already matched against the sites list and a commit matched as 40 hex digits
3. Runs the engine for a valid request, as `deploy` by hand would, with the trigger `admin`; an invalid one is logged by its name and the reason, never its content, and dropped
4. Deletes the entry when the action has finished, whatever the result and valid or not, so a bad request can't retrigger the path unit forever; it repeats until no entry is left

The read is bounded and under a timeout, so a file swapped for a FIFO can't hang it. Bash can't open a file without following a symlink, so one swapped in between the check and the read would be read once: it is still matched against the four forms and never logged.

The page's states (A12): the request file exists and `running` doesn't: **queued**; `running` exists: **running**, with the action and who started it.

### 3.4 Deploy logs
Deploys by the timer log to `cbvps-deploy`; deploys from the admin log to `cbvps-admin-run`. Hook output isn't prefixed with the project's name, but deploys run one at a time under the lock, so a history entry's start time and its seconds pick out exactly its lines: `journalctl -u cbvps-deploy -u cbvps-admin-run --since … --until …`. A deploy by `hand` printed to the terminal it ran in, so its history entry has no log link; the page says so.

## 4. Reaching It
From this repo on the PC:
```
npm run admin
```
It opens the tunnel below, to the account and domain in `host/host.conf`, waits until it answers, and opens `http://localhost:8081` in the browser. The tunnel stays up while it runs; Ctrl+C closes it. `PORT` changes the port on the PC. It is the same tunnel as by hand, so A2 is unchanged: the page is still reached only through SSH.

By hand:
```
ssh -L 8081:/run/cbvps-admin/admin.sock cbacon@129.121.161.74
```
then open `http://localhost:8081`. Or once, in `~/.ssh/config` on the PC, so a plain `ssh cbvps` opens the tunnel:
```
Host cbvps
  HostName 129.121.161.74
  User cbacon
  LocalForward 8081 /run/cbvps-admin/admin.sock
```
The admin account must sign out and in once after `cbvps-setup` adds it to the `cbvps-admin` group.

## 5. Build Order
Four pieces, each its own branch and pull request, each leaving the live server working. Every piece: update the decision tables it touches in [host.md](host.md) in the same pull request (listed below), keep `CLAUDE.md`'s layout and commands current, and run `npm test` before each commit. The engine runs as root on the live server and its tests run there before it installs, so every new behaviour gets an `Engine.test.js` test against `test/support/FakeServer.js`.

### Piece 1: the engine records what it does (`feature/deploy-history`)
- `deploy.sh` writes the status folder (§3.1) and the history (§3.2) for projects and for the server repo; the `running` marker; the trigger
- `deploy <name> --restart` (A10)
- `deploy` with no name also prints each project's last history entry
- **host.md:** H16 gains the status folder and history; H18 gains `--restart`; §4's "Results are in the journal only" is corrected
- **Done when:** tests cover a successful deploy, a failure at a hook (the right `step`), a rollback, a restart, a timer pass with nothing to do (no history line, snapshot still refreshed), the 20-line limit, and the server repo's own history; a deploy on the live server leaves the files in place
- **By hand on the server:** nothing; the timer installs it

### Piece 2: the read-only page (`feature/admin-page`)
- `admin/Server.js` and its modules: the overview and project pages (§2) without buttons or logs; the host section; A14 and A15's `Host` check
- `cbvps-admin.service` through `engine/files`; the engine enables and restarts it per A21
- `cbvps-setup` makes the `cbvps-admin` account (in `systemd-journal`), adds `ADMIN_USER` to its group, and makes the spool folder
- `test/Admin.test.js`, running on Windows too: it serves from a status folder under a throwaway root, with stand-ins for the commands the admin runs. `scripts/` gains the preview and `package.json` gains `preview:admin`
- **host.md:** H11 gains the account, group and spool folder; H12 gains the admin's units. `CLAUDE.md`: the layout and commands
- **Done when:** the preview shows made-up projects in every state (up, down, on hold, failed, never deployed); a request with a foreign `Host` gets a 403; the page works with a status folder missing or half-written
- **By hand on the server:** `sudo cbvps-setup` once, then sign out and in, then §4

### Piece 3: logs (`feature/admin-logs`)
- The log view (A18) and the deploy-log view (§3.4). The unit name and line count are checked against the `units` file and the three sizes before `journalctl` runs; arguments are passed as an array, never through a shell
- **Done when:** tests cover a unit that isn't the project's (refused), escaping of a log line containing HTML, and a `hand` entry showing no link
- **By hand on the server:** nothing

### Piece 4: actions (`feature/admin-actions`)
- The confirm pages (A16), the rollback list (A17), `POST` with A15's `Origin` check, writing the request file, and the queued and running states (A12) with the refresh
- The engine's request handler (§3.3), `cbvps-admin-run.path` and `.service` through `engine/files`, enabled per A21
- **host.md:** H12 gains the two units; a new decision for the request handler, pointing here
- **Done when:** engine tests cover each of the four requests, and each way a request can be bad (a symlink, a file not owned by the admin account, an unknown name, a malformed line, a commit that isn't hex, extra lines), all dropped with nothing run; admin tests cover a second request refused, a `POST` with a missing or foreign `Origin` refused, and a `GET` to the action route changing nothing
- **By hand on the server:** nothing new; try a restart of one project first, then a redeploy

## 6. Open Decisions
None.
