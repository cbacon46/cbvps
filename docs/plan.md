# cbvps.tech Landing Page: Plan

**Status:** v1.4 (live at https://cbvps.tech; the repo now holds the whole server, [host.md](host.md); C3, C5, C6, C7 updated) · **Updated:** 2026-12-18
**Related:** [host.md](host.md), the server itself (H2: Caddy is the shared front door, one subdomain per project; H7: Caddy layout; H8: DNS)

## 1. Decisions
| # | Decision |
|---|---|
| C1 | **Purpose:** `cbvps.tech` shows one page listing the projects on the VPS, each a link to its subdomain. Nothing else is served at the bare domain |
| C2 | **Static:** HTML and CSS only. No JavaScript, no build step, no packages, no Node process on the server. Caddy serves the files itself |
| C3 | **The list:** written by hand in `public/Index.html`, one `<li>` per project. The project list in [host.md](host.md) §2 is the record; the tests check the page and the list match, both ways |
| C4 | **Repo:** public on GitHub (`cbacon46/cbvps`), since everything in it is served to the world or harmless to read. The VPS clones it over HTTPS, so there is no deploy key |
| C5 | **Server layout:** the clone lives at `/srv/cbvps`, owned by root. Caddy serves `/srv/cbvps/public` only, never the clone itself, so `.git` and the scripts can't be fetched. The site file is `/etc/caddy/sites/cbvps.caddy`, installed by the deploy from `host/cbvps.caddy` |
| C6 | **Headers:** the same as dndsheets (its V9), all set by Caddy: `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin` in the site file, and from `(common)` (host.md H7) HSTS, compression, and `X-Robots-Tag: noindex, nofollow` |
| C7 | **Deploy:** automatic, with the rest of the server repo: `cbvps-deploy.timer` deploys a new `master` within a minute, after its tests pass (host.md H16) |
| C8 | **DNS:** an `A` record for `cbvps.tech` (plus `AAAA` if the VPS has IPv6), like every project (dndsheets V12), and a `CNAME` for `www.cbvps.tech` pointing to it. Caddy redirects `www` permanently to `https://cbvps.tech`, keeping the path, so the bare domain is the one address. No wildcard |
| C9 | **Privacy:** no analytics, no cookies, no fonts or files from other hosts; the only outside links are the project cards. Caddy access logs stay off (dndsheets V10) |
| C10 | **Look:** one centered column of cards (name, one-line description, host), light or dark with the system setting, system fonts only |

## 2. Layout
The landing page's files, within the server repo (host.md has the rest):
```
public/            what Caddy serves: Index.html, Favicon.svg, css/Site.css
host/cbvps.caddy   the Caddy site file
scripts/           Preview.js (local preview)
test/Site.test.js  the checks in C3, C5, C6, C9
```

## 3. Projects
The list is in [host.md](host.md) §2, with the steps for adding a project.

## 4. Deploy and Rollback
- **Preview first:** `npm run preview`, then open `http://localhost:8080`. It sends the same headers as Caddy, so anything the security policy blocks shows up here
- **Deploy:** merge to `master`; the timer deploys it (host.md §4). `deploy cbvps` does it at once
- **Rollback:** revert on `master`
- Page-only changes need no reload: Caddy reads the files on each request

## 5. Setup Checklist (in order)
1. [x] DNS: `A` record for `cbvps.tech` → `129.121.161.74`. No `AAAA`: dndsheets has none (C8)
2. [x] Wait until `nslookup cbvps.tech` gives the VPS address, so Caddy can get the HTTPS certificate
3. [x] First deploy: cloned the repo to `/srv/cbvps` (C5), with the hand-run deploy script this repo had then
4. [x] Open `https://cbvps.tech` and check the list and the link to dndsheets
5. [x] `www` (C8): `CNAME` for `www.cbvps.tech` → `cbvps.tech` (done), then deploy and check `https://www.cbvps.tech` lands on `https://cbvps.tech/`
