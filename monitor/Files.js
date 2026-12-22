// @ts-check
// What the monitor reads and writes (formats.md §1, §4, §5). Everything is read as text, never run, and checked value
// by value: a missing or garbled file gives "not known", never an error. Files are written next to their place and
// renamed into it.
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** cbvps's own status folder. */
export const SERVER_NAME = 'cbvps';
const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
/** The name of the server's own file, so no project can have it. */
const SERVER_FILE = 'server';
const HEX40 = /^[0-9a-f]{40}$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
/** Bigger than anything these files should hold; only the start is read. */
const MAX_FILE = 1024 * 1024;
export const RECENT_SIZE = 120;
export const DAYS_SIZE = 90;
export const OUTAGES_SIZE = 50;
/** Alerts kept while they can't be sent; the oldest go first. */
const PENDING_SIZE = 50;

/**
 * @typedef {object} Snapshot what the monitor needs of formats.md §1
 * @property {string} commit empty when not deployed
 * @property {number | null} port
 * @property {string | null} healthPath
 * @property {boolean} isStatic
 * @property {boolean} parked
 * @property {string} site a host name, or empty
 * @property {string} domain
 * @property {string} adminAccess
 * @property {boolean} backups
 *
 * @typedef {{ start: number, action: string, from: string, to: string, step: string, note: string }} Failure
 *
 * @typedef {{ active: string, sub: string, since: number | null, restarts: number | null, memory: number | null, cpu: number | null }} Service
 * @typedef {{ host: string, expires: number | null, error: string, checked: number }} Certificate
 * @typedef {{ start: number, end: number | null, detail: string }} Outage
 * @typedef {{ day: string, checks: number, ok: number, ms: number | null }} Day
 *
 * @typedef {object} ProjectRecord `<name>.json` (formats.md §4)
 * @property {number} checked
 * @property {boolean | null} up
 * @property {number} since
 * @property {string} detail
 * @property {number | null} ms
 * @property {Service | null} service
 * @property {Certificate | null} certificate
 * @property {Array<[number, number]>} recent
 * @property {Day[]} days
 * @property {Outage[]} outages
 *
 * @typedef {object} ProjectState what the monitor remembers about a project and nobody else needs
 * @property {boolean} down it is in an outage, and the alert for it has been queued
 * @property {{ start: number, detail: string } | null} failing the first of the failures in a row
 * @property {{ day: string, ms: number } | null} total today's response times added up
 * @property {{ at: number, nsec: number } | null} cpu the CPU time at the last pass; `at` in ms
 * @property {string | null} history the last history line seen; null before the first look
 *
 * @typedef {object} State `.state.json`
 * @property {number} started when the monitor first ran
 * @property {Map<string, ProjectState>} projects
 * @property {{ checked: number, count: number | null } | null} updates
 * @property {number | null} backupsSince since when backups are set up without one having run
 * @property {Set<string>} conditions what is wrong now and has been alerted: `disk`, `backup`, `certificate:<host>`
 * @property {Array<{ at: number, text: string }>} pending alerts still to send, oldest first
 * @property {string[]} said what the last pass said was wrong, so the journal holds each once
 */

/**
 * @param {string} root '' on the server; a throwaway folder in the tests
 */
export function makePaths(root) {
  /** @param {string} absolute */
  const at = (absolute) => (root ? join(root, absolute) : absolute);
  const own = at('/var/lib/cbvps-monitor');
  return {
    disk: at('/'),
    sites: at('/etc/cbvps/sites'),
    rebootRequired: at('/run/reboot-required'),
    own,
    /** Starts with a dot: no project can have this name. */
    state: join(own, '.state.json'),
    server: join(own, `${SERVER_FILE}.json`),
    /** @param {string} name only a name readSites gave, or cbvps */
    status: (name) => at(`/var/lib/cbvps/status/${name}`),
    /** @param {string} name */
    project: (name) => join(own, `${name}.json`),
  };
}

/** @typedef {ReturnType<typeof makePaths>} Paths */

/**
 * A file's text, or null when it can't be read for any reason.
 * @param {string} path
 */
export async function readText(path) {
  try {
    return (await readFile(path)).subarray(0, MAX_FILE).toString('utf8');
  } catch {
    return null;
  }
}

/** @param {string} text */
const lines = (text) => text.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line !== '');

/**
 * `KEY=value` lines, as text; the last one wins, as in the engine.
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseKeys(text) {
  /** @type {Map<string, string>} */
  const values = new Map();
  for (const line of lines(text)) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (match) values.set(match[1], match[2].trim());
  }
  return values;
}

/** @param {string} value */
export const hostName = (value) => (HOST_PATTERN.test(value) ? value : '');

/**
 * The projects in /etc/cbvps/sites; none before the first is added. Null when the list is there and can't be read:
 * the files of projects that aren't listed are deleted, so that isn't the same as an empty one.
 * @param {Paths} paths
 */
