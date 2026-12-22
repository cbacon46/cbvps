# Installing and Running a Server

Decisions are in [host.md](host.md); this is what to type.

## 1. Install
You need a fresh **Ubuntu 26.04** server (1 GB of memory, amd64 or arm64), a domain, and an SSH key that signs in as root or as an account with `sudo`.

1. **DNS:** an `A` record for the domain and a wildcard one, `*.<domain>`, both with the server's address (`AAAA` too if it has IPv6). Without a wildcard: one each for `www`, `admin` and every project
2. **The config:** copy [host.conf.example](../host/host.conf.example) to `host.conf` on the server and fill in `ADMIN_USER`, `DOMAIN` and `CERT_EMAIL`. Everything else has a default. `CHANNEL=stable` needs a signed release to exist ([releasing.md](releasing.md)); until then use `CHANNEL=edge`
3. **Install:**
   ```
   curl -fsSL https://raw.githubusercontent.com/cbacon46/cbvps/master/install.sh | sudo bash -s -- --config host.conf
   ```
   Without `--config` it asks. It checks the server first and changes nothing if something is in the way. **It turns password and root sign-in over SSH off**; before closing the session, check in another window that `ssh <ADMIN_USER>@<server>` works
4. **The admin page:** `sudo cbvps admin-link` prints a link that works once. Open it on your computer and make a passkey. From then on it is `https://admin.<domain>`

To only look: `sudo bash /srv/cbvps/host/cbvps-setup --config host.conf --check`.

**From cloud-init**, for a server that installs itself when it is created:
```yaml
#cloud-config
write_files:
  - path: /root/host.conf
    permissions: '0600'
    content: |
      ADMIN_USER=me
      DOMAIN=example.org
      CERT_EMAIL=me@example.org
runcmd:
  - curl -fsSL https://raw.githubusercontent.com/cbacon46/cbvps/master/install.sh | bash -s -- --config /root/host.conf
```
It needs your SSH key among the ones the provider puts on the server. What it said is in `/var/log/cloud-init-output.log`.

## 2. Day to Day
`cbvps help` lists every command; most of them are buttons on the admin page too.

| | |
|---|---|
| Add a project | [projects.md](projects.md) §4 |
| How is everything? | `cbvps status`, `cbvps doctor` |
| Stop a project deploying by itself | `cbvps auto-update <name> off`; new commits show as waiting |
| Go back | `cbvps deploy <name> <commit>`. It stays there until `cbvps deploy <name>` |
| Its own domain | the DNS record, then `cbvps settings <name> --hosts "shop.org www.shop.org"` and `cbvps deploy <name>` |
| What the bare domain shows | the **Default site** on the admin page's Server page, or `cbvps default-site <name>`; `--none` for none |
| A password on it | `cbvps settings <name> --password <user>`, then `cbvps deploy <name>` |
| Its settings | `sudoedit /etc/<name>/env`, then `cbvps restart <name>` |
| Ubuntu's security updates | they install themselves every day; `cbvps updates` does it now. A reboot, when one is needed, is yours to do: `sudo reboot` |
| Change the server's config | `sudoedit /etc/cbvps/host.conf`, then `cbvps setup` |

