# cbvps.tech Landing Page: Plan

**Status:** v1.2 (live at https://cbvps.tech; `www` redirect added, C8, to deploy, §5) · **Updated:** 2026-12-16
**Related:** the VPS itself is set up in the dndsheets repo's `docs/vps.md` (V2: Caddy is the shared front door, one subdomain per project; V11: Caddy layout; V12: DNS)

## 1. Decisions
| # | Decision |
|---|---|
| C1 | **Purpose:** `cbvps.tech` shows one page listing the projects on the VPS, each a link to its subdomain. Nothing else is served at the bare domain |
| C2 | **Static:** HTML and CSS only. No JavaScript, no build step, no packages, no Node process on the server. Caddy serves the files itself |
| C3 | **The list:** written by hand in `public/Index.html`, one `<li>` per project. The projects table (§3) is the record; the tests check the page and the table match, both ways |
| C4 | **Repo:** public on GitHub (`cbacon46/cbvps`), since everything in it is served to the world or harmless to read. The VPS clones it over HTTPS, so there is no deploy key |
| C5 | **Server layout:** the clone lives at `/srv/cbvps`, owned by root. Caddy serves `/srv/cbvps/public` only, never the clone itself, so `.git` and the scripts can't be fetched. The site file is `/etc/caddy/sites/cbvps.caddy`, installed by the deploy from `scripts/vps/cbvps.caddy` |
| C6 | **Headers:** the same as dndsheets (its V9), all set by Caddy: `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, HSTS, and compression |
| C7 | **Deploy:** by hand, `sudo /srv/cbvps/deploy.sh [commit]` (§4). No timer: the page changes only when a project is added |
| C8 | **DNS:** an `A` record for `cbvps.tech` (plus `AAAA` if the VPS has IPv6), like every project (dndsheets V12), and a `CNAME` for `www.cbvps.tech` pointing to it. Caddy redirects `www` permanently to `https://cbvps.tech`, keeping the path, so the bare domain is the one address. No wildcard |
| C9 | **Privacy:** no analytics, no cookies, no fonts or files from other hosts; the only outside links are the project cards. Caddy access logs stay off (dndsheets V10) |
| C10 | **Look:** one centered column of cards (name, one-line description, host), light or dark with the system setting, system fonts only |

## 2. Layout
```
public/       what Caddy serves: Index.html, Favicon.svg, css/Site.css
scripts/      Preview.js (local preview), vps/cbvps.caddy (the Caddy site file)
test/         Site.test.js: the checks in C3, C5, C6, C9
docs/         this plan
deploy.sh     the deploy, run on the VPS (§4)
```

## 3. Projects
The list on the page (C3). The port is where Caddy sends the subdomain; dndsheets' `vps.md` §3 has the same port list.

| Subdomain | Project | Repo | Port |
|---|---|---|---|
| `dndsheets.cbvps.tech` | D&D Sheets | `cbacon46/dndsheets` | 3001 |

**Adding a project:**
1. Its DNS record and its Caddy site file, done in the project's own setup
2. A row in the table above, and a `<li>` in `public/Index.html` (copy the existing one). `npm test` fails until both are there
3. Merge to `master`, then deploy (§4)

## 4. Deploy and Rollback
- **Preview first:** `npm run preview`, then open `http://localhost:8080`. It sends the same headers as Caddy, so anything the security policy blocks shows up here
- **Deploy:** `sudo /srv/cbvps/deploy.sh`. It fetches `master`, checks it out, installs the Caddy site file if it changed (validated with `caddy validate` first, and put back if that fails, so Caddy keeps its working config), reloads Caddy, and checks `https://cbvps.tech/` answers
- **Rollback:** `sudo /srv/cbvps/deploy.sh <commit>`. Each deploy prints the command to go back to the commit before it
- Page-only changes need no reload: Caddy reads the files on each request

## 5. Setup Checklist (in order)
1. [x] DNS: `A` record for `cbvps.tech` → `129.121.161.74`. No `AAAA`: dndsheets has none (C8)
2. [x] Wait until `nslookup cbvps.tech` gives the VPS address, so Caddy can get the HTTPS certificate
3. [x] First deploy: copy `deploy.sh` to the VPS and run it once with sudo; it clones the repo to `/srv/cbvps` (C5):
   ```
   scp deploy.sh cbacon@129.121.161.74:/tmp/cbvps-deploy.sh
   ssh -t cbacon@129.121.161.74 "sudo bash /tmp/cbvps-deploy.sh"
   ```
4. [x] Open `https://cbvps.tech` and check the list and the link to dndsheets
5. [ ] `www` (C8): `CNAME` for `www.cbvps.tech` → `cbvps.tech` (done), then deploy (`sudo /srv/cbvps/deploy.sh`) and check `https://www.cbvps.tech` lands on `https://cbvps.tech/`
