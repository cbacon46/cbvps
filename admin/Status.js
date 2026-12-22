// @ts-check
// Reads what the engine writes (formats.md §1) and the request files the admin writes (§3). Everything is read as
// text, never run, and checked line by line: a missing, half-written or garbled file gives "not known", never an error,
// so a page always renders.
import { lstat, readFile } from 'node:fs/promises';
import { NAME_PATTERN, SERVER_NAME } from './Paths.js';

/** A file bigger than this isn't one the engine wrote; only its start is read. */
const MAX_FILE = 64 * 1024;
/** The engine keeps 20 history lines and 20 commits (formats.md §1). */
export const HISTORY_SIZE = 20;
const HEX40 = /^[0-9a-f]{40}$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
/** Unit names from `units`: a letter or digit first, so none can be read as an option. */
const UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,200}$/;
const TRIGGERS = ['timer', 'hand', 'admin'];
const ACTIONS = ['deploy', 'redeploy', 'rollback', 'restart', 'park', 'settings', 'restore'];
/** One of the values a setting can be changed to (projects.md §1). */
const CHOICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/;
/** An install of security updates that has run for longer was cut off: its unit's two hours, and time to stop. */
const UPDATES_MAX = 2.5 * 3600 * 1000;
/** A deploy's log (formats.md §2): checked before it is used in a path. */
export const LOG_PATTERN = /^\d{8}T\d{6}Z-\d+\.log$/;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
/** The only addresses the page links to besides the sites: a repo on GitHub. */
const REPO_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_-][A-Za-z0-9._-]*?)(?:\.git)?\/?$/;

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
 * @property {string | null} title
 * @property {string | null} site its host name
 * @property {boolean} isPrivate behind a password (host.md H25)
 * @property {string | null} repoUrl https://github.com/<owner>/<repo>, or null
 * @property {boolean | null} autoUpdate host.md H33; null when not known
 * @property {string | null} needs why it can't be deployed at all
 * @property {number | null} disk bytes
 * @property {string | null} version the rest are cbvps's own
 * @property {string | null} latest a newer version its channel offers
 * @property {string | null} channel
 * @property {'staging' | 'production' | null} environment
 * @property {string | null} domain
 * @property {'web' | 'ssh' | null} adminAccess
 * @property {boolean} backups set up
 * @property {boolean} alerts set up
 * @property {boolean} setupNeeded
 * @property {string | null} defaultSite the project chosen for the bare domain (host.md H42), up or not
 * @property {string | null} domainSite the project the bare domain shows now
 *
 * @typedef {{ hash: string, date: string, subject: string }} Commit
 *
 * @typedef {object} HistoryEntry
 * @property {string} start ISO 8601, UTC
 * @property {'timer' | 'hand' | 'admin'} trigger
 * @property {string} action one of ACTIONS
 * @property {string} from
 * @property {string} to
 * @property {'ok' | 'failed'} result
 * @property {string} step
 * @property {number} seconds
 * @property {'' | 'rolled-back' | 'kept'} note what the engine did when the health check failed
 * @property {string} log its file, or empty (a line from v1)
 *
 * @typedef {object} Setting
 * @property {string} name
 * @property {'set' | 'empty' | 'missing' | 'default'} state default: not on the server, and it needn't be
 * @property {string | null} value only when it is one of its choices; no other value is ever here
 * @property {string[]} choices what this page can change it to (host.md H41); empty for most
 *
 * @typedef {{ action: string, trigger: string, start: string }} Running
 * @typedef {{ at: string, result: 'running' | 'ok' | 'failed', detail: string }} Updates
 *
 * @typedef {object} ProjectStatus
 * @property {string} name
 * @property {boolean} isServer cbvps itself (A13)
 * @property {Snapshot | null} snapshot null when the engine hasn't written one yet
 * @property {Commit[]} commits newest first
 * @property {string[]} units
 * @property {Setting[]} settings
 * @property {{ at: string, ok: boolean, detail: string } | null} backup the last run; cbvps's own only
 * @property {Updates | null} updates the last install of security updates asked for here; cbvps's own only
 * @property {HistoryEntry[]} history newest first
 * @property {Running | null} running a deploy, or on cbvps itself an install of security updates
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
 * that don't match NAME_PATTERN skipped, each once. cbvps has a page of its own, so its name is skipped too.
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
 * `KEY=value` lines (formats.md §1). Values are checked one by one: a bad value is null, the rest still show.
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
  const repo = REPO_PATTERN.exec(values.get('REPO_URL') ?? '')?.[1];
  const diskKb = number('DISK_KB', 0, 2 ** 42);
  const environment = values.get('ENVIRONMENT');
  const access = values.get('ADMIN_ACCESS');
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
    title: plain('TITLE'),
    site: HOST_PATTERN.test(values.get('SITE') ?? '') ? plain('SITE') : null,
    isPrivate: values.get('PRIVATE') === '1',
    repoUrl: repo ? `https://github.com/${repo}` : null,
    autoUpdate: values.get('AUTO_UPDATE') === 'on' ? true : values.get('AUTO_UPDATE') === 'off' ? false : null,
    needs: plain('NEEDS'),
    disk: diskKb === null ? null : diskKb * 1024,
    version: plain('VERSION'),
    latest: plain('LATEST'),
    channel: plain('CHANNEL'),
    environment: environment === 'staging' || environment === 'production' ? environment : null,
    domain: HOST_PATTERN.test(values.get('DOMAIN') ?? '') ? plain('DOMAIN') : null,
    adminAccess: access === 'web' || access === 'ssh' ? access : null,
    backups: values.get('BACKUPS') === '1',
    alerts: values.get('ALERTS') === '1',
    setupNeeded: values.get('SETUP_NEEDED') === '1',
    defaultSite: NAME_PATTERN.test(values.get('DEFAULT_SITE') ?? '') ? plain('DEFAULT_SITE') : null,
    domainSite: NAME_PATTERN.test(values.get('DOMAIN_SITE') ?? '') ? plain('DOMAIN_SITE') : null,
  };
}

