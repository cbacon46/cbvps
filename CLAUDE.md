# cbvps

Installs on a bare Ubuntu 26.04 VPS from one config file and deploys projects to it: the setup script, the deploy engine, the monitor, backups, the plain page at the bare domain, and the admin page, at `https://admin.<DOMAIN>` with passkeys and by SSH tunnel. Bash for what runs as root, Node built-ins for the monitor, the admin page, the tests and the scripts, static HTML and CSS for the plain page. No build step and no packages. **It is a product for any server: nothing in this repo names one** (host.md H38).

## Source of Truth
Every decision is in `docs/`. Read the relevant document before starting work.

| Document | Covers |
|---|---|
| `docs/host.md` | The server: setup, config, Caddy, the engine, deploys, versions, environments (H1–H42) |
| `docs/projects.md` | What a project's repo provides: `deploy/app.conf` and hooks |
| `docs/formats.md` | The files the engine, the monitor and the admin page share. Change a format there first |
| `docs/admin.md` | The admin page: what it shows and does, and who gets in on the web (A1–A25) |
| `docs/plan.md` | The bare domain: the default site, or the plain page (C1–C10) |
| `docs/install.md`, `docs/releasing.md` | What the owner types: installing, backups, production, moving a v1 server over; making a version |

## Rules for Claude
- If the work needs a decision changed, **stop and ask**. Once the change is agreed, update that document's decision table.
- **Never add a package**, a script on the plain page, or a file from another host (C2, C9). Ask first if something seems to need one.
- **The engine runs as root on live servers.** Every absolute path in `engine/` goes through `CBVPS_ROOT`, so the tests can't touch the real `/etc`, even when they run as root. Never read `app.conf`, `host.conf` or an env file by running it. Everything from a project's repo is matched against a strict pattern before it goes into a file (`engine/lib/render.sh`).
- **Only `remove_path` in `engine/lib/remove.sh` deletes**, and only what `may_remove` allows. A test may ask `may_remove` about a real path; it never hands one to `remove_path`.
- **`host/cbvps-setup` is run by hand only**, never by the deploy. A change that needs it run again raises `SETUP_VERSION` (`engine/lib/common.sh`), and what needs it stays off until then (`unit_wanted`).
- **The admin page and the monitor have no privilege.** `cbvps-admin.service` (SSH) and `cbvps-admin-web.service` (the web, passkeys) run `admin/` in place from `/srv/cbvps/admin` as the `cbvps-admin` account, each on its own socket; Caddy opens only the web one. The page reads the engine's status files and writes request files; only the engine (`deploy.sh --requests`, as root) acts on them, and trusts nothing in them (host.md H21, formats.md §3). Never log or show a token, a cookie, a credential or a setting's value.
- **Staging and production hold no credential for each other** (host.md H22), and a staging server's sites always say `noindex` (H7).
- Anything on a real server needs `sudo`, which only the user can type. Hand the user the commands; don't plan on running them yourself.

## Commands
- `npm test`: run the checks (`node --test`). The engine's tests are Linux only and skipped on Windows
- `test/install/run`: install on a throwaway Ubuntu container with systemd and use it for real. Needs Docker; CI runs it. Run it after changing setup, a unit, a Caddy file or anything that depends on systemd
- `shellcheck -x -S warning <script>`: CI runs it on every script
- `npm run preview`: serve `public/` at `http://localhost:8080` with the same headers as Caddy
- `npm run preview:admin`: serve the admin page with made-up projects on a port on `127.0.0.1` (it prints the URL). After `--`: `--web` (passkeys), `--production`, `--calm`
- `npm run admin -- [server]`: open a live admin page over SSH: starts the tunnel to a server in `servers.conf` (the first by default) and opens the browser (admin.md §4)
- `npm run promote -- <name> <folder>`: send the commit staging runs to production (host.md H35)
- `npm run new-project -- <name> <folder> [--static]`: write a starting `deploy/` folder into a project's repo (host.md H27)
- No `npm install`: there are no packages

