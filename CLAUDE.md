# cbvps: the Server Repo

Everything server-wide on the VPS: the host setup script, the Caddy config every site shares, journald retention, the deploy engine that deploys this repo and every project on the server, the landing page at `https://cbvps.tech`, a list of the projects, and the admin page, at `https://admin.<DOMAIN>` with passkeys and by SSH tunnel. Bash for the server scripts, static HTML and CSS for the landing page, Node built-ins for the admin page, the tests and the previews. No build step and no packages.

## Source of Truth
Every decision is in `docs/`. Read the relevant document before starting work.

| Document | Covers |
|---|---|
| `docs/host.md` | The server: what it is for, setup, Caddy, the project contract, the engine, deploys, the project list (H1–H27) |
| `docs/plan.md` | The landing page (C1–C10) |
| `docs/admin.md` | The admin page: what it shows and does, and who gets in on the web (A1–A25) |

Each project documents its own app and its `deploy/` folder in its own repo (dndsheets: `docs/vps.md`).

## Rules for Claude
- If the work needs a decision changed, **stop and ask**. Once the change is agreed, update that document's decision table.
- **Never add a package**, a script on the page, or a file from another host (C2, C9). Ask first if something seems to need one.
- **Adding a project** means a row in the project list (host.md §2) and a `<li>` in `public/Index.html`, together; the tests check they match. `npm run new-project` writes the project's `deploy/` folder from `template/` (host.md H27).
- **This server is for staging and personal projects**; production runs elsewhere (host.md H22). Don't add a way out of `noindex`, or anything that makes a project's `deploy/` folder serve another host.
- **The engine runs as root on the live server.** Every absolute path in `engine/` goes through `CBVPS_ROOT`, so the tests can't touch the real `/etc`, even when they run as root during a deploy. Never read `site.conf` or an env file by running it.
- **`host/cbvps-setup` is run by hand only**, never by the deploy.
- **The admin page has no privilege.** `cbvps-admin.service` (SSH) and `cbvps-admin-web.service` (the web, passkeys) run `admin/` in place from `/srv/cbvps/admin` as the `cbvps-admin` account, each on its own socket; Caddy opens only the web one. It reads the engine's status files and writes request files; only the engine (`deploy.sh --requests`, as root) acts on them, and trusts nothing in them (host.md H21, formats.md §3). Never log or show a token, a cookie, a credential or a setting's value.
- Anything on the VPS needs `sudo`, which only the user can type. Hand the user the commands (host.md §4, §5); don't plan on running them yourself.

## Commands
- `npm test`: run the checks (`node --test`). The engine and `add-site` tests are Linux only and skipped on Windows; `CBVPS_TEST_ENGINE=1 npm test` runs them in Git Bash too
- `npm run preview`: serve `public/` at `http://localhost:8080` with the same headers as Caddy
- `npm run preview:admin`: serve the admin page with made-up projects on a port on `127.0.0.1` (it prints the URL). After `--`: `--web` (passkeys), `--production`, `--calm`
- `npm run admin -- [server]`: open a live admin page over SSH: starts the tunnel to a server in `servers.conf` (the first by default) and opens the browser (admin.md §4)
- `npm run new-project -- <name> <folder> [--static]`: write a starting `deploy/` folder into a project's repo (host.md H27)
- No `npm install`: there are no packages

## Project Layout
```
host/       cbvps-setup, host.conf (what is specific to this server), Caddyfile, journald.conf, cbvps.caddy
engine/     deploy.sh (the engine), files (what the deploy installs), cbvps-deploy units, cbvps-admin units, deploy, add-site, remove-site
public/     the landing page: Index.html, Favicon.svg, css/
admin/      the admin page: Server.js and its modules, css/Admin.css, js/Passkeys.js (the only script)
template/   app/ and static/: the starting deploy/ folder for each kind of project (`{{KEY}}` and `__NAME__` filled in by NewProject.js)
scripts/    Preview.js, PreviewAdmin.js and AdminDemo.js (the admin preview's made-up server), NewProject.js, Admin.js (opens the live admin page), Servers.js (reads servers.conf)
test/       Host.test.js and Site.test.js (static), Engine.test.js, AddSite.test.js, Admin.test.js, Passkeys.test.js, NewProject.test.js and AdminCommand.test.js (behaviour), Joins.test.js (engine and admin together), support/FakeServer.js
docs/       host.md, plan.md, admin.md
```

## Code Standards
- **Modules:** ES modules (`"type": "module"`), Node built-ins only
- **Shell:** bash with `set -euo pipefail`. Scripts the deploy installs and may replace while they run (`engine/deploy.sh`, `add-site`, `cbvps-setup`) keep everything in functions with `main "$@"` on the last line; one-line wrappers (`engine/deploy`, `engine/remove-site`) needn't. `set -e` doesn't apply inside a function called from `if`, `||` or `&&`, so a step that must stop the deploy is called on its own line or checked by hand, and the exit trap puts things back
- **Style:** 2-space indent (tabs in `*.caddy` and the Caddyfile, as `caddy fmt` writes them), single quotes, semicolons, LF line endings (enforced by `.editorconfig` and `.gitattributes`). No formatter
- **Types:** `// @ts-check` at the top of JS files; JSDoc types on functions

### Naming
| What | Style |
|---|---|
| JS, CSS, HTML, and SVG files | `PascalCase` (`Site.css`) |
| Folders | lowercase |
| Shell scripts and server config files | lowercase (`add-site`, `cbvps.caddy`, `host.conf`); commands installed in `/usr/local/bin` have no extension. `host/Caddyfile` keeps the name Caddy gives it |
| Variables and functions | `camelCase` in JS; in bash, `snake_case` functions and locals, `UPPER_SNAKE_CASE` globals |
| Constants | `UPPER_SNAKE_CASE` |
| CSS classes | `kebab-case` |

**Paths must match the file name's capitalization exactly.** Windows ignores capitalization in file names; Linux (the VPS) does not. The tests check every file the page uses.

### Page
- No `<script>`, `<style>`, `style=`, or `on*=` attributes; the security policy (`default-src 'self'`) blocks them. The admin page's HTML follows the same rule (admin.md A14).
- Links to the page's own files are relative (`css/Site.css`), so it also opens straight from disk.

## Testing
- `node:test` only. Static checks run anywhere; the engine is tested through its command line against a throwaway server (`test/support/FakeServer.js`): a root folder, git repos standing in for GitHub, and stand-ins for `systemctl`, `caddy`, `curl`, `setpriv`, `sudo`, `flock`, `getent` and the commands that make and delete accounts and keys on `PATH`. The admin page's tests (`test/Admin.test.js`) pass stand-ins for `systemctl`, `journalctl`, the health check and the host's numbers to `createAdmin`, so they run on Windows too.
- The server repo's deploy runs these tests on the VPS before installing anything, so a red test stops a broken engine going live.

## Git
- One branch per piece of work (`feature/add-project-x`).
- Commit messages: a short summary written as a command, with a body explaining why when that isn't obvious.
- No attribution lines in commit messages or pull requests: no `Co-Authored-By` trailer and no "Generated with Claude Code" footer.
- Run `npm test` before every commit.
