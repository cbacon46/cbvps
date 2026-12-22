// @ts-check
// Reads what the engine writes (admin.md §3.1, §3.2) and the request files the admin writes (§3.3). Everything is read
// as text, never run, and checked line by line: a missing, half-written or garbled file gives "not known", never an
// error, so a page always renders.
import { lstat, readFile } from 'node:fs/promises';
import { NAME_PATTERN, SERVER_NAME } from './Paths.js';

/** A file bigger than this isn't one the engine wrote; only its start is read. */
const MAX_FILE = 64 * 1024;
/** The engine keeps 20 history lines (A7) and 20 commits (§3.1). */
export const HISTORY_SIZE = 20;
const HEX40 = /^[0-9a-f]{40}$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
/** Unit names from `units`: a letter or digit first, so none can be read as an option. */
const UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,200}$/;
const TRIGGERS = ['timer', 'hand', 'admin'];
const ACTIONS = ['deploy', 'redeploy', 'rollback', 'restart', 'park'];

/**
 * @typedef {object} Snapshot
 * @property {string | null} commit 40 hex, or null when missing or garbled
 * @property {string | null} commitDate
 * @property {string | null} subject
 * @property {string | null} branch
 * @property {number | null} port
 * @property {string | null} healthPath
 * @property {boolean} isStatic no service: Caddy serves its files (host.md H24)
 * @property {string | null} parked when it was parked (host.md H23), or null
 * @property {number | null} waiting
 * @property {string | null} hold
 * @property {string | null} failed
 * @property {string | null} updated
 *
 * @typedef {{ hash: string, date: string, subject: string }} Commit
 *
 * @typedef {object} HistoryEntry
 * @property {string} start ISO 8601, UTC
 * @property {'timer' | 'hand' | 'admin'} trigger
 * @property {'deploy' | 'redeploy' | 'rollback' | 'restart' | 'park'} action
 * @property {string} from
 * @property {string} to
 * @property {'ok' | 'failed'} result
 * @property {string} step
 * @property {number} seconds
 *
 * @typedef {{ action: string, trigger: string, start: string }} Running
 *
 * @typedef {object} ProjectStatus
 * @property {string} name
 * @property {boolean} isServer the server repo's row (A13)
 * @property {Snapshot | null} snapshot null when the engine hasn't written one yet
 * @property {Commit[]} commits newest first
 * @property {string[]} units
 * @property {HistoryEntry[]} history newest first
 * @property {Running | null} running
 * @property {boolean} queued a request file is waiting
 */

/**
 * A file's text, or null when it can't be read for any reason.
 * @param {string} path
 */
async function readText(path) {
  try {
    const buffer = await readFile(path);
    return buffer.subarray(0, MAX_FILE).toString('utf8');
  } catch {
    return null;
  }
}

/** @param {string | null} text */
function lines(text) {
  return text === null ? [] : text.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line !== '');
}

/**
 * The projects in /etc/cbvps/sites, in order, as the engine reads them: `#` comments and blank lines skipped, names
 * that don't match NAME_PATTERN skipped, each once. The server repo has its own row, so its name is skipped too.
 * @param {import('./Paths.js').Paths} paths
 */
export async function readSites(paths) {
  /** @type {string[]} */
  const names = [];
  for (const line of lines(await readText(paths.sites))) {
    const name = line.trim();
    if (name.startsWith('#') || !NAME_PATTERN.test(name) || name === SERVER_NAME || names.includes(name)) continue;
    names.push(name);
  }
  return names;
}

/**
 * `KEY=value` lines (§3.1). Values are checked one by one: a bad value is null, the rest still show.
 * @param {string} text
 * @returns {Snapshot}
 */
export function parseSnapshot(text) {
  /** @type {Map<string, string>} */
  const values = new Map();
  for (const line of lines(text)) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (match) values.set(match[1], match[2]);
  }
  /** @param {string} key */
  const plain = (key) => (values.get(key) ? /** @type {string} */ (values.get(key)) : null);
  /** @param {string} key */
  const hash = (key) => {
    const value = values.get(key) ?? '';
    return HEX40.test(value) ? value : null;
  };
  /** @param {string} key @param {number} min @param {number} max */
  const number = (key, min, max) => {
    const value = values.get(key) ?? '';
    const parsed = Number(value);
    return /^\d+$/.test(value) && parsed >= min && parsed <= max ? parsed : null;
  };
  const healthPath = values.get('HEALTH_PATH') ?? '';
  return {
    commit: hash('COMMIT'),
    commitDate: plain('COMMIT_DATE'),
    subject: plain('SUBJECT'),
    branch: plain('BRANCH'),
    port: number('PORT', 1, 65535),
    // Only a plain path: it goes into a request line.
    healthPath: /^\/[\x21-\x7e]{0,500}$/.test(healthPath) ? healthPath : null,
    isStatic: values.get('STATIC') === '1',
    parked: UTC_TIME.test(values.get('PARKED') ?? '') ? /** @type {string} */ (values.get('PARKED')) : null,
    waiting: number('WAITING', 0, Number.MAX_SAFE_INTEGER),
    hold: hash('HOLD'),
    failed: hash('FAILED'),
    updated: plain('UPDATED'),
  };
}

/**
 * `<hash>\t<date>\t<subject>` lines, newest first (§3.1).
 * @param {string} text
 * @returns {Commit[]}
 */
export function parseCommits(text) {
  /** @type {Commit[]} */
  const commits = [];
  for (const line of lines(text)) {
    const [hash, date = '', ...subject] = line.split('\t');
    if (!HEX40.test(hash) || commits.some((commit) => commit.hash === hash)) continue;
    commits.push({ hash, date, subject: subject.join(' ') });
  }
  return commits.slice(0, HISTORY_SIZE);
}

