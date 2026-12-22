// @ts-check
// Writes a deploy/ folder into a project's repo from template/ (host.md H27), so a new project starts from files that
// already meet the contract (host.md §3):
//   npm run new-project -- <name> <folder> [--static] [--port <number>] [--branch <branch>]
// <folder> is the project's repo on this computer. --static is for a project with no server: Caddy serves its public/
// folder (H24). The port defaults to the next one after those in host.md §2, the branch to master. It never
// overwrites: it stops when the folder already has a deploy/. It prints what is left to do.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));
/** The engine's NAME_PATTERN (engine/deploy.sh), and not the server repo's own name. */
const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const FIRST_PORT = 3001;

/**
 * The ports in the project list of host.md §2: the last cell of each row that starts with a subdomain.
 * @param {string} hostDoc
 */
export function usedPorts(hostDoc) {
  const section = hostDoc.split(/^## /m).find((part) => part.startsWith('2. Projects')) ?? '';
  return [...section.matchAll(/^\| `[a-z0-9-]+\.[a-z0-9.-]+` \|.*\| (\d+) \|$/gm)].map((match) => Number(match[1]));
}

/**
 * The next port to take: one past the highest in host.md §2.
 * @param {string} hostDoc
 */
export function nextPort(hostDoc) {
  return Math.max(FIRST_PORT - 1, ...usedPorts(hostDoc)) + 1;
}

/**
 * Every file under a folder, as paths from it with forward slashes, sorted.
 * @param {string} dir
 * @returns {string[]}
 */
function filesUnder(dir) {
  /** @type {string[]} */
  const found = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...filesUnder(path).map((file) => `${entry}/${file}`));
    else found.push(entry);
  }
  return found.sort();
}

/**
 * @typedef {object} NewProject
 * @property {string} name
 * @property {string} folder the project's repo
 * @property {boolean} [isStatic]
 * @property {number} [port] left out, the next free one; never used by a static project
 * @property {string} [branch]
 * @property {string} [repo] this repo, for the tests
 */

/**
 * Writes the template's files into the folder and returns their paths from it, and the values filled in.
 * @param {NewProject} options
 */
export function newProject({ name, folder, isStatic = false, port, branch = 'master', repo = REPO }) {
  if (!NAME_PATTERN.test(name) || name === 'cbvps' || name.startsWith('cbvps-')) {
    throw new Error(`"${name}" can't be a project name: lowercase letters, digits and dashes, starting with a letter, and not cbvps or cbvps-<anything>.`);
  }
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`${folder} isn't a folder.`);
  if (existsSync(join(folder, 'deploy'))) throw new Error(`${join(folder, 'deploy')} already exists; nothing was written.`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)) throw new Error(`"${branch}" can't be a branch name.`);
  const hostDoc = readFileSync(join(repo, 'docs', 'host.md'), 'utf8');
  const chosen = port ?? nextPort(hostDoc);
  if (!isStatic) {
    if (!Number.isInteger(chosen) || chosen < 1024 || chosen > 65535) throw new Error(`"${chosen}" can't be a port: a number from 1024 to 65535.`);
    if (usedPorts(hostDoc).includes(chosen)) throw new Error(`Port ${chosen} is already taken (docs/host.md §2).`);
  }
  const domain = /^DOMAIN=(.+)$/m.exec(readFileSync(join(repo, 'host', 'host.conf'), 'utf8'))?.[1].trim();
  if (!domain) throw new Error('host/host.conf has no DOMAIN.');

  /** @type {Record<string, string>} */
  const values = { NAME: name, PORT: String(chosen), BRANCH: branch, DOMAIN: domain };
  const template = join(repo, 'template', isStatic ? 'static' : 'app');
  /** @type {string[]} */
  const written = [];
  for (const file of filesUnder(template)) {
    const target = file.replaceAll('__NAME__', name);
    const text = readFileSync(join(template, file), 'utf8').replace(/\{\{([A-Z]+)\}\}/g, (whole, key) => values[key] ?? whole);
    mkdirSync(dirname(join(folder, target)), { recursive: true });
    // LF line endings, whatever this computer's git settings made of the template (.gitattributes).
    writeFileSync(join(folder, target), text.replaceAll('\r\n', '\n'));
    written.push(target);
  }
  return { written, name, domain, port: isStatic ? null : chosen, branch, isStatic };
}

/**
 * What is left to do after the files are written, as lines to print.
 * @param {ReturnType<typeof newProject>} made
 */
export function nextSteps({ name, domain, port, branch, isStatic }) {
  const lines = [
    '',
    'Left to do:',
    isStatic
      ? `1. Put the site in public/ (Caddy serves that folder only), commit deploy/ and push it to ${branch}.`
      : `1. The app must listen on HOST and PORT from its environment and answer GET /healthz with a 200. Add a backup or install hook if it needs one (cbvps docs/host.md §3), commit deploy/ and push it to ${branch}.`,
    '2. In the cbvps repo, add the project and merge:',
    `     docs/host.md §2:    | \`${name}.${domain}\` | <Title> | \`<owner>/<repo>\` | ${port ?? '–'} |`,
    `     public/Index.html:  a <li> for https://${name}.${domain}/ (copy an existing one)`,
    '3. On the server:',
    `     sudo add-site ${name} ${port ?? 'static'} git@github.com:<owner>/<repo>.git${branch === 'master' ? '' : ` ${branch}`}`,
    '   It says when a DNS record is needed, and waits while you add the deploy key and the settings.',
  ];
  return lines;
}

/** @param {string[]} args */
function main(args) {
  /** @type {string[]} */
  const plain = [];
  let isStatic = false;
  /** @type {number | undefined} */
  let port;
  /** @type {string | undefined} */
  let branch;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--static') isStatic = true;
    else if (arg === '--port') port = Number(args[++index]);
    else if (arg === '--branch') branch = args[++index];
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}.`);
    else plain.push(arg);
  }
  if (plain.length !== 2) {
    throw new Error('Usage: npm run new-project -- <name> <folder> [--static] [--port <number>] [--branch <branch>]');
  }
  const folder = resolve(plain[1]);
  const made = newProject({ name: plain[0], folder, isStatic, port, branch });
  console.log(`Wrote into ${folder}:`);
  for (const file of made.written) console.log(`  ${relative(folder, join(folder, file)).replaceAll('\\', '/')}`);
  for (const line of nextSteps(made)) console.log(line);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
