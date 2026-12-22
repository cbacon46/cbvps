# The Admin Page

**Status:** v2.0 (the overhaul: on the web with passkeys as well as over SSH, an overview that starts with what is wrong, numbers from the monitor, a log file per deploy, more actions) · **Updated:** 2026-12-22
**Related:** [host.md](host.md) (the server and the engine, H1–H42) · [formats.md](formats.md) (the status files, logs, requests and monitor files it shares with them)

One page to run the server from: what is up, what needs attention, what each deploy did, and the buttons to act on it. It is at `https://admin.<DOMAIN>`, opened with a passkey, and through an SSH tunnel, which needs none.

## 1. Decisions
A number that is missing was dropped or moved to host.md or formats.md.

| # | Decision |
|---|---|
| A1 | **Purpose:** what needs the owner comes first. Whatever is fine takes one line; a fact that says nothing is left out |
| A2 | **Two ways in, two services, the same code:** `cbvps-admin.service` listens on `/run/cbvps-admin/admin.sock`, which only the `cbvps-admin` group opens: `ADMIN_USER` is in it, and reaching it takes SSH, so it asks for nothing more. `cbvps-admin-web.service` listens on `/run/cbvps-web/web.sock`, which the `cbvps-web` group opens: Caddy is in that one, and never in `cbvps-admin`. Sockets, not ports: every project's app can reach a port on `127.0.0.1` |
| A3 | **Node built-ins only, no packages**, run in place from `/srv/cbvps/admin`, which is root's, so the page can't change its own code |
| A4 | **No privilege:** both run as `cbvps-admin` (no password, shell or `sudo` rule; reads the journal and the deploys' logs), locked down in their units. They can write the spool folder and `/var/lib/cbvps-admin`, nothing else, and send nothing off the server |
| A5 | **Actions are request files** ([formats.md](formats.md) §3), which the engine checks and runs as root (H21). The page runs nothing itself |
| A6 | **It reads files, not projects:** the status folder, the monitor's files and the deploys' logs. Nothing about the server is built in: its domain, environment and settings are in `cbvps`'s snapshot. It can't read a clone, a project's data, an env file or `host.conf` |
| A8 | **Health and usage are the monitor's.** When a project's file is missing or more than 5 minutes old, the page asks systemd and the health path itself, and says the monitor has stopped |
| A9 | **Actions:** a project has Deploy, Redeploy, Restart, Park, Roll back, Auto update on or off, and Change for the settings it offers choices for (A11). The server has Upgrade, Install security updates, Back up now, Auto update, and Change for the default site: the project the bare domain shows, or none (host.md H42). A static project has no Restart; a parked one has only the deploys, which bring it back, and auto update. A hold and auto update off are said apart: the next deploy releases a hold, and never turns auto update on (H33) |
| A11 | **The server's settings are shown, not changed:** the branch, the channel, the environment. The default site is the exception (A9): it is a choice among the projects, not a line in `host.conf`. A project's own are listed by name as set, empty, missing, or default (optional, and not on the server), without a value. **Of those, the exception is a setting its `app.conf` lists choices for (host.md H41):** the page says which of them it has, and changes it to another. A value that isn't one of the choices is never shown. (Was: none could be changed here; the owner wanted to switch an app's AI model and effort from the page) |
| A12 | **One request per project at a time.** While one is queued or running the page shows that, with the log so far, in place of the buttons; a second is refused |
| A13 | **cbvps itself is "Server"** on the page; `cbvps` is its name in URLs, files and commands |
| A14 | **Plain pages:** rendered on the server, plain forms, no inline script or style. `Content-Security-Policy: default-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`, and `no-store`. The one script is `js/Passkeys.js`, on the pages that ask for a passkey; over SSH there is none. Everything from a repo, a log or a file is escaped, and characters that hide or reorder text are dropped. Links go only to the projects' sites and to `https://github.com/`. While something runs the page reloads itself with `<meta http-equiv="refresh">` |
| A15 | **Every request's `Host` is checked:** exactly `admin.<DOMAIN>` on the web, `localhost` or `127.0.0.1` over SSH (which stops DNS rebinding). Every `POST` must carry an `Origin` that is this page's own. Anything else is a 403 that says nothing about the server |
| A16 | **Every action has a confirm page** that says exactly what will run, with one button |
| A17 | **Roll back picks from a list:** the commits in the history and the branch's last 20, without the one deployed. No typed hash |
| A18 | **Logs:** each deploy's own file, named by its history line; a v1 line has none. The last 512 KB of a long one is shown. A unit's log is the journal's last 100, 500 or 2000 lines, for the project's own units only |
| A19 | **It sends no alerts:** the monitor does (H34) |
| A20 | **Tests and preview:** `test/Admin.test.js` and `test/Passkeys.test.js` run on a port on `127.0.0.1` against a throwaway root; `npm run preview:admin` serves made-up projects in every state. After `--`: `--web` for the web page with passkeys, `--production`, `--calm` for nothing wrong |
| A21 | **It can't break deploys:** the engine never depends on it |
| A22 | **`PRODUCTION` is on every page of a production server**, in red across the top and in the title, and again on each confirm page |
| A23 | **On the web, nothing without a passkey** (§3): no password to guess, phish or reuse. `ADMIN_ACCESS=ssh` turns it off: the engine stops the service, and the page refuses everything |
| A24 | **One owner, many devices.** Every passkey can do everything. The first is added with a link from `sudo cbvps admin-link`, the next ones from `/devices` too. The last can't be removed on the web, only over SSH, and SSH always gets back in |
| A25 | **A risky action asks for the passkey again** when it is more than 5 minutes since the last time: rolling back, parking, and everything on `/devices`; on a server not known to be `staging`, every action. Over SSH it never asks |