/**
 * `<hash>\t<date>\t<subject>` lines, newest first (formats.md §1).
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
 * One unit name per line (formats.md §1).
 * @param {string} text
 */
export function parseUnits(text) {
  return [...new Set(lines(text).map((line) => line.trim()).filter((line) => UNIT_PATTERN.test(line)))];
}

/**
 * Tab-separated lines, oldest first in the file (formats.md §1); returned newest first. A line that doesn't fit is skipped.
 * @param {string} text
 * @returns {HistoryEntry[]}
 */
export function parseHistory(text) {
  /** @type {HistoryEntry[]} */
  const entries = [];
  for (const line of lines(text)) {
    const fields = line.split('\t');
    // Ten fields; eight in a line from v1, which has no note and no log.
    if (fields.length !== 10 && fields.length !== 8) continue;
    const [start, trigger, action, from, to, result, step, seconds, note = '', log = ''] = fields;
    if (!UTC_TIME.test(start) || Number.isNaN(Date.parse(start))) continue;
    if (!TRIGGERS.includes(trigger) || !ACTIONS.includes(action)) continue;
    if (!(from === '' || HEX40.test(from)) || !(to === '' || HEX40.test(to))) continue;
    if (result !== 'ok' && result !== 'failed') continue;
    if (!/^[a-z]{0,20}$/.test(step) || !/^\d{1,9}$/.test(seconds)) continue;
    entries.push({
      start,
      trigger: /** @type {HistoryEntry['trigger']} */ (trigger),
      action,
      from,
      to,
      result,
      step,
      seconds: Number(seconds),
      note: note === 'rolled-back' || note === 'kept' ? note : '',
      log: LOG_PATTERN.test(log) ? log : '',
    });
  }
  return entries.slice(-HISTORY_SIZE).reverse();
}

/**
 * `<NAME>\tset|empty|missing|default` lines, with `\t<value>\t<choices>` for one that has choices (formats.md §1).
 * @param {string} text
 */
export function parseSettings(text) {
  /** @type {ProjectStatus['settings']} */
  const settings = [];
  for (const line of lines(text)) {
    const [name, state, value = '', choicesText, ...rest] = line.split('\t');
    // Two fields or four, and choices that are all what a choice can be: anything else could hold a value.
    const choices = choicesText === undefined ? [] : choicesText.split(' ');
    if (rest.length > 0 || (choicesText === undefined && value !== '') || !choices.every((choice) => CHOICE_PATTERN.test(choice))) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,100}$/.test(name)) continue;
    if (state !== 'set' && state !== 'empty' && state !== 'missing' && state !== 'default') continue;
    settings.push({ name, state, value: choices.includes(value) ? value : null, choices });
  }
  return settings.slice(0, 200);
}

/**
 * `<time>\tok|failed\t<detail>` (formats.md §1): the last backup, or null when there is none to speak of.
 * @param {string} text
 * @returns {ProjectStatus['backup']}
 */
export function parseBackup(text) {
  const [at = '', result, ...detail] = (lines(text)[0] ?? '').split('\t');
  if (!UTC_TIME.test(at) || (result !== 'ok' && result !== 'failed')) return null;
  return { at, ok: result === 'ok', detail: detail.join(' ') };
}

/**
 * `<time>\trunning|ok|failed\t<detail>` (formats.md §1): the last install of security updates, or null.
 * @param {string} text
 * @param {number} now
 * @returns {Updates | null}
 */
