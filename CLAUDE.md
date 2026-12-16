# cbvps.tech Landing Page

The page at `https://cbvps.tech`: a list of the projects running on the VPS, each a link to its subdomain. Static HTML and CSS that Caddy serves directly, with no JavaScript, no build step, and no packages.

## Source of Truth
Every decision is in `docs/plan.md` (C1–C10). Read it before starting work. The VPS itself (Caddy, DNS, firewall) is set up in the dndsheets repo's `docs/vps.md`.

## Rules for Claude
- If the work needs a decision changed, **stop and ask**. Once the change is agreed, update the decision table in `docs/plan.md`.
- **Never add a package**, a script on the page, or a file from another host (C2, C9). Ask first if something seems to need one.
- **Adding a project** means a row in the projects table (plan §3) and a `<li>` in `public/Index.html`, together; the tests check they match.
- Deploying needs `sudo` on the VPS, which only the user can type. Hand the user the commands from plan §4 and §5; don't plan on running them yourself.

## Commands
- `npm run preview`: serve `public/` at `http://localhost:8080` with the same headers as Caddy
- `npm test`: run the checks (`node --test`)
- No `npm install`: there are no packages

## Project Layout
```
public/       what Caddy serves: Index.html, Favicon.svg, css/
scripts/      Preview.js; vps/ holds the Caddy site file the deploy installs
test/         checks on the page and the Caddy file
docs/         plan.md
deploy.sh     the deploy, run on the VPS with sudo
```

## Code Standards
- **Modules:** ES modules (`"type": "module"`), Node built-ins only
- **Style:** 2-space indent (tabs in `*.caddy`, as `caddy fmt` writes them), single quotes, semicolons, LF line endings (enforced by `.editorconfig` and `.gitattributes`). No formatter
- **Types:** `// @ts-check` at the top of JS files; JSDoc types on functions

### Naming
| What | Style |
|---|---|
| JS, CSS, HTML, and SVG files | `PascalCase` (`Site.css`) |
| Folders | lowercase |
| Server config files | lowercase, named for the site (`cbvps.caddy`) |
| Variables and functions | `camelCase` |
| Constants | `UPPER_SNAKE_CASE` |
| CSS classes | `kebab-case` |

**Paths must match the file name's capitalization exactly.** Windows ignores capitalization in file names; Linux (the VPS) does not. The tests check every file the page uses.

### Page
- No `<script>`, `<style>`, `style=`, or `on*=` attributes; the security policy (`default-src 'self'`) blocks them.
- Links to the page's own files are relative (`css/Site.css`), so it also opens straight from disk.

## Testing
- `node:test` only. The checks are in `test/Site.test.js`.

## Git
- One branch per piece of work (`feature/add-project-x`).
- Commit messages: a short summary written as a command, with a body explaining why when that isn't obvious.
- No attribution lines in commit messages or pull requests: no `Co-Authored-By` trailer and no "Generated with Claude Code" footer.
- Run `npm test` before every commit.