**Alerts:** put an address in `ALERT_URL` (an [ntfy](https://ntfy.sh) topic with a long random name is the quickest: install its app and subscribe to the topic), run `cbvps setup`, then `cbvps test-alert`. A server that is off can't say so: for that, `HEARTBEAT_URL` with a service such as healthchecks.io.

**SSH instead of the web:** in a clone of this repo on your computer, copy `servers.conf.example` to `servers.conf`, put the server in it, and `npm run admin`.

**Lost every device?** SSH in and `sudo cbvps admin-link`. A lost phone or laptop: remove it on the Devices page.

## 3. Upgrades
On `stable`, a new signed version installs itself, or waits for `cbvps upgrade` with `cbvps auto-update cbvps off`. `cbvps upgrade --check` shows what is new; `cbvps upgrade v2.0.0` goes to a version, older ones too, and stays there until `cbvps upgrade`. If a version says **setup needs to run again**, run `sudo cbvps setup`; until then, what needs it stays as it was.

## 4. Backups
1. Make a place for them on **another machine**: any [restic repository](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html), such as a bucket at an S3-compatible provider. Credentials that can add but not delete protect the backups from someone who gets into this server; then set how long old ones are kept at the provider
2. `BACKUP_TARGET=s3:https://<endpoint>/<bucket>` in `/etc/cbvps/host.conf`, then `cbvps setup`. It writes a password to `/etc/cbvps/backup.env`
3. **Copy that password somewhere off this server.** Without it nobody can open the backups
4. Add what the target needs to `/etc/cbvps/backup.env`, as `KEY=value` lines (S3: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`), then try it: `cbvps backup`

They run every night, and hold each project's data, settings, deploy key and server settings. Its code is in git.

- **Bring a project's data back:** `cbvps restore <name>`, or `cbvps restore` for the list and `cbvps restore <name> <snapshot>`. What it replaces goes to `/root/<name>-before-restore-<time>/`
- **Rebuild a lost server:** install a new one with the same `BACKUP_TARGET`; put the old `backup.env` in `/etc/cbvps/` **before** running setup, or replace the new one after it. Then `cbvps restore` lists the projects, and `cbvps restore <name>` adds each one again with its data. Point the DNS at the new server

Try a restore now and then. A backup nobody has restored is a guess.

## 5. Moving a v1 Server Over
v1 is cbvps before it had release folders: projects with `deploy/site.conf` and `deploy/files/`. The move happens in place. Until a project gets its `app.conf` it keeps running exactly as it is; only its deploys wait.

1. **Prepare each project**, on the branch it is deployed from: add `deploy/app.conf` next to `deploy/site.conf`, which v1 ignores ([projects.md](projects.md) §1).
   - `START`: the `ExecStart` of its unit, without `/usr/bin/`
   - a timer in `deploy/files/`: a `JOB_<NAME>` line
   - behind a password: `PRIVATE=yes`, so it can't be published without one
   - a static project: no `START`; a `Content-Security-Policy` of its own goes in `CSP`
   - something in the code that names `/srv/<name>/`: use a path from the working folder. Code can't write next to itself any more, only to `DATA_DIR` (`/var/lib/<name>`)
   - a setting its unit makes with `Environment=`: the engine writes the unit now, so put it in `/etc/<name>/env`, or take it from `DATA_DIR`
   - a hook or code that runs `git`: a release has none in it. A hook runs in the new release, so it reads the file there; code can tell its commit from the release's folder ([projects.md](projects.md) §2). An app that puts its commit in the addresses of files browsers keep must do so, or they keep the old files
   - `repo`, `releases`, `current` or `before-releases` at the top of the repo: rename it
2. **Look at the server:** `deploy` shows every project healthy, and there is a recent backup of `/var/lib/*` and `/etc/*/env`
3. **DNS:** a record for `admin.<domain>`, or a wildcard
4. **Merge** the new version to `master`. Within a minute or two (v1 runs the tests first) the server installs it and moves its config to `/etc/cbvps/host.conf`
5. `sudo cbvps-setup`, then `sudo cbvps admin-link`
6. Each project with an `app.conf` moves to release folders by itself, at its next pass after setup. Its port, branch and password come from what v1 had. If the new release isn't healthy, the old one goes on as it was
7. `cbvps doctor`. Later, when all is well: delete `/srv/<name>/before-releases/` and each project's `deploy/site.conf` and `deploy/files/`

**To go back** before step 5: v1's engine is gone from the server, so reverting the merge is not enough. First copy the engine back: `git -C /srv/cbvps show <old commit>:engine/deploy.sh | sudo tee /usr/local/lib/cbvps/deploy.sh >/dev/null`. Then revert the merge on `master`.

## 6. A Production Server
Another server, installed the same way, with `ENVIRONMENT=production`, `BACKUP_TARGET` and `ALERT_URL`. Nothing on it is hidden from search engines, and auto update is off until you turn it on.

1. In each project's repo, make the first `production` commit: `npm run promote -- <name> <its folder>` in this repo's clone, with `staging=` in `servers.conf`
2. On the production server: `sudo cbvps add <name> <git-url>`. It follows `production` by itself. Then make it the default site, so it is at `<DOMAIN>` itself (§2). To have it there and nowhere else, give it that as its own domain instead: `cbvps settings <name> --hosts "<DOMAIN> www.<DOMAIN>"` and `cbvps deploy <name>`
3. From then on: push, look at it on staging, `npm run promote`, and press **Deploy** on the production server's admin page, or turn auto update on there

## 7. Uninstalling
`cbvps uninstall` stops cbvps and removes its programs. The projects and Caddy keep running as they are.
