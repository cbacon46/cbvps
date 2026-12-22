# cbvps

Turns a fresh Ubuntu server into a place to deploy your projects to. Push to a project's branch and it is live a minute later, on its own subdomain, with HTTPS.

- **One config file, one command** to install ([docs/install.md](docs/install.md))
- **Safe deploys:** each commit is built and tested in a folder of its own and only then switched to. If it isn't healthy, the server goes back by itself. Going back by hand is one click
- **A switch per project** for whether new commits deploy by themselves
- **An admin page** at `https://admin.<your domain>`, opened with a passkey: what is up, what needs you, uptime and response times, every deploy's log
- **Alerts** when a site goes down, a deploy or backup fails, or the disk fills
- **Encrypted backups** off the server every night, and `cbvps restore` to bring a project back, onto a new server too
- **Staging and production** on separate servers: `npm run promote` sends what staging runs to production
- Projects are plain services in locked-down accounts of their own. Node apps and static sites; no containers

It is bash, Caddy, systemd and Node's own modules. There are no packages to install.

| | |
|---|---|
| [docs/install.md](docs/install.md) | installing, day to day, backups, production, moving a v1 server over |
| [docs/projects.md](docs/projects.md) | what a project's repo needs: a file of a few lines |
| [docs/host.md](docs/host.md) | how the server works, and why |
| [docs/admin.md](docs/admin.md) | the admin page, and who gets in |
| [docs/releasing.md](docs/releasing.md) | making a version |

In a clone of this repo:
- `npm test`: the checks. `test/install/run`: an install on a throwaway server (Docker)
- `npm run preview`, `npm run preview:admin`: the plain page at the bare domain, and the admin page with made-up projects
- `npm run admin -- [server]`: a live admin page over SSH
- `npm run promote -- <name> <folder>`: send what staging runs to production
- `npm run new-project -- <name> <folder> [--static]`: a starting `deploy/` folder for a project
