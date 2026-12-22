// @ts-check
// Sends what staging runs to production (host.md H35): `npm run promote -- <name> <folder>`, where <folder> is the
// project's repo on this computer. It asks the staging server which commit it runs and whether that is healthy, shows
// what is new, and moves the project's `production` branch to that commit, only ever forward. The production server
// follows that branch: it deploys by itself with auto update on, or when you press Deploy.
// It uses your own ssh and git sign-in, and the server called `staging` in servers.conf. Neither server can do this:
// they hold no credential for each other. --yes skips the question.
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findServer, readServers } from './Servers.js';

const BRANCH = 'production';
/** The monitor looks every minute; older than this, nobody knows how the project is. */
const MAX_AGE_S = 300;
/** Between the files in what the server sends back; nothing in them holds it. */
const SEPARATOR = '---- cbvps ----';

/**
 * What to run on the server: it only reads, and needs no sudo.
 * @param {string} name a checked project name
 */
export function remoteCommand(name) {
  const files = [`/var/lib/cbvps/status/cbvps/snapshot`, `/var/lib/cbvps/status/${name}/snapshot`, `/var/lib/cbvps-monitor/${name}.json`];
  return files.map((file) => `cat ${file}; echo '${SEPARATOR}'`).join('; ');
}

/** Commit subjects are shown without what moves the cursor or turns text around: one could hide itself, or another. */
const HIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** @param {string} snapshot @param {string} key */
const valueOf = (snapshot, key) => new RegExp(`^${key}=(.*)$`, 'm').exec(snapshot)?.[1].trim() ?? '';

/**
 * The commit staging runs, when it may go to production; otherwise an error saying why not.
 * @param {string} answer what remoteCommand printed
 * @param {string} name
 * @param {number} now seconds
 */
export function readyCommit(answer, name, now) {
  const [server = '', project = '', monitor = ''] = answer.split(`${SEPARATOR}\n`);
  if (valueOf(server, 'ENVIRONMENT') !== 'staging') throw new Error('The server called staging in servers.conf isn\'t a staging server, or cbvps isn\'t installed there.');
  const commit = valueOf(project, 'COMMIT');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Staging hasn't deployed ${name}.`);
  if (valueOf(project, 'PARKED')) throw new Error(`${name} is parked on staging, so nobody has seen ${commit.slice(0, 7)} running.`);
  if (valueOf(project, 'STATIC') === '1') return commit;
  let record;
  try {
    record = JSON.parse(monitor);
  } catch {
    record = null;
  }
  if (typeof record?.checked !== 'number' || now - record.checked > MAX_AGE_S) throw new Error(`Staging's monitor hasn't looked at ${name} lately. See: cbvps doctor, on the server.`);
  if (record.up !== true) throw new Error(`${name} isn't healthy on staging: ${typeof record.detail === 'string' ? record.detail : 'not known'}.`);
  return commit;
}

/** @param {string} folder @param {string[]} args */
function git(folder, ...args) {
  const run = spawnSync('git', args, { cwd: folder, encoding: 'utf8' });
  if (run.error) throw new Error(`git didn't start: ${run.error.message}`);
  return { ok: run.status === 0, out: run.stdout.trim(), error: run.stderr.trim() };
}

/** @param {string} folder @param {string[]} args */
function mustGit(folder, ...args) {
  const run = git(folder, ...args);
  if (!run.ok) throw new Error(run.error || `git ${args[0]} failed.`);
  return run.out;
}

/**
 * What would change on production.
 * @param {string} folder the project's repo @param {string} commit
 * @returns {{ from: string, commits: string[] }} from is empty the first time; no commits: nothing to do
 */
export function plan(folder, commit) {
  mustGit(folder, 'fetch', '--quiet', 'origin');
  if (!git(folder, 'cat-file', '-e', `${commit}^{commit}`).ok) throw new Error(`${folder} doesn't have ${commit.slice(0, 7)}, which staging runs. Is it this project's repo?`);
  // Asked of the remote, not of what an earlier fetch left here: the branch may have been deleted since.
  const from = mustGit(folder, 'ls-remote', 'origin', `refs/heads/${BRANCH}`).split('\t')[0];
  if (!from) return { from: '', commits: mustGit(folder, 'log', '-1', '--format=%h %s', commit).replace(HIDDEN, '').split('\n') };
  if (from === commit) return { from, commits: [] };
  if (!git(folder, 'merge-base', '--is-ancestor', from, commit).ok) {
    throw new Error(git(folder, 'merge-base', '--is-ancestor', commit, from).ok
      ? `Production has ${from.slice(0, 7)}, which is newer than staging's ${commit.slice(0, 7)}. To go back, deploy the older commit on the production server.`
      : `Production has commits staging's ${commit.slice(0, 7)} doesn't (${from.slice(0, 7)}). Bring them into the branch staging follows first.`);
  }
  return { from, commits: mustGit(folder, 'log', '--format=%h %s', `${from}..${commit}`).replace(HIDDEN, '').split('\n') };
}

/** Moves the branch. Without force, so git itself refuses anything but forward. @param {string} folder @param {string} commit */
export function moveBranch(folder, commit) {
  mustGit(folder, 'push', '--quiet', 'origin', `${commit}:refs/heads/${BRANCH}`);
}

/** @param {string[]} args */
async function main(args) {
  const yes = args.includes('--yes');
  const [name, path, ...rest] = args.filter((arg) => arg !== '--yes');
  if (!path || rest.length || !/^[a-z][a-z0-9-]*$/.test(name)) throw new Error('Usage: npm run promote -- <name> <folder of its repo> [--yes]');
  const folder = resolve(path);
  const staging = findServer(readServers(), 'staging');
  const ssh = spawnSync('ssh', [staging.target, remoteCommand(name)], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] });
  if (ssh.error) throw new Error(`ssh didn't start: ${ssh.error.message}`);
  // cat fails for a file that isn't there, which readyCommit explains; 255 is ssh's own failure.
  if (ssh.status === 255) throw new Error(`Couldn't reach ${staging.target}.`);
  const commit = readyCommit(ssh.stdout, name, Date.now() / 1000);
  const { from, commits } = plan(folder, commit);
  if (commits.length === 0) {
    console.log(`Production already has ${commit.slice(0, 7)}, what staging runs.`);
    return;
  }
  console.log(from ? `New on production (${from.slice(0, 7)} -> ${commit.slice(0, 7)}):` : `The first commit on production:`);
  for (const line of commits) console.log(`  ${line}`);
  if (!yes) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await terminal.question(`Send ${name} to production? [y/N] `);
    terminal.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log('Nothing was sent.');
      return;
    }
  }
  moveBranch(folder, commit);
  console.log(`${BRANCH} is at ${commit.slice(0, 7)}. The production server shows it within a minute, and deploys it if auto update is on; otherwise press Deploy there.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
