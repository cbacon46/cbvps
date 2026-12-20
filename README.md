# cbvps

The server repo for the VPS: host setup, the Caddy config every site shares, the deploy engine for this repo and every project on the server, the landing page at [cbvps.tech](https://cbvps.tech), and a private admin page reached by SSH tunnel. Decisions and steps are in [docs/host.md](docs/host.md) (the server), [docs/plan.md](docs/plan.md) (the landing page) and [docs/admin.md](docs/admin.md) (the admin page).

- `npm test`: run the checks
- `npm run preview`: look at the landing page at `http://localhost:8080`
- `npm run preview:admin`: look at the admin page with made-up projects
- `npm run admin`: open the live admin page through an SSH tunnel
- `npm run new-project -- <name> <folder> [--static]`: write a starting `deploy/` folder into a new project's repo