## 2. The Pages
`<name>` is `cbvps` or a project in `/etc/cbvps/sites`, checked before it touches a path or a command.

| Route | |
|---|---|
| `GET /` | How many are down, failed and healthy. **Needs attention**, worst first: projects down, a failed or missed backup, failed deploys, the disk, the timer or monitor stopped, a reboot or security updates due, certificates ending, missing settings, a new version. A row per project, problems first. The server's numbers |
| `GET /project/<name>` | What is wrong, with the end of the log; what is deployed and what waits, with GitHub's compare link; uptime by day, response time, outages, memory, CPU, restarts, disk, certificate; the actions; the rollback list; settings by name, with a list for each that has choices; the last 20 deploys |
| `GET /project/cbvps` | The server: version, channel, environment, the default site, security updates, backups, alerts, its numbers, its own deploys |
| `GET /project/<name>/logs?unit=&lines=` | A18 |
| `GET /project/<name>/deploy-log?log=<file>` | A18: only a file that project's history names |
| `GET /project/<name>/confirm?action=&value=` | A16. `value` is the commit of `rollback`, `on` or `off` for `auto-update`, a project or `--none` for `default-site`, or `NAME=value …` for `set`, which also takes a field per setting, as the form sends them |
| `POST /project/<name>/action` | `action` and `value`: writes the request |
| `GET /devices`, `/devices/confirm`, `POST /devices/action` | The passkeys: add (`link`), `remove`, `sign-out` everywhere |

Only on the web: `/sign-in`, `/enroll` and `/check`, each with a `POST` and a `POST …/challenge`, and `POST /sign-out`. Without a session everything but the first two, the stylesheet, the script and the icon goes to `/sign-in`.

## 3. Getting In on the Web

### 3.1 Adding a device
`sudo cbvps admin-link` (it runs `admin/EnrollLink.js`), or **Add a device** on `/devices`, gives `https://admin.<DOMAIN>/enroll#<token>`. The token is 256 random bits, works once, for 15 minutes, and a newer link replaces it. It is after the `#`, so no server or log sees it in an address, and the script takes it out of the address bar. Only its SHA-256 is kept. **Whoever opens the link first gets in**, so it goes only to a device of the owner's.

