# Formats: the files the parts share

The engine (root, bash), the monitor and the admin page (no privileges, Node) share files, never code. All are text, one fact per line unless they say JSON, read as text and never run. Each is written to a new file and renamed into place, so nobody reads half of one. Readers check every value and treat a bad or missing one as "not known". Every path goes through `CBVPS_ROOT`, for the tests. Times are UTC, `2026-12-19T10:00:00Z`, except commit dates, which are git's `%cI`.

## 1. The status folder
`/var/lib/cbvps/status/<name>/`, folders `755`, files `644`, root's. One per project, and `cbvps`. Written on every timer pass and after every action.

**`snapshot`:** `KEY=value`; empty when it doesn't apply.

| Key | |
|---|---|
| `NAME`, `TITLE` | |
| `COMMIT`, `COMMIT_DATE`, `SUBJECT` | what is deployed; empty before the first deploy |
| `RELEASE` | the folder `current` points to, `<40 hex>-<seconds>` |
| `BRANCH` | what it follows |
| `WAITING` | commits on the branch that aren't deployed |
| `PORT`, `HEALTH_PATH` | |
| `STATIC` | `1` for a static project |
| `SITE` | its first host name |
| `PRIVATE` | `1` behind a password |
| `REPO_URL` | the repo's web address, when it is on GitHub |
| `AUTO_UPDATE` | `on` or `off` |
| `HOLD`, `FAILED` | 40 hex, or empty |
| `PARKED` | when it was parked |
| `NEEDS` | why it can't be deployed at all, such as `deploy/app.conf` missing; one line |
| `DISK_KB` | its data, releases and cache; measured hourly |
| `UPDATED` | when this was written |

`cbvps`'s own has `NAME`, `COMMIT`, `COMMIT_DATE`, `SUBJECT`, `BRANCH`, `WAITING`, `AUTO_UPDATE`, `HOLD`, `FAILED`, `REPO_URL`, `SITE` (`DOMAIN` while cbvps serves it, or empty), `UPDATED`, and: `VERSION` (what is installed), `LATEST` (a newer version its channel offers, or empty), `CHANNEL`, `ENVIRONMENT`, `DOMAIN`, `ADMIN_ACCESS`, `BACKUPS` and `ALERTS` (`1` when set up), `SETUP_NEEDED` (`1` until setup is run again), `DEFAULT_SITE` (the project chosen for the bare domain, or empty), `DOMAIN_SITE` (the project it shows now: that one while it is up, or one that has `DOMAIN` among its own `HOSTS`, and then `SITE` is empty; or empty).

**`commits`:** the branch's last 20, newest first: `<40 hex><TAB><date><TAB><subject>`. The first `WAITING` of them are the ones waiting.

**`units`:** the project's units, one per line, `<name>.service` first.

**`settings`:** the names in `.env.example` and those `app.conf` has choices for: `<NAME><TAB>set|empty|missing|default`. `default`: not on the server, and `.env.example` has it as `#<NAME>=` or not at all. One with choices (projects.md §1) has two more fields: `<TAB><value><TAB><choice> <choice> …`, the value empty unless it is one of the choices. No other value is ever here.

**`running`:** only while the engine works on it: `<action><TAB><trigger><TAB><start>`.

**`history`:** oldest first, the last 20. Tab-separated, 10 fields:
`<start> <trigger> <action> <from> <to> <result> <step> <seconds> <note> <log>`
- trigger: `timer`, `hand`, `admin`
- action: `deploy`, `redeploy`, `rollback`, `restart`, `park`, `settings`, `restore`
- from, to: 40 hex; from is empty for a first deploy
- result: `ok` or `failed`
- step: where it failed: `check`, `checkout`, `install`, `test`, `backup`, `migrate`, `files`, `restart`, `health`
- note: `rolled-back` when the engine went back to the old release, or for `settings` to the old settings, by itself; `kept` when the health check failed and it couldn't
- log: the file in `/var/log/cbvps/<name>/`, `20261219T100000Z-<number>.log`
- A line with 8 fields is from v1: no note, no log.

**`backup`** (in `cbvps/` only): `<time><TAB>ok|failed<TAB><detail>`, the last run.

**`updates`** (in `cbvps/` only): `<time><TAB>running|ok|failed<TAB><detail>`, the last time cbvps was asked to install the security updates; Ubuntu's own nightly runs aren't in it. The time is when it started while it runs, then when it ended. One that has been `running` for more than two and a half hours was cut off.

## 2. Logs
`/var/log/cbvps/<name>/<file>`, `640`, `root:cbvps-admin`, folders `750`: hook output may hold secrets. The admin page reads them; a name from `history` is matched against `^\d{8}T\d{6}Z-\d+\.log$` before it is used in a path.

