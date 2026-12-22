// @ts-check
// Reads what cbvps-monitor measured (formats.md §4): a JSON file per project and one for the server. Nothing in them
// is trusted to have the right shape: every value is checked, and a bad or missing one is null or left out, so a page
// always renders.
import { readFile } from 'node:fs/promises';

/** Older than this, the monitor has stopped, and the page looks for itself. */
export const FRESH_MS = 5 * 60 * 1000;
const MAX_FILE = 256 * 1024;

/**
 * Times are ms since the epoch here; the files have seconds.
 *
 * @typedef {{ active: string, sub: string, since: number | null, restarts: number | null, memory: number | null, cpu: number | null }} Service
 * @typedef {{ day: string, checks: number, ok: number, ms: number | null }} Day
 * @typedef {{ start: number, end: number | null, detail: string }} Outage
 *
 * @typedef {object} Measured
 * @property {number} checked
 * @property {boolean | null} up null when there is nothing to check
 * @property {number | null} since when `up` last changed
 * @property {string} detail
 * @property {number | null} ms how long the last check took
 * @property {Service | null} service
 * @property {{ host: string, expires: number | null, error: string } | null} certificate
 * @property {Array<{ at: number, ms: number | null }>} recent oldest first; ms null for a check that failed
 * @property {Day[]} days oldest first, one per day
 * @property {Outage[]} outages newest first
 *
 * @typedef {object} ServerMeasured
 * @property {number} checked
 * @property {{ total: number, free: number } | null} disk bytes
 * @property {{ total: number, free: number } | null} memory bytes
 * @property {number | null} securityUpdates
 * @property {boolean | null} rebootNeeded
 */

/** @param {unknown} value @returns {Record<string, unknown> | null} */
const object = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : null);
/** @param {unknown} value @returns {unknown[]} */
const array = (value) => (Array.isArray(value) ? value : []);
/** @param {unknown} value */
const amount = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
/** Seconds since the epoch, as ms; 2^33 is the year 2242. @param {unknown} value */
const time = (value) => {
  const seconds = amount(value);
  return seconds !== null && seconds > 0 && seconds < 2 ** 33 ? seconds * 1000 : null;
};
/** @param {unknown} value */
const text = (value) => (typeof value === 'string' ? value.slice(0, 300) : typeof value === 'number' ? String(value) : '');

/** @param {string} path */
async function readJson(path) {
  try {
    const buffer = await readFile(path);
    return buffer.length > MAX_FILE ? null : object(JSON.parse(buffer.toString('utf8')));
  } catch {
    return null;
  }
}

/** @param {unknown} value */
function parseSpace(value) {
  const space = object(value);
  const total = amount(space?.total);
  const free = amount(space?.free);
  return total && free !== null && free <= total ? { total, free } : null;
}

/**
 * One project's file.
 * @param {Record<string, unknown> | null} data
 * @returns {Measured | null} null when it isn't one the monitor wrote
 */
export function parseMeasured(data) {
  const checked = time(data?.checked);
  if (!data || checked === null) return null;
  const service = object(data.service);
  const certificate = object(data.certificate);
  /** @type {Measured['recent']} */
  const recent = [];
  for (const item of array(data.recent)) {
    const at = time(array(item)[0]);
    const ms = array(item)[1];
    if (at !== null && typeof ms === 'number' && Number.isFinite(ms)) recent.push({ at, ms: ms < 0 ? null : ms });
  }
  /** @type {Day[]} */
  const days = [];
  for (const item of array(data.days)) {
    const day = object(item);
    const checks = amount(day?.checks);
    const ok = amount(day?.ok);
    if (typeof day?.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.day) || checks === null || ok === null) continue;
    if (Number.isNaN(Date.parse(day.day)) || ok > checks) continue;
    days.push({ day: day.day, checks, ok, ms: amount(day.ms) });
  }
  /** @type {Outage[]} */
  const outages = [];
  for (const item of array(data.outages)) {
    const outage = object(item);
    const start = time(outage?.start);
    if (start !== null) outages.push({ start, end: time(outage?.end), detail: text(outage?.detail) });
  }
  return {
    checked,
    up: typeof data.up === 'boolean' ? data.up : null,
    since: time(data.since),
    detail: text(data.detail),
    ms: amount(data.ms),
    service: service && {
      active: text(service.active),
      sub: text(service.sub),
      since: time(service.since),
      restarts: amount(service.restarts),
      memory: amount(service.memory),
      cpu: amount(service.cpu),
    },
    certificate: certificate && {
      host: text(certificate.host), expires: time(certificate.expires), error: text(certificate.error),
    },
    recent: recent.slice(-120),
    days: days.sort((a, b) => a.day.localeCompare(b.day)).slice(-90),
    outages: outages.sort((a, b) => b.start - a.start).slice(0, 50),
  };
}

/**
 * @param {import('./Paths.js').Paths} paths
 * @param {string} name already checked
 */
export async function readMeasured(paths, name) {
  return parseMeasured(await readJson(paths.monitor(name)));
}

/**
 * @param {import('./Paths.js').Paths} paths
 * @returns {Promise<ServerMeasured | null>}
 */
export async function readServerMeasured(paths) {
  const data = await readJson(paths.monitorServer);
  const checked = time(data?.checked);
  if (!data || checked === null) return null;
  return {
    checked,
    disk: parseSpace(data.disk),
    memory: parseSpace(data.memory),
    securityUpdates: amount(data.securityUpdates),
    rebootNeeded: typeof data.rebootNeeded === 'boolean' ? data.rebootNeeded : null,
  };
}

/**
 * @param {{ checked: number } | null} measured
 * @param {number} now ms
 */
export const isFresh = (measured, now) => measured !== null && now - measured.checked <= FRESH_MS;

/**
 * The share of checks that passed over the last days, or null when there were none.
 * @param {Measured | null} measured
 * @param {number} count days, today included
 * @param {number} now
 */
export function uptimeOver(measured, count, now) {
  if (!measured) return null;
  const from = new Date(now - (count - 1) * 86400000).toISOString().slice(0, 10);
  const days = measured.days.filter(({ day }) => day >= from);
  const checks = days.reduce((sum, day) => sum + day.checks, 0);
  return checks > 0 ? { checks, ok: days.reduce((sum, day) => sum + day.ok, 0) } : null;
}
