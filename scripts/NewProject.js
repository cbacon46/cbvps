// @ts-check
// Writes a starting deploy/ folder into a project's repo from template/ (host.md H27, projects.md):
//   npm run new-project -- <name> <folder> [--static]
// <folder> is the project's repo on this computer. --static is for a project with no server: Caddy serves its public/
// folder (H24). It never overwrites: it stops when the folder already has a deploy/. It prints what is left to do.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMPLATE = fileURLToPath(new URL('../template/', import.meta.url));
/** The names engine/add-site takes. */
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,30}$/;
const TAKEN = /^(cbvps(-.*)?|admin|www|server)$/;

/**
 * Every file under a folder, as paths from it with forward slashes, sorted.
 * @param {string} dir
 * @returns {string[]}
 */
function filesUnder(dir) {
  /** @type {string[]} */
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) found.push(...filesUnder(join(dir, entry.name)).map((file) => `${entry.name}/${file}`));
    else found.push(entry.name);
  }
  return found.sort();
}

/**
 * Writes the template's files into the folder.
 * @param {{ name: string, folder: string, isStatic?: boolean }} options folder: the project's repo
 * @returns {string[]} their paths from it
 */
export function newProject({ name, folder, isStatic = false }) {
  if (!NAME_PATTERN.test(name) || TAKEN.test(name)) {
    throw new Error(`"${name}" can't be a project name: up to 31 lowercase letters, digits and dashes, starting with a letter, and not cbvps, cbvps-<anything>, admin, www or server.`);
  }
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`${folder} isn't a folder.`);
  if (existsSync(join(folder, 'deploy'))) throw new Error(`${join(folder, 'deploy')} already exists; nothing was written.`);

  /** @type {Record<string, string>} */
  const values = { NAME: name, TITLE: name[0].toUpperCase() + name.slice(1).replaceAll('-', ' ') };
  const template = join(TEMPLATE, isStatic ? 'static' : 'app');
  const written = filesUnder(template);
  for (const file of written) {
    const text = readFileSync(join(template, file), 'utf8').replace(/\{\{([A-Z]+)\}\}/g, (whole, key) => values[key] ?? whole);
    mkdirSync(dirname(join(folder, file)), { recursive: true });
    // LF line endings, whatever this computer's git settings made of the template (.gitattributes).
    writeFileSync(join(folder, file), text.replaceAll('\r\n', '\n'));
  }
  return written;
}

/**
 * What is left to do after the files are written, as lines to print.
 * @param {string} name @param {boolean} isStatic
 */
export function nextSteps(name, isStatic) {
  return [
    '',
    'Left to do:',
    isStatic
      ? '1. Put the site in public/, look over deploy/app.conf, commit and push.'
      : '1. Set START in deploy/app.conf. The app must listen on HOST and PORT from its environment and answer HEALTH_PATH with a 200. Name its settings in .env.example, commit and push.',
    '2. On the server:',
    `     sudo add-site ${name} git@github.com:<owner>/<repo>.git [branch]`,
    '   It says when a DNS record is needed, and waits while you add the deploy key and the settings.',
  ];
}

/** @param {string[]} args */
function main(args) {
  const isStatic = args.includes('--static');
  const plain = args.filter((arg) => arg !== '--static');
  if (plain.length !== 2 || plain.some((arg) => arg.startsWith('-'))) {
    throw new Error('Usage: npm run new-project -- <name> <folder> [--static]');
  }
  const [name, path] = plain;
  const folder = resolve(path);
  const written = newProject({ name, folder, isStatic });
  console.log([`Wrote into ${folder}:`, ...written.map((file) => `  ${file}`), ...nextSteps(name, isStatic)].join('\n'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
