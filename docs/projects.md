# Projects

What a project's repo holds so cbvps can run it, on a staging server and a production one alike.

## 1. `deploy/app.conf`
`KEY=value` lines, read as text and never run. A key that isn't here stops the deploy, so a typo can't pass unseen.
```
NAME=shop
TITLE=Shop
START=node server/Server.js
```

| Key | |
|---|---|
| `NAME` | must be the name the project was added with |
| `TITLE` | for the admin page |
| `START` | the command that runs the app, from the release's folder. Letters, digits, spaces and `._/=:@,+-`; anything longer belongs in a script. **Left out: the project is static** |
| `HEALTH_PATH` | answers 200 when the app is up; default `/healthz` |
| `MEMORY` | past this the app is stopped and restarted; default `512M` |
| `JOB_<NAME>` | something to run on a schedule: `JOB_CLEANUP=*-*-* 03:00:00 \| node scripts/Cleanup.js`, a systemd calendar time and a command like `START` |
| `CHOICES_<SETTING>` | the values the admin page may give one of the app's own settings: `CHOICES_LOG_LEVEL=info debug`, with spaces between them. Letters, digits and `._:/@+-`. Not for a secret: these values are in the repo, and the page shows which one is set. The app must work with every combination |
| `KEEP_BACKUPS` | passed to the `backup` hook; default 10 |
| `ROLLBACK_AFTER_MIGRATE` | `yes`: the previous release works with migrated data, so a failed health check may roll back |
| `PRIVATE` | `yes`: never publish it without a password (`cbvps settings <name> --password <user>`) |
| `PUBLIC` | static projects: the folder Caddy serves; default `public` |
| `CSP` | static projects: the `Content-Security-Policy`; default `default-src 'self'; frame-ancestors 'none'` |
| `DESCRIPTION`, `LISTED` | do nothing any more (plan.md C3); a repo that has them still deploys |

## 2. What the app gets
`PORT`, `HOST` (`127.0.0.1`) and `DATA_DIR` (`/var/lib/<name>`, the only folder it can write and the only one backed up), plus its own settings from `/etc/<name>/env` on the server. List the names of those in `.env.example`: `add-site` asks for them, and the admin page shows which are missing. Put a `#` right before the name of one the app can do without (`#LOG_LEVEL=`): it is then `default` until the server has it, and never missing.

The code is in `/srv/<name>/current`, read-only. A new release is a new folder, so nothing written next to the code would survive anyway. Its name is `<commit>-<time>`, the whole commit, so an app can tell which one it runs: there is no `.git`.

Only the project's account can open the code. To run one of its scripts by hand:
```
sudo -u <name> env -C /srv/<name>/current node --env-file=/etc/<name>/env scripts/<Script>.js
```

## 3. Hooks
`deploy/hooks/<name>`, bash, each optional. They run as the project's account, in the new release, with the app's settings, and `DEPLOY_FROM` and `DEPLOY_TO` (commits; `DEPLOY_FROM` is empty the first time), `KEEP_BACKUPS`. Each has ten minutes; a non-zero exit stops the deploy.

What a hook leaves running is ended with it. A test that starts a server listens on port 0 (any free one): `PORT` is the running release's. There is no `.git` in a release.

| In this order | |
|---|---|
| `install` | packages and builds |
| `test` | |
| `backup` | copies the data to somewhere under `DATA_DIR`. Also run every night before the off-server backup, so make a consistent copy here (SQLite: `VACUUM INTO`, not a file copy) |
| `migrate` | changes the data. The old release is still running |

## 4. Adding a project
1. `npm run new-project -- <name> <path to its repo>` in the cbvps repo (`--static` for one with no server). Fill in `deploy/app.conf`, commit and push
2. On the server: `sudo add-site <name> git@github.com:<owner>/<repo>.git [branch]`

The branch is the repo's default on staging and `production` on production, unless you name one. It is at `<name>.<DOMAIN>`. To show it at `<DOMAIN>` itself, choose it as the default site on the admin page, or `sudo cbvps default-site <name>` (host.md H42).

## 5. Production
Add it to the production server the same way. After that, `npm run promote -- <name> <path to its repo>` sends the commit staging runs to production; there, either auto update deploys it or you press **Deploy**.