export async function readSites(paths) {
  let text = '';
  try {
    text = await readFile(paths.sites, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') return null;
  }
  const names = lines(text).map((line) => line.trim())
    .filter((name) => NAME_PATTERN.test(name) && name !== SERVER_NAME && name !== SERVER_FILE);
  return [...new Set(names)];
}

/**
 * @param {string | null} text
 * @returns {Snapshot | null}
 */
export function parseSnapshot(text) {
  if (text === null) return null;
  const values = parseKeys(text);
  if (!values.has('COMMIT')) return null;
  const port = values.get('PORT') ?? '';
  const healthPath = values.get('HEALTH_PATH') ?? '';
  return {
    commit: values.get('COMMIT') ?? '',
    port: /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 ? Number(port) : null,
    // Only a plain path: it goes into a request line.
    healthPath: /^\/[\x21-\x7e]{0,500}$/.test(healthPath) ? healthPath : null,
    isStatic: values.get('STATIC') === '1',
    parked: Boolean(values.get('PARKED')),
    site: hostName(values.get('SITE') ?? ''),
    domain: hostName(values.get('DOMAIN') ?? ''),
    adminAccess: values.get('ADMIN_ACCESS') ?? '',
    backups: values.get('BACKUPS') === '1',
  };
}

/** @param {string} time */
const seconds = (time) => (UTC_TIME.test(time) && !Number.isNaN(Date.parse(time)) ? Math.floor(Date.parse(time) / 1000) : null);

/**
 * One history line (formats.md §1), when it is a failure; v1's have no note and no log.
 * @param {string} line
 * @returns {Failure | null}
 */
function parseFailure(line) {
  const fields = line.split('\t');
  if (fields.length !== 10 && fields.length !== 8) return null;
  const [time, , action, from, to, result, step, , note = ''] = fields;
  const start = seconds(time);
  if (start === null || result !== 'failed' || !/^[a-z-]{1,20}$/.test(action)) return null;
  return {
    start,
    action,
    from: HEX40.test(from) ? from : '',
    to: HEX40.test(to) ? to : '',
    step: /^[a-z]{1,20}$/.test(step) ? step : '',
    note: ['rolled-back', 'kept'].includes(note) ? note : '',
  };
}

/**
 * The failures added to a history file since the last look, oldest first, and the line to remember.
 * @param {string | null} text
 * @param {string | null} last the last line seen; null when the project is new to the monitor
 * @param {number} started when the monitor first ran: what a project new to it did before that is old
 * @returns {{ last: string | null, failures: Failure[] }}
 */
export function newFailures(text, last, started) {
  if (text === null) return { last, failures: [] };
  const all = lines(text);
  /** @param {string[]} some @param {number} since */
  const failed = (some, since) => some.map(parseFailure).filter((entry) => entry !== null && entry.start >= since)
    .map((entry) => /** @type {Failure} */ (entry));
  const newest = all.at(-1) ?? '';
  if (last === null) return { last: newest, failures: failed(all, started) };
  const seen = all.lastIndexOf(last);
  if (last === '' || seen >= 0) return { last: newest, failures: failed(all.slice(seen + 1), 0) };
  // The line has left the file (it keeps 20): whatever started after it is new.
  const lastStart = seconds(last.split('\t')[0]) ?? started;
  return { last: newest, failures: failed(all, lastStart + 1) };
}

/**
 * The last backup (formats.md §1), or null when there is none or it can't be read.
 * @param {string | null} text
 * @returns {{ at: number, ok: boolean, detail: string } | null}
 */
export function parseBackup(text) {
  const [time = '', result = '', ...detail] = (lines(text ?? '')[0] ?? '').split('\t');
  const at = seconds(time);
  if (at === null || (result !== 'ok' && result !== 'failed')) return null;
  return { at, ok: result === 'ok', detail: detail.join(' ') };
}

/**
 * When the last install of security updates asked for ended (formats.md §1), or null: none, or it is still running.
 * @param {string | null} text
 */
export function parseUpdatesEnd(text) {
  const [time = '', result = ''] = (lines(text ?? '')[0] ?? '').split('\t');
  return result === 'ok' || result === 'failed' ? seconds(time) : null;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** @param {unknown} value @returns {value is number} */
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
/** @param {unknown} value */
const numberOrNull = (value) => (isNumber(value) ? value : null);
/** @param {unknown} value */
const textOf = (value) => (typeof value === 'string' ? value : '');
/** @param {unknown} value @returns {unknown[]} */
const listOf = (value) => (Array.isArray(value) ? value : []);

/**
 * @param {string | null} text
 * @returns {Record<string, unknown>} empty when it isn't a JSON object
 */
function parseObject(text) {
  try {
    const value = JSON.parse(text ?? '');
    return isObject(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * @param {unknown} value
 * @returns {Certificate | null}
 */
function readCertificate(value) {
  if (!isObject(value) || !hostName(textOf(value.host)) || !isNumber(value.checked)) return null;
  return {
    host: textOf(value.host), expires: numberOrNull(value.expires), error: textOf(value.error), checked: value.checked,
  };
}

/**
 * What the last pass wrote about a project, part by part, so a garbled part loses only itself; null when there is
 * nothing. The service isn't read back: it is asked for on every pass.
 * @param {string | null} text
 * @returns {ProjectRecord | null}
 */
export function parseRecord(text) {
  const value = parseObject(text);
  if (!isNumber(value.checked) || !isNumber(value.since)) return null;
  /** @type {Array<[number, number]>} */
  const recent = [];
  for (const entry of listOf(value.recent)) {
    if (Array.isArray(entry) && isNumber(entry[0]) && isNumber(entry[1])) recent.push([entry[0], entry[1]]);
  }
  /** @type {Day[]} */
  const days = [];
  for (const day of listOf(value.days)) {
    if (!isObject(day) || !/^\d{4}-\d{2}-\d{2}$/.test(textOf(day.day)) || !isNumber(day.checks) || !isNumber(day.ok)) continue;
    days.push({ day: textOf(day.day), checks: day.checks, ok: day.ok, ms: numberOrNull(day.ms) });
  }
  /** @type {Outage[]} */
  const outages = [];
  for (const outage of listOf(value.outages)) {
    if (!isObject(outage) || !isNumber(outage.start)) continue;
    outages.push({ start: outage.start, end: numberOrNull(outage.end), detail: textOf(outage.detail) });
  }
  return {
    checked: value.checked,
    up: typeof value.up === 'boolean' ? value.up : null,
    since: value.since,
    detail: textOf(value.detail),
    ms: numberOrNull(value.ms),
    service: null,
    certificate: readCertificate(value.certificate),
    recent,
    days,
    outages,
  };
}

/**
 * The certificates in the last server.json.
 * @param {string | null} text
 */
export function parseCertificates(text) {
  return listOf(parseObject(text).certificates).map(readCertificate).filter((certificate) => certificate !== null);
}

/** @returns {ProjectState} */
export const newProjectState = () => ({ down: false, failing: null, total: null, cpu: null, history: null });

/**
 * What the monitor remembered. Lost or garbled, it starts over, as on the first ever pass: nothing already in the
 * history is alerted.
 * @param {string | null} text
 * @param {number} now
 * @returns {State}
 */
export function parseState(text, now) {
  const value = parseObject(text);
  /** @type {Map<string, ProjectState>} */
  const projects = new Map();
  for (const [name, entry] of Object.entries(isObject(value.projects) ? value.projects : {})) {
    if (!NAME_PATTERN.test(name) || !isObject(entry)) continue;
    const { failing, total, cpu } = entry;
    projects.set(name, {
      down: entry.down === true,
      failing: isObject(failing) && isNumber(failing.start) ? { start: failing.start, detail: textOf(failing.detail) } : null,
      total: isObject(total) && isNumber(total.ms) ? { day: textOf(total.day), ms: total.ms } : null,
      cpu: isObject(cpu) && isNumber(cpu.at) && isNumber(cpu.nsec) ? { at: cpu.at, nsec: cpu.nsec } : null,
      history: typeof entry.history === 'string' ? entry.history : null,
    });
  }
  /** @type {State['pending']} */
  const pending = [];
  for (const alert of listOf(value.pending)) {
    if (isObject(alert) && isNumber(alert.at) && textOf(alert.text)) pending.push({ at: alert.at, text: textOf(alert.text) });
  }
  const { updates } = value;
  /** @param {unknown} list */
  const texts = (list) => listOf(list).map(textOf).filter((entry) => entry !== '');
  return {
    started: isNumber(value.started) ? value.started : now,
    projects,
    updates: isObject(updates) && isNumber(updates.checked)
      ? { checked: updates.checked, count: numberOrNull(updates.count) } : null,
    backupsSince: numberOrNull(value.backupsSince),
    conditions: new Set(texts(value.conditions)),
    pending,
    said: texts(value.said),
  };
}

/**
 * @param {string} path
 * @param {unknown} value
 * @param {number} mode
 */
async function writeJson(path, value, mode) {
  const next = `${path}.new`;
  try {
    // Gone first, so the mode applies: writeFile gives it only to a file it makes.
    await rm(next, { force: true });
    await writeFile(next, `${JSON.stringify(value)}\n`, { mode });
    await rename(next, path);
  } catch (error) {
    await rm(next, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * @param {Paths} paths
 * @param {State} state
 */
export function writeState(paths, state) {
  state.pending = state.pending.slice(-PENDING_SIZE);
  return writeJson(paths.state, {
    ...state, projects: Object.fromEntries(state.projects), conditions: [...state.conditions],
  }, 0o600);
}

/**
 * A file for the admin page to read.
 * @param {string} path
 * @param {unknown} value
 */
export const writeRecord = (path, value) => writeJson(path, value, 0o644);

/**
 * Deletes the files of projects that are no longer listed.
 * @param {Paths} paths
 * @param {string[]} names the projects there are
 */
export async function dropRecords(paths, names) {
  for (const file of await readdir(paths.own)) {
    const name = /^([a-z][a-z0-9-]*)\.json$/.exec(file)?.[1];
    if (name && name !== SERVER_FILE && !names.includes(name)) await rm(join(paths.own, file), { force: true });
  }
}
