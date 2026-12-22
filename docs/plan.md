# The Landing Page: Plan

**Status:** v2.0 (the engine writes the list of projects itself; nothing names one server) · **Updated:** 2026-12-22
**Related:** [host.md](host.md), the server itself (H2: Caddy is the shared front door, one subdomain per project; H7: Caddy layout; H8: DNS)

## 1. Decisions
| # | Decision |
|---|---|
| C1 | **Purpose:** `<DOMAIN>` shows one page listing the projects on the server, each a link to its site. Nothing else is served at the bare domain. `LANDING_PAGE=no` turns it off, the default on production |
| C2 | **Static:** HTML and CSS only. No JavaScript, no build step, no packages, no Node process on the server. Caddy serves the files itself |
| C3 | **The list writes itself:** a card per project that is up, from `TITLE` and `DESCRIPTION` in its `deploy/app.conf`, unless it says `LISTED=no`. The engine puts them in place of `<!-- projects -->` in `public/Index.html`, escaped, on the next pass after something changes. (Was: written by hand, with a list in host.md) |
| C4 | **Repo:** public on GitHub, since everything in it is served to the world or harmless to read, and nothing in it is about one server (host.md H38). Servers clone it over HTTPS, so there is no deploy key |
| C5 | **Server layout:** Caddy serves `/var/lib/cbvps/landing`, which the engine fills from `public/`, never the clone, so `.git` and the scripts can't be fetched. The engine writes the site file too (host.md H12) |
| C6 | **Headers:** `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`, and from `(common)` (host.md H7) HSTS, compression, and on staging `X-Robots-Tag: noindex, nofollow` |
| C7 | **Deploy:** with cbvps itself (host.md H31) |
| C8 | **DNS:** records for `<DOMAIN>` and `www.<DOMAIN>`. Caddy redirects `www` permanently to the bare domain, keeping the path |
| C9 | **Privacy:** no analytics, no cookies, no fonts or files from other hosts; the only outside links are the project cards. Access logs stay off (host.md H6) |
| C10 | **Look:** one centered column of cards (name, one-line description, host), light or dark with the system setting, system fonts only |

## 2. Layout
```
public/                Index.html, Favicon.svg, css/Site.css
engine/lib/render.sh   writes the page and its Caddy site
scripts/Preview.js     the local preview, with made-up projects
test/Site.test.js      the checks in C2, C6, C9; Server.test.js has C3
```

`npm run preview`, then `http://localhost:8080`: it sends the same headers as Caddy, so anything the security policy blocks shows up here.