A passkey is made for the site `admin.<DOMAIN>`, so none of the projects' sites can ask for it, and it works nowhere else: after `DOMAIN` changes, each device needs a new link.

### 3.2 What is checked
`admin/WebAuthn.js`, with `node:crypto`. All must hold, for adding a passkey and for signing in:
- The challenge is one this process made in the last 2 minutes, for this purpose (adding with this link, signing in, confirming in this session), and wasn't used before
- The browser says the page was exactly `https://admin.<DOMAIN>`, not framed by another site; the authenticator says the site was `admin.<DOMAIN>`
- A person was there and was verified, by PIN, fingerprint or face: a stolen key alone isn't enough
- Adding: the key is ES256, EdDSA or RS256, and is the one the authenticator reported. Which make of authenticator it is isn't asked (no attestation)
- Signing in: the signature, with the key kept for that passkey; and, when the authenticator counts its uses, that the count went up, or it may be a copy

### 3.3 Sessions
A cookie, `__Host-cbvps`: `Secure`, `HttpOnly`, `SameSite=Strict`, 256 random bits. The process keeps only its SHA-256, in memory, so a restart signs everyone out. A session ends after 12 hours unused, after 7 days, on signing out, when its passkey is removed and when everyone is signed out, on either service.

A challenge takes no memory until a passkey has answered it: it carries its time and a signature by a key only the process has. So asking for thousands does nothing.

After signing in, `next` leads only to a path on this page.

### 3.4 What is kept
`/var/lib/cbvps-admin`, `700`, the page's own, shared by both services. There is nothing secret in it: public keys and hashes. It must still not be writable by anything else, since a key added here gets in.

| | |
|---|---|
| `passkeys/<sha256 of the id>.json` | the public key, its name and when it was added |
| `used/<the same>.json` | its count and when it was last used |
| `links/<sha256 of the token>.json` | when the link runs out |
| `signed-out` | changes when everyone is signed out |

### 3.5 Who could do what
| Who | |
|---|---|
| Anyone on the internet | Sees a sign-in page. Bodies, headers, times, connections and the service's memory are bounded. Nothing is locked out by failed attempts, so nobody can lock the owner out |
| A phishing site | Nothing: a passkey answers only its own site |
| Another site in the owner's browser | Can't send an action (`SameSite`, `Origin`), frame the page or be followed to from `next` |
| A project's site or app on this server | Its site is a different origin and can't set the cookie. Its app runs as another account, so it opens neither socket, reads neither the logs nor the passkeys, and can't reach the API that would let it change Caddy's sites (host.md H7) |
| A repo's author, through commit text or hook output | It is escaped, in pages that allow no inline script |
| Someone with an unlocked, signed-in device | Sees everything; on staging can also do every action but rolling back, parking and changing devices. Those need the passkey's PIN or finger. Remove the device or sign out everywhere, from another one or over SSH; either also ends a link made before |
| Whoever takes over the page's process | Can ask the engine for anything in A9, read the logs, and add a passkey. Not root, and nothing outside those requests. The two services share an account, so taking over either is the same |
| Whoever has the SSH key | Has the server already |

What is logged (`journalctl -u cbvps-admin-web`): sign-ins and changes to devices, by the device's name, and refused passkeys, at most one a minute. Never a token, a cookie or a credential.

## 4. Reaching It over SSH
For when the web page is off, or no passkey is at hand. Copy `servers.conf.example` to `servers.conf` and put the servers in it (H38), then:
```
npm run admin                   the first server in servers.conf
npm run admin -- production     that one
```
It opens the tunnel, waits until it answers and opens the browser. Ctrl+C closes it; `PORT` changes the port on this computer. By hand:
```
ssh -N -L 127.0.0.1:8081:/run/cbvps-admin/admin.sock <ADMIN_USER>@<DOMAIN>
```
then open `http://localhost:8081`. The admin account must sign out and in once after setup adds it to the `cbvps-admin` group.
