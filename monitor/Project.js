// @ts-check
// How one project's record moves on with each check: up or down, outages, days, and what is worth an alert. No reading,
// writing or asking here.
import { DAYS_SIZE, OUTAGES_SIZE, RECENT_SIZE } from './Files.js';

/**
 * @typedef {import('./Files.js').ProjectRecord} ProjectRecord
 * @typedef {import('./Files.js').ProjectState} ProjectState
 * @typedef {import('./Files.js').Snapshot} Snapshot
 * @typedef {{ kind: 'down', start: number, detail: string } | { kind: 'up', start: number, end: number }} Change
 */

/** Failures further apart than this aren't "in a row": the monitor, or the server, was off in between. */
const MAX_GAP = 5 * 60;

/**
 * Where to check a project's health, or why there is nothing to check.
 * @param {Snapshot | null} snapshot
 * @returns {{ port: number, path: string } | { reason: string }}
 */
export function healthTarget(snapshot) {
  if (!snapshot) return { reason: 'not known' };
  if (snapshot.parked) return { reason: 'parked' };
  if (!snapshot.commit) return { reason: 'not deployed' };
  if (snapshot.isStatic) return { reason: 'static' };
  if (snapshot.port === null || snapshot.healthPath === null) return { reason: 'not known' };
  return { port: snapshot.port, path: snapshot.healthPath };
}

/**
 * @param {number} now
 * @returns {ProjectRecord}
 */
const newRecord = (now) => ({
  checked: now, up: null, since: now, detail: '', ms: null, service: null, certificate: null, recent: [], days: [], outages: [],
});

/**
 * A pass that didn't check: a deploy is running, so what was known stays.
 * @param {ProjectRecord | null} last
 * @param {number} now
 * @returns {ProjectRecord}
 */
export const keepRecord = (last, now) => ({ ...(last ?? newRecord(now)), checked: now });

/**
 * A project with nothing to check. An outage it was in ends without an alert: it was parked, not fixed.
 * @param {ProjectRecord | null} last
 * @param {ProjectState} state changed
 * @param {string} reason
 * @param {number} now
 * @returns {ProjectRecord}
 */
export function clearRecord(last, state, reason, now) {
  const before = last ?? newRecord(now);
  state.down = false;
  state.failing = null;
  return {
    ...before,
    checked: now,
    up: null,
    since: before.up === null ? before.since : now,
    detail: reason,
    ms: null,
    outages: before.outages.map((outage) => (outage.end === null ? { ...outage, end: now } : outage)),
  };
}

/**
 * Counts one check. Two failures in a row are an outage, which starts at the first and ends at the next success.
 * @param {ProjectRecord | null} last
 * @param {ProjectState} state changed
 * @param {import('./Checks.js').Health} health
 * @param {number} now
 * @returns {{ record: ProjectRecord, change: Change | null }}
 */
export function countCheck(last, state, health, now) {
  const before = last ?? newRecord(now);
  if (now - before.checked > MAX_GAP) state.failing = null;
  const record = {
    ...before,
    checked: now,
    detail: health.detail,
    ms: health.ok ? health.ms : null,
    recent: [...before.recent, /** @type {[number, number]} */ ([now, health.ok ? health.ms : -1])].slice(-RECENT_SIZE),
    days: countDay(before.days, state, health, now),
  };
  const open = before.outages.findLast((outage) => outage.end === null);
  /** @type {Change | null} */
  let change = null;
  if (health.ok) {
    if (state.down) change = { kind: 'up', start: open?.start ?? before.since, end: now };
    state.down = false;
    state.failing = null;
    record.up = true;
    if (before.up !== true) record.since = now;
    record.outages = before.outages.map((outage) => (outage.end === null ? { ...outage, end: now } : outage));
    return { record, change };
  }
  if (!state.failing && !state.down) {
    state.failing = { start: now, detail: health.detail };
    return { record, change };
  }
  const { start, detail } = state.failing ?? { start: now, detail: health.detail };
  if (!state.down) change = { kind: 'down', start, detail };
  state.down = true;
  record.up = false;
  if (before.up !== false) record.since = start;
  if (!open) record.outages = [...before.outages, { start, end: null, detail }].slice(-OUTAGES_SIZE);
  return { record, change };
}

/**
 * Today's checks, with one more; `ms` is the mean of the ones that were up, null when none was.
 * @param {import('./Files.js').Day[]} days
 * @param {ProjectState} state changed: the exact total is kept there, since adding to a rounded mean drifts
 * @param {import('./Checks.js').Health} health
 * @param {number} now
 */
function countDay(days, state, health, now) {
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  const today = days.find((entry) => entry.day === day) ?? { day, checks: 0, ok: 0, ms: null };
  const total = (state.total?.day === day ? state.total.ms : (today.ms ?? 0) * today.ok) + (health.ok ? health.ms : 0);
  const ok = today.ok + (health.ok ? 1 : 0);
  state.total = { day, ms: total };
  const counted = { day, checks: today.checks + 1, ok, ms: ok > 0 ? Math.round(total / ok) : null };
  return [...days.filter((entry) => entry.day !== day), counted].slice(-DAYS_SIZE);
}