/**
 * One unit name per line (§3.1).
 * @param {string} text
 */
export function parseUnits(text) {
  return [...new Set(lines(text).map((line) => line.trim()).filter((line) => UNIT_PATTERN.test(line)))];
}

/**
 * Tab-separated lines, oldest first in the file (§3.2); returned newest first. A line that doesn't fit is skipped.
 * @param {string} text
 * @returns {HistoryEntry[]}
 */
export function parseHistory(text) {
  /** @type {HistoryEntry[]} */
  const entries = [];
  for (const line of lines(text)) {
    const fields = line.split('\t');
    if (fields.length !== 8) continue;
    const [start, trigger, action, from, to, result, step, seconds] = fields;
    if (!UTC_TIME.test(start) || Number.isNaN(Date.parse(start))) continue;
    if (!TRIGGERS.includes(trigger) || !ACTIONS.includes(action)) continue;
    if (!(from === '' || HEX40.test(from)) || !(to === '' || HEX40.test(to))) continue;
    if (result !== 'ok' && result !== 'failed') continue;
    if (!/^[a-z]{0,20}$/.test(step) || !/^\d{1,9}$/.test(seconds)) continue;
    entries.push({
      start,
      trigger: /** @type {HistoryEntry['trigger']} */ (trigger),
      action: /** @type {HistoryEntry['action']} */ (action),
      from,
      to,
      result,
      step,
      seconds: Number(seconds),
    });
  }
  return entries.slice(-HISTORY_SIZE).reverse();
}

/**
 * Start times are to the second, so deploys in quick succession share one (a timer pass, then a rollback by hand).
 * A link to an entry names its start and which of the entries with that start it is, counted from the oldest, which
 * stays the same as new lines are added.
 * @param {HistoryEntry[]} history newest first
 * @param {number} index the entry's place in it
 */
export function entryNumber(history, index) {
  const { start } = history[index];
  return history.slice(index).filter((entry) => entry.start === start).length;
}

/**
 * The entry a deploy-log link names (entryNumber), or undefined.
 * @param {HistoryEntry[]} history newest first
 * @param {string} start
 * @param {number} number 1 for the oldest entry with that start
 */
export function findEntry(history, start, number) {
  const same = history.filter((entry) => entry.start === start).reverse();
  return same[number - 1];
}

/**
 * `<action>\t<trigger>\t<start>` (§3.1). A marker that is there but garbled still means "running".
 * @param {string} text
 * @returns {Running}
 */
export function parseRunning(text) {
  const [action = '', trigger = '', start = ''] = (lines(text)[0] ?? '').split('\t');
  return {
    action: ACTIONS.includes(action) ? action : 'deploy',
    trigger: TRIGGERS.includes(trigger) ? trigger : '',
    start: UTC_TIME.test(start) ? start : '',
  };
}

/**
 * True when something is at the path (not following a symlink).
 * @param {string} path
 */
async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Everything the engine and the spool folder say about one project. Only for a name already checked (knownName).
 * @param {import('./Paths.js').Paths} paths
 * @param {string} name
 * @returns {Promise<ProjectStatus>}
 */
export async function readProject(paths, name) {
  const folder = paths.status(name);
  const [snapshot, commits, units, history, running, queued] = await Promise.all([
    readText(`${folder}/snapshot`),
    readText(`${folder}/commits`),
    readText(`${folder}/units`),
    readText(`${folder}/history`),
    readText(`${folder}/running`),
    exists(paths.request(name)),
  ]);
  return {
    name,
    isServer: name === SERVER_NAME,
    snapshot: snapshot === null ? null : parseSnapshot(snapshot),
    commits: commits === null ? [] : parseCommits(commits),
    units: units === null ? [] : parseUnits(units),
    history: history === null ? [] : parseHistory(history),
    running: running === null ? null : parseRunning(running),
    queued,
  };
}

/**
 * The name, when it is the server repo or a project in /etc/cbvps/sites (admin.md §2), checked before it is used in
 * any path or command; otherwise null.
 * @param {import('./Paths.js').Paths} paths
 * @param {string} name
 */
export async function knownName(paths, name) {
  if (!NAME_PATTERN.test(name)) return null;
  if (name === SERVER_NAME) return name;
  return (await readSites(paths)).includes(name) ? name : null;
}

/**
 * @typedef {{ hash: string, subject: string | null, note: string, at: string, source: 'history' | 'branch' }} RollbackChoice
 */

/**
 * What a project can roll back to (A17): the commits in its history, newest first, then the branch's last 20 commits,
 * each with its subject where one is known. Nothing else can be chosen.
 * @param {ProjectStatus} project
 * @returns {RollbackChoice[]}
 */
export function rollbackChoices(project) {
  if (project.isServer) return [];
  /** @type {Map<string, string>} */
  const subjects = new Map(project.commits.map((commit) => [commit.hash, commit.subject]));
  if (project.snapshot?.commit && project.snapshot.subject !== null) {
    subjects.set(project.snapshot.commit, project.snapshot.subject);
  }
  /** @type {RollbackChoice[]} */
  const choices = [];
  for (const entry of project.history) {
    /** @type {Array<[string, string]>} */
    const mentioned = [
      [entry.to, `${entry.action} ${entry.result === 'ok' ? 'ok' : 'failed'}`],
      [entry.from, `running before a ${entry.action}`],
    ];
    for (const [hash, what] of mentioned) {
      if (!hash || choices.some((choice) => choice.hash === hash)) continue;
      choices.push({ hash, subject: subjects.get(hash) ?? null, note: what, at: entry.start, source: 'history' });
    }
  }
  for (const commit of project.commits) {
    choices.push({ hash: commit.hash, subject: commit.subject, note: 'committed', at: commit.date, source: 'branch' });
  }
  return choices;
}