export function parseUpdates(text, now) {
  const [at = '', result, ...detail] = (lines(text)[0] ?? '').split('\t');
  if (!UTC_TIME.test(at) || (result !== 'running' && result !== 'ok' && result !== 'failed')) return null;
  if (result === 'running' && now - Date.parse(at) > UPDATES_MAX) return { at, result: 'failed', detail: 'it was cut off' };
  return { at, result, detail: detail.join(' ') };
}

/**
 * `<action>\t<trigger>\t<start>` (formats.md §1). A marker that is there but garbled still means "running".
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
 * @param {number} [now]
 * @returns {Promise<ProjectStatus>}
 */
export async function readProject(paths, name, now = Date.now()) {
  const folder = paths.status(name);
  const [snapshot, commits, units, settings, backup, updates, history, running, queued] = await Promise.all([
    readText(`${folder}/snapshot`),
    readText(`${folder}/commits`),
    readText(`${folder}/units`),
    readText(`${folder}/settings`),
    name === SERVER_NAME ? readText(`${folder}/backup`) : Promise.resolve(null),
    name === SERVER_NAME ? readText(`${folder}/updates`) : Promise.resolve(null),
    readText(`${folder}/history`),
    readText(`${folder}/running`),
    exists(paths.request(name)),
  ]);
  const install = updates === null ? null : parseUpdates(updates, now);
  return {
    name,
    isServer: name === SERVER_NAME,
    snapshot: snapshot === null ? null : parseSnapshot(snapshot),
    commits: commits === null ? [] : parseCommits(commits),
    units: units === null ? [] : parseUnits(units),
    settings: settings === null ? [] : parseSettings(settings),
    backup: backup === null ? null : parseBackup(backup),
    updates: install,
    history: history === null ? [] : parseHistory(history),
    running: running !== null ? parseRunning(running)
      : install?.result === 'running' ? { action: 'updates', trigger: '', start: install.at } : null,
    queued,
  };
}

/**
 * The name, when it is the server or a project in /etc/cbvps/sites (A12), checked before it is used in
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
 * @typedef {object} RollbackChoice
 * @property {string} hash
 * @property {string | null} subject
 * @property {string | null} date when it was committed, where that is known
 * @property {HistoryEntry | null} entry the newest history entry that went to it, or that left it
 * @property {boolean} left true when it is only known as what ran before `entry`
 */

/**
 * What a project can go back to (A17): the commits in its history, newest first, then the rest of the branch's last
 * 20 commits. Nothing else can be chosen.
 * @param {ProjectStatus} project
 * @returns {RollbackChoice[]}
 */
export function rollbackChoices(project) {
  if (project.isServer) return [];
  const known = new Map(project.commits.map((commit) => [commit.hash, { subject: /** @type {string | null} */ (commit.subject), date: /** @type {string | null} */ (commit.date) }]));
  const { snapshot } = project;
  if (snapshot?.commit && !known.has(snapshot.commit)) {
    known.set(snapshot.commit, { subject: snapshot.subject, date: snapshot.commitDate });
  }
  /** @type {Map<string, RollbackChoice>} */
  const choices = new Map();
  /** @param {string} hash @param {HistoryEntry | null} entry @param {boolean} left */
  const add = (hash, entry, left) => {
    if (!hash || (choices.has(hash) && !(choices.get(hash)?.left && !left && entry))) return;
    const { subject = null, date = null } = known.get(hash) ?? {};
    choices.set(hash, { hash, subject, date, entry, left });
  };
  for (const entry of project.history) {
    add(entry.to, entry, false);
    add(entry.from, entry, true);
  }
  for (const commit of project.commits) add(commit.hash, null, false);
  return [...choices.values()];
}

/**
 * The projects that can be the default site (host.md H42): those that are up.
 * @param {import('./Paths.js').Paths} paths
 */
export async function readSitesUp(paths) {
  const names = await readSites(paths);
  const snapshots = await Promise.all(names.map((name) => readSnapshot(paths, name)));
  return names.filter((_, index) => snapshots[index]?.commit && !snapshots[index]?.parked);
}

/**
 * Whether a project has the bare domain among its own host names, so nothing else can be chosen for it (host.md H42).
 * @param {Snapshot | null} snapshot cbvps's own
 */
export const isDomainTaken = (snapshot) => Boolean(snapshot?.domainSite) && !snapshot?.site;

/**
 * Only the snapshot, for what every page says about the server.
 * @param {import('./Paths.js').Paths} paths
 * @param {string} name already checked
 */
export async function readSnapshot(paths, name) {
  const text = await readText(`${paths.status(name)}/snapshot`);
  return text === null ? null : parseSnapshot(text);
}
