# The Server: Host Setup and Deploys

**Status:** v1.5 (H6: the journal holds only what matters; v1.4: the admin page: the status folder and history in H16, `deploy <name> --restart` in H18, its account and units in H11 and H12, the request handler H21; v1.3: H19: `add-site` takes a branch; v1.2: moved here from the dndsheets repo's `docs/vps.md` V1–V5, V10's retention and V11–V13; one deploy engine for every project; H14: accounts switched with `setpriv`; the live server switched over on 2026-12-19) · **Updated:** 2026-12-19
**Related:** [plan.md](plan.md) (the landing page, C1–C10) · [admin.md](admin.md) (the admin page, A1–A21) · each project's own deploy doc (dndsheets: its `docs/vps.md`)
**Host:** Ubuntu 24.04 at `129.121.161.74`, admin account and domains in [host/host.conf](../host/host.conf)

## 1. Decisions
| # | Decision |
|---|---|
| H1 | **Scripted:** everything server-wide is in this repo. `sudo cbvps-setup` sets up the host (H11); the deploy (H16) installs the files the repo owns (H12). This doc holds the decisions and the steps that stay by hand. (Was dndsheets V1) |
| H2 | **Shared front door:** the VPS hosts several projects, each on its own subdomain of the landing page's domain (`cbvps.tech`). Caddy is the server's only web server and sends each subdomain to its own app. The bare domain is the landing page ([plan.md](plan.md)). (Was dndsheets V2) |
| H3 | **SSH:** key-only sign-in, password sign-in off, root sign-in off (use the admin account with `sudo`), `fail2ban` installed. (Was dndsheets V3) |
| H4 | **Firewall:** `ufw` allows only 22, 80, and 443, and doesn't log what it blocks (`ufw logging off`, H6). App ports listen on `127.0.0.1` only. (Was dndsheets V4) |
| H5 | **Updates:** `unattended-upgrades` installs security updates, with no automatic reboot. Node comes from the NodeSource repository, pinned to the current LTS (`NODE_MAJOR` in `cbvps-setup`). (Was dndsheets V5) |
| H6 | **Logs:** the journal keeps 30 days, for every project on the server (`/etc/systemd/journald.conf.d/cbvps.conf`), and holds only what matters. The firewall doesn't log blocked packets (H4). Caddy logs no requests, including those for a host no site serves (`log default` excludes `http.log.access`). `cbvps-deploy.service` logs only when a pass does something: its output goes to the journal at `notice`, and `LogLevelMax=notice` drops systemd's per-minute "Starting" and "Finished" lines. SSH's failed sign-ins stay, since `fail2ban` reads them. What an app logs is the project's own decision. (Was dndsheets V10's retention) |
| H7 | **Caddy:** `/etc/caddy/Caddyfile` (from `host/Caddyfile`) holds the certificate email, a `(common)` snippet, and `import /etc/caddy/sites/*.caddy`. Each project ships one site file there, and every site block imports `(common)`: HSTS (`max-age=31536000`), `zstd`/`gzip` compression, access logs off, and `X-Robots-Tag: noindex, nofollow`. **Every site is staging and stays out of search engines**, through that header alone: a `robots.txt` Disallow would stop crawlers from ever seeing it. (Was dndsheets V11) |
| H8 | **DNS:** one record per project (`A`, plus `AAAA` if the VPS has IPv6). No wildcard. (Was dndsheets V12) |
| H9 | **OS:** Ubuntu 24.04 LTS. (Was dndsheets V13) |
| H10 | **Plain services, no containers.** Each project gets a system account with no password, no shell and no sign-in, which its app runs as; its own folders `/srv/<name>` (the clone, and the account's home), `/var/lib/<name>` (data) and `/etc/<name>/env` (settings, mode `640`, `root:<name>`); a systemd service; and a Caddy site file. `add-site` makes them (H19) |
| H11 | **Host setup:** `sudo cbvps-setup`, bash, safe to run again, and **always run by hand, never by the automatic deploy.** It hardens SSH (H3), sets up `ufw` (H4), `fail2ban`, `unattended-upgrades` and NodeSource Node (H5), installs Caddy, makes the admin page's system account and group `cbvps-admin` (no password, no shell, no sign-in; in `systemd-journal` to read logs), adds the admin account to that group, and makes the spool folder `/var/spool/cbvps-admin` (`cbvps-admin`, mode `700`; [admin.md](admin.md) A2–A5), does the server repo's first deploy, and then turns the admin page's units on. It prints what it changes. What is specific to this server is in `host/host.conf`: the admin account, the landing page's domain, and the certificate email; the scripts work on any fresh Ubuntu 24.04 VPS |
| H12 | **Files the server repo owns**, listed in `engine/files` and installed by its deploy: the main Caddyfile (H7), the landing page's site file, journald retention (H6), the engine (`/usr/local/lib/cbvps/deploy.sh`), `cbvps-deploy.service` and `.timer`, the admin page's units (`cbvps-admin.service`, the page, run from `/srv/cbvps/admin` as `cbvps-admin`; `cbvps-admin-run.path` and `.service`, which run its requests, H21), and the commands `deploy`, `add-site` and `cbvps-setup` in `/usr/local/bin`. A `{{KEY}}` in one of them is filled in from `host.conf`. The deploy turns the admin units on only once `cbvps-setup` has made the `cbvps-admin` account, and restarts the page when a commit changes `admin/` or its unit (admin.md A21) |
| H13 | **What each project provides** (its repo's `deploy/` folder): `site.conf`, `KEY=value` lines `NAME`, `BRANCH`, `PORT`, `HEALTH_PATH`, `KEEP_BACKUPS`; optional hooks `deploy/hooks/backup`, `install`, `test` and `migrate`; and `deploy/files/`, the files to install, laid out as they sit on the server. Since the engine installs them as root, only the project's own files are accepted: its units, its cron file and its Caddy site files, each named for the project; anything else stops the deploy. Every project deploys automatically; there is no switch. Details: §3 |
| H14 | **Hooks run as the project:** with `bash`, so no executable bit is needed, as the project's account (switched to with `setpriv`, which unlike `sudo` logs nothing, so the timer's checks every minute keep the journal quiet), from `/srv/<name>`, with `/etc/<name>/env` loaded as systemd loads it (`KEY=value` lines, nothing in them run). A non-zero exit stops the deploy, like a failed test. Only the engine's own steps run as root: installing files, `systemctl`, reloading Caddy |
| H15 | **Checks before each deploy:** `PORT` in `site.conf` must equal `PORT` in `/etc/<name>/env` (`add-site` writes it there once), and the installed Node must satisfy `engines.node` in the project's `package.json`. Only the `>=MAJOR` form is supported; any other form is refused with a message saying so |
| H16 | **One timer, one lock:** `cbvps-deploy.timer` runs the engine every minute. It deploys the server repo first: when its `master` moved, it runs the repo's `node --test` on a copy **before** installing anything, then installs the files (H12) and uses the new engine for the rest of the run; if the tests fail, the old engine carries on. Then each project in `/etc/cbvps/sites`, in order, each with its own `hold` and `failed` markers in `/var/lib/<name>/deploy/`. One project's failure doesn't stop the next. The engine records what it does in `/var/lib/cbvps/status/<name>/` (root-owned, world-readable; one folder per project and one for `cbvps`): a `snapshot`, `commits` and `units`, rewritten on every pass and after every deploy, rollback and restart; a `running` marker while it works on the project; and the `history`, one line per deploy, rollback or restart (who started it: `timer`, `hand` or `admin`; the result and the step it stopped at), the last 20 kept. A pass with nothing to deploy adds no line. Formats: [admin.md](admin.md) §3.1, §3.2 |
| H17 | **Leftover files:** the engine lists what it installed for each project in `/var/lib/<name>/deploy/installed`. When a file drops out of `deploy/files/` (including on a rollback), the next deploy stops and disables it if it is a unit, deletes it, and reloads systemd or Caddy |
| H18 | **`deploy`:** `deploy <name> [commit]` deploys or rolls back a project by hand, waiting for the lock (the timer skips quietly when it is busy). A commit writes `hold`; `deploy <name>` with no commit clears it. `deploy <name> --restart` waits for the lock, restarts `<name>.service` only, runs the health check and records a `restart`: no hooks, no checkout, no marker changes (admin.md A10; not for `cbvps`). `deploy` alone lists each project's commit, its hold and failed state, and its last history entry. `deploy cbvps` deploys the server repo by hand, then the projects as the timer would; `deploy cbvps --check` prints how each file it installs would change, and changes nothing (it only fetches) |
| H19 | **`add-site <name> <port> <git-ssh-url> [branch]`:** checks the name and port aren't in use (every `/srv/*/deploy/site.conf`), makes the account, folders and env file (`PORT`, `HOST=127.0.0.1`), makes a read-only deploy key and waits while you add it on GitHub, clones the given branch, or the repo's default branch when none is given (for a project whose `site.conf` follows a branch other than its default, such as finnequipment's `vps`; the engine follows the `BRANCH` in the commit the clone checks out, so the clone must start on a branch that has `deploy/site.conf`), adds the name to `/etc/cbvps/sites`, deploys, and prints the DNS record to add |
| H20 | **No `remove-site`:** retiring a project is rare and destructive, so it stays by hand (§6) |
| H21 | **The admin page's requests:** `deploy.sh --requests`, the engine's request handler, run as root by `cbvps-admin-run.service` when `cbvps-admin-run.path` sees a file in `/var/spool/cbvps-admin`. The folder is writable by the unprivileged page, so the handler trusts nothing in it: it takes only regular files owned by `cbvps-admin`, named `cbvps` or a project in `/etc/cbvps/sites`, holding exactly `redeploy`, `restart`, `rollback <40 hex>` or (for `cbvps`) `deploy`; runs each as `deploy` by hand would, with the trigger `admin`; and removes every file, valid or not, when done. Details: [admin.md](admin.md) §3.3 |

## 2. Projects and Ports
The landing page lists these (plan C3); the tests check `public/Index.html` against this table, both ways. The port is where Caddy sends the subdomain, and the project's `deploy/site.conf` says the same.

| Subdomain | Project | Repo | Port |
|---|---|---|---|
| `dndsheets.cbvps.tech` | D&D Sheets | `cbacon46/dndsheets` | 3001 |
| `finnequipment.cbvps.tech` | CB & Sons Equipment (staging; follows `vps`) | `cbacon46/finnequipment` | 3002 |

The landing page itself is static, at the bare domain, with no port.

**Adding a project:** `sudo add-site <name> <port> git@github.com:<owner>/<repo>.git [branch]` once its repo has a `deploy/` folder (§3) on that branch (default: the repo's default branch). Then add the DNS record it prints, a row above, and a `<li>` in `public/Index.html` (copy the existing one); `npm test` fails until both are there. Take the next free port.

## 3. The Project Contract
What a project's repo holds in `deploy/` (H13):

**`deploy/site.conf`:** read as text, never run.
```
NAME=dndsheets         the account, folders, service and site file names; must match /srv/<name>
BRANCH=master          what automatic deploys follow
PORT=3001              must equal PORT in /etc/<name>/env (H15)
HEALTH_PATH=/healthz   the health check asks http://127.0.0.1:$PORT$HEALTH_PATH for a 200
KEEP_BACKUPS=10        how many pre-deploy copies the backup hook keeps
```

**`deploy/hooks/`:** each optional. Besides the env file, each hook gets `DEPLOY_FROM` (the commit that was running), `DEPLOY_TO` (the commit being deployed; on a put-back, the two swap) and `KEEP_BACKUPS`.
- `backup`: copies the data before anything changes. It runs before the checkout, so the engine runs the copy from the commit being deployed
- `install`: installs packages after the checkout. It runs again, with `DEPLOY_FROM` and `DEPLOY_TO` swapped, when a later step puts the old commit back
- `test`: a non-zero exit puts the old commit back and restarts nothing
- `migrate`: changes the data, after the tests pass and before the restart

**`deploy/files/`:** laid out as on the server. Only these are accepted, named for the project: `etc/systemd/system/<name>.service` (and `<name>-*.service`, `.timer`), `etc/cron.d/<name>` (and `<name>-*`; cron ignores names with a dot), `etc/caddy/sites/<name>.caddy` (and `<name>-*.caddy`). A file anywhere else stops the deploy, since the engine installs as root. Units with an `[Install]` section are enabled.

## 4. Deploy and Rollback
`deploy` runs the engine with `sudo`. Each deploy's result is in its project's history (`deploy` shows the last one, the admin page all 20; H16), and its output in the journal: `journalctl -u cbvps-deploy` for the timer, `-u cbvps-admin-run` for the admin page, the terminal for `deploy` by hand. Nothing reports a failure, so check after merging. The admin page ([admin.md](admin.md)) shows the same and has the buttons below; it is reached by SSH tunnel only (admin.md §4).
- **Status:** `deploy`
- **Restart:** `deploy <name> --restart` restarts the service and checks its health, nothing else
- **Deploy by hand:** `deploy <name>` deploys the newest commit of `BRANCH`, even one that failed before, and clears a hold
- **Rollback:** `deploy <name> <commit>`. It holds automatic deploys of that project until `deploy <name>` runs with no commit. The project's files roll back with it, and files the older commit lacks are removed (H17). A commit from before the project had `deploy/site.conf` can't be deployed
- **Server repo:** `deploy cbvps` (newest `master`, then the projects as the timer would), or `deploy cbvps --check` to see the differences first. Its own failures are in the same journal, and `deploy` shows a failed commit. No rollback command: revert on `master` and let it deploy

**Each project's steps** (the timer skips the project when it is on hold, when `BRANCH` hasn't moved, or when the new commit already failed):
1. Check the `hold` and `failed` markers
2. Fetch, as the project's account
3. Read `site.conf` from the commit being deployed and check it (H15); run the `backup` hook
4. Fast-forward `BRANCH`, or check out the commit for a rollback
5. Run the `install` hook
6. Run the `test` hook
7. Run the `migrate` hook
8. Install the files in `deploy/files/` that changed. A changed Caddy file is checked with `caddy validate`; if that fails, every file goes back as it was. Then `daemon-reload` or `reload caddy` as needed
9. Remove leftover files (H17)
10. Restart `<name>.service`
11. Check health: 20 tries, half a second apart
12. Record the result: success clears `failed`; an automatic or no-commit deploy that fails writes its commit to `failed`, so the timer doesn't retry it until `BRANCH` moves on. Every deploy, rollback and restart that runs adds a line to the history; a timer pass with nothing to do adds none (H16)

Any failure up to step 9 puts the old commit back (running `install` again) and restarts nothing. A failed health check prints the rollback command.

## 5. Host Setup Checklist (in order)
For a new server. Steps 1–2 by hand, the rest by `cbvps-setup`, which is safe to run again.
1. [x] DNS: an `A` record for the landing page's domain → the VPS (H8)
2. [x] Admin account with `sudo` and an SSH key in `~/.ssh/authorized_keys` (H3); set `ADMIN_USER`, `DOMAIN` and `CERT_EMAIL` in `host/host.conf`
3. [x] Clone and set up (the clone is public, over HTTPS, owned by root; plan C4, C5):
   ```
   sudo git clone https://github.com/cbacon46/cbvps.git /srv/cbvps
   sudo /srv/cbvps/host/cbvps-setup
   ```
   It turns password and root sign-in off (refusing if the admin account has no key), sets up `ufw` (H4), `fail2ban` and `unattended-upgrades` (H3, H5), Node LTS from NodeSource (H5), Caddy, `/etc/cbvps/sites`, and the admin page's account and spool folder (H11), then deploys the server repo, which installs the Caddyfile, the engine, the timer and the admin page's units (H12), and turns the admin page on. Later, `sudo cbvps-setup`
4. [x] Open the landing page and check it
5. [x] Each project: `sudo add-site …` (§2). dndsheets was set up by hand before `add-site` existed (its `docs/vps.md` §5)
6. [ ] The admin page: the admin account signs out and in once (`cbvps-setup` added it to the `cbvps-admin` group), then opens the tunnel ([admin.md](admin.md) §4): `ssh -L 8081:/run/cbvps-admin/admin.sock <admin>@<host>` and `http://localhost:8081`

On this server, steps 2–6 of the old dndsheets checklist did the same by hand. On 2026-12-19 the server repo's first deploy installed its files and took over dndsheets' deploys, and `sudo cbvps-setup` confirmed it changes nothing. The admin page came later: once the timer has deployed it (`deploy` shows the commit; the deploy's journal says the admin units are installed but not on), run `sudo cbvps-setup` once to make its account and turn it on, then step 6.

## 6. Retiring a Project
By hand (H20). `<name>` is the project:
1. Take a final copy of its data: `sudo cp -a /var/lib/<name> /root/<name>-final`
2. Remove `<name>` from `/etc/cbvps/sites`, so the timer stops deploying it
3. Stop and remove its units: `sudo systemctl disable --now <name>.service` (and any timers it shipped), then delete each file listed in `/var/lib/<name>/deploy/installed` and run `sudo systemctl daemon-reload` and `sudo systemctl reload caddy`
4. Delete the deploy key on GitHub (the repo's Settings → Deploy keys)
5. `sudo rm -r /srv/<name> /etc/<name> /var/lib/<name>`, then `sudo userdel <name>`
6. Remove its DNS record, its row in §2 and its `<li>` in `public/Index.html`, and merge
7. Delete `/root/<name>-final` once nothing more is needed from it

## 7. Open Decisions
None.
