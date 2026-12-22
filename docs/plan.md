# The Bare Domain: Plan

**Status:** v3.0 (`<DOMAIN>` shows the default site, chosen on the admin page; the list of projects is gone) · **Updated:** 2026-12-22
**Related:** [host.md](host.md), the server itself (H2: Caddy is the shared front door, one subdomain per project; H7: Caddy layout; H8: DNS; H42: the default site) · [admin.md](admin.md) (A9: where it is chosen)

## 1. Decisions
| # | Decision |
|---|---|
| C1 | **Purpose:** `<DOMAIN>` shows the **default site**: the project the owner chose on the admin page (host.md H42), served at that address, not redirected to its own. While none is chosen, or the chosen one is parked or was never deployed, it shows a plain page that says there is nothing here. `LANDING_PAGE=no`, the default on production, leaves the bare domain alone until a default site is chosen. (Was: a page listing the projects) |
| C2 | **The plain page is static:** HTML and CSS only. No JavaScript, no build step, no packages, no Node process on the server. Caddy serves the files itself |
| C3 | **It names no project,** so nobody learns from it what else is on the server. The engine fills in the domain. (Was: a card per project, from `TITLE`, `DESCRIPTION` and `LISTED` in its `deploy/app.conf`. The last two do nothing now, and are still accepted, so a repo that has them deploys) |
| C4 | **Repo:** public on GitHub, since everything in it is served to the world or harmless to read, and nothing in it is about one server (host.md H38). Servers clone it over HTTPS, so there is no deploy key |
| C5 | **Server layout:** Caddy serves `/var/lib/cbvps/landing`, which the engine fills from `public/`, never the clone, so `.git` and the scripts can't be fetched. The engine writes the site file too (host.md H12) |
| C6 | **Headers of the plain page:** `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`, and from `(common)` (host.md H7) HSTS, compression, and on staging `X-Robots-Tag: noindex, nofollow`. The default site has its own, as at its own address |
| C7 | **Deploy:** with cbvps itself (host.md H31) |
| C8 | **DNS:** records for `<DOMAIN>` and `www.<DOMAIN>`. Caddy redirects `www` permanently to the bare domain, keeping the path |
| C9 | **Privacy:** no analytics, no cookies, no fonts or files from other hosts, no outside links. Access logs stay off (host.md H6) |
| C10 | **Look:** the icon, the domain and one line, light or dark with the system setting, system fonts only |

## 2. Layout
```
public/                Index.html, Favicon.svg, css/Site.css: the plain page
engine/lib/server.sh   which project the bare domain shows, and choosing it
engine/lib/render.sh   writes its Caddy site, and fills in the page
scripts/Preview.js     the local preview of the plain page
test/Site.test.js      the checks in C2, C6, C9; Server.test.js has C1 and C3
```

`npm run preview`, then `http://localhost:8080`: it sends the same headers as Caddy, so anything the security policy blocks shows up here.