## 3. Requests
`/var/spool/cbvps-admin/<name>`, written by the admin page (`cbvps-admin`, folder `700`), run by the engine as root. One line and a newline:
```
deploy
redeploy
restart
park
rollback <40 hex>
auto-update on
auto-update off
set <NAME>=<value> [<NAME>=<value> ...]
backup
updates
default-site <project>
default-site --none
```
`cbvps` may hold only `deploy`, `backup`, `updates`, `auto-update …` and `default-site …`; a project anything but `backup`, `updates` and `default-site …`. The page writes `.<name>.<random>` first and links it to `<name>`, so "already exists" is "already queued". The handler takes only regular files owned by `cbvps-admin`, named for a known project, matching a form above exactly and at most 1000 bytes long; removes every entry when done, valid or not; and logs a bad one by name and reason, never by content. What `set` may change, and to what, and whether a project can be the default site, the engine checks when it runs (host.md H41, H42).

## 4. The monitor
`/var/lib/cbvps-monitor/<name>.json`, `644`, owned by `cbvps-monitor`; rewritten every minute. One per project and `server.json`. Times are seconds since the epoch.
```json
{ "checked": 1766130000, "up": true, "since": 1766000000, "detail": "200", "ms": 12,
  "service": { "active": "active", "sub": "running", "since": 1766000000, "restarts": 0, "memory": 83886080, "cpu": 0.4 },
  "certificate": { "host": "shop.example.org", "expires": 1773900000, "error": "", "checked": 1766127000 },
  "recent": [[1766129940, 11], [1766130000, 12]],
  "days": [{ "day": "2026-12-19", "checks": 1440, "ok": 1438, "ms": 13 }],
  "outages": [{ "start": 1766100000, "end": 1766100120, "detail": "HTTP 502" }] }
```
- `up`: true, false, or null when there is nothing to check; `detail` then says why: `static`, `parked`, `not deployed`, or `not known`. Two failures in a row are an outage, which starts at the first and ends at the next success; `up` turns false with the second. `since` is when `up` last changed. `ms` is null unless the last check was a success
- A check while a deploy runs isn't made or counted: only `checked`, `service` and `certificate` move on. A `running` marker more than an hour old doesn't count
- `service`: null for a project without one, or when systemd doesn't answer; `memory` in bytes, `cpu` a share of one core over the last minute; each null when not known
- `certificate`: what Caddy serves for `SITE`, asked for at most hourly (`checked`); null without a `SITE`, or while parked or not deployed. `expires` is null when it couldn't be read, and `error` says why
- `recent`: the last 120 checks, milliseconds or -1; `days`: 90, in UTC, `ms` the mean of the checks that were up, null when none was; `outages`: the last 50, `end` null while it lasts
- `server.json`: `{ "checked", "disk": {"total","free"}, "memory": {"total","free"}, "securityUpdates": 3, "rebootNeeded": false, "certificates": [{"host","expires","error","checked"}] }` in bytes, null when not known. `securityUpdates` is counted hourly, and again when a run in `updates` has ended. `certificates` has cbvps's own `SITE`, and `admin.<DOMAIN>` with `ADMIN_ACCESS=web`. So no project can be called `server`; the monitor skips one that is
- `.state.json`, `600`: the monitor's own memory (failures being counted, alerts still to send, what has been alerted). Nobody else reads it, and its form may change. Without it the monitor starts over, and doesn't alert what is already in the history

## 5. The server's own
| | |
|---|---|
| `/etc/cbvps/host.conf` | [host.md](host.md) §2; `600` |
| `/etc/cbvps/sites` | the projects, one name per line; `#` comments |
| `/etc/cbvps/projects/<name>.conf` | `600`: `REPO`, `BRANCH`, `PORT`, `HOSTS` (space-separated; the others redirect to the first; empty: `<name>.<DOMAIN>`), `PRIVATE_USER`, `PRIVATE_HASH` |
| `/etc/cbvps/release-signers` | an ssh allowed-signers file (H31) |
| `/etc/cbvps/backup.env` | `600`: `RESTIC_PASSWORD` and the target's credentials |
| `/etc/cbvps/setup-version` | the `SETUP_VERSION` setup last ran for |
| `/var/lib/cbvps/state/<name>/` | `700`: `hold`, `failed`, `parked`, `auto-update`, `installed`, `pending`, and `release/<release>/` with the `app.conf` and `.env.example` git had for it. Not in the project's own folder, where its account could swap one for a link |
| `/var/lib/cbvps/state/cbvps/default-site` | the project the bare domain shows (host.md H42); no file: none is chosen |
| `/var/lib/cbvps/landing/` | the plain page (plan.md), filled in |
| `/var/lib/cbvps-admin/` | `700`, `cbvps-admin`'s: passkeys and the one-time link ([admin.md](admin.md)) |