## Project Layout
```
install.sh  gets cbvps onto a bare server and runs setup
host/       cbvps-setup, host.conf.example, journald.conf, release-signers
engine/     deploy.sh and lib/ (the engine), cbvps, deploy, add-site and remove-site (the commands), the units, files (what an upgrade installs)
monitor/    Monitor.js and its modules: health, uptime, alerts
admin/      the admin page: Server.js and its modules, EnrollLink.js, css/Admin.css, js/Passkeys.js (the only script)
public/     the plain page at the bare domain: Index.html, Favicon.svg, css/
template/   app/ and static/: the starting deploy/ folder for each kind of project (`{{KEY}}` filled in by NewProject.js)
scripts/    what the owner runs on their computer: Admin.js, Promote.js, NewProject.js, Servers.js (reads servers.conf), and the previews
test/       one file per part; Joins.test.js runs the engine and the admin page together; support/FakeServer.js; fixtures/deploy-v1.sh, the v1 engine; install/, the real install
docs/
```

## Code Standards
- **Modules:** ES modules (`"type": "module"`), Node built-ins only
- **Shell:** bash with `set -euo pipefail`. Scripts an upgrade may replace while they run (`engine/deploy.sh`, `add-site`, `cbvps`, `cbvps-setup`) keep everything in functions with `main "$@"; exit $?` on the last line and set `umask 022`; one-line wrappers (`engine/deploy`, `engine/remove-site`) needn't. `set -e` doesn't apply inside a function called from `if`, `||` or `&&`, so a step that must stop the deploy is called on its own line or checked by hand, and the exit trap puts things back
- **Style:** 2-space indent (tabs in what is written for Caddy, as `caddy fmt` does), single quotes, semicolons, LF line endings (enforced by `.editorconfig` and `.gitattributes`). No formatter
- **Types:** `// @ts-check` at the top of JS files; JSDoc types on functions

### Naming
| What | Style |
|---|---|
| JS, CSS, HTML, and SVG files | `PascalCase` (`Site.css`) |
| Folders | lowercase |
| Shell scripts and server config files | lowercase (`add-site`, `host.conf`); commands installed in `/usr/local/bin` have no extension |
| Variables and functions | `camelCase` in JS; in bash, `snake_case` functions and locals, `UPPER_SNAKE_CASE` globals |
| Constants | `UPPER_SNAKE_CASE` |
| CSS classes | `kebab-case` |

**Paths must match the file name's capitalization exactly.** Windows ignores capitalization in file names; Linux (the VPS) does not. The tests check every file the page uses.

### Pages
- No `<script>`, `<style>`, `style=`, or `on*=` attributes; the security policy (`default-src 'self'`) blocks them. The admin page's HTML follows the same rule (admin.md A14).
- Links to the page's own files are relative (`css/Site.css`), so it also opens straight from disk.

## Testing
- `node:test` only. Static checks run anywhere; the engine is tested through its command line against a throwaway server (`test/support/FakeServer.js`): a root folder, git repos standing in for GitHub, and stand-ins for `systemctl`, `systemd-run`, `caddy`, `curl`, `restic`, `setpriv`, `sudo`, `flock`, `getent` and the commands that make and delete accounts and keys on `PATH`. The admin page's tests (`test/Admin.test.js`) pass stand-ins for `systemctl`, `journalctl`, the health check and the host's numbers to `createAdmin`, so they run on Windows too.
- Servers don't run the tests: CI does, on every push, and only a commit it passed is tagged as a version (docs/releasing.md). Before installing a version, a server checks that its engine works there (`--self-check`) and goes back if it doesn't.

## Git
- One branch per piece of work (`feature/add-project-x`).
- Commit messages: a short summary written as a command, with a body explaining why when that isn't obvious.
- No attribution lines in commit messages or pull requests: no `Co-Authored-By` trailer and no "Generated with Claude Code" footer.
- Run `npm test` before every commit.
