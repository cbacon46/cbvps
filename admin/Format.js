// @ts-check
// How the pages write commits, times, sizes and addresses.
import { html } from './Html.js';
import { SERVER_NAME } from './Paths.js';

/** The log sizes (A18). */
export const LOG_SIZES = [100, 500, 2000];

/** @param {string | null | undefined} hash */
export const short = (hash) => (hash ? hash.slice(0, 7) : '');

/** @param {number} count @param {string} one @param {string} [many] */
export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/**
 * A time as `2026-12-19 10:05 UTC`, or the text as it came when it isn't one.
 * @param {string | number | null | undefined} value an ISO 8601 string or ms since the epoch
 */
export function formatTime(value) {
  if (value === null || value === undefined || value === '') return '';
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (Number.isNaN(ms) || Math.abs(ms) > 8.64e15) return String(value);
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** @param {number} seconds */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
  if (s < 86400) return `${Math.floor(s / 3600)} h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)} min` : ''}`;
  const hours = Math.floor((s % 86400) / 3600);
  return `${plural(Math.floor(s / 86400), 'day')}${hours && s < 7 * 86400 ? ` ${hours} h` : ''}`;
}

/** Only the largest unit: `3 days`. @param {number} seconds */
export const roughly = (seconds) => /^\d+ \S+/.exec(formatDuration(seconds))?.[0] ?? '';

/**
 * `5 min ago`, with the time itself in its title.
 * @param {string | number | null | undefined} value
 * @param {number} now
 */
export function ago(value, now) {
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
  if (Number.isNaN(ms)) return html`<span class="muted">not known</span>`;
  const seconds = (now - ms) / 1000;
  const text = seconds < 5 ? 'just now' : `${roughly(seconds)} ago`;
  return html`<time title="${formatTime(ms)}">${text}</time>`;
}

/** @param {number} bytes */
export function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 2 ? 1 : 0)} ${units[unit]}`;
}

/**
 * Rounded down, so only a perfect record says 100%.
 * @param {{ checks: number, ok: number } | null} uptime
 */
export function formatUptime(uptime) {
  if (!uptime) return null;
  if (uptime.ok === uptime.checks) return '100%';
  return `${(Math.floor((uptime.ok / uptime.checks) * 10000) / 100).toFixed(2)}%`;
}

/** @param {number} ms */
export const formatMs = (ms) => (ms >= 10000 ? `${(ms / 1000).toFixed(0)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

// ---- Names and addresses -------------------------------------------------------------------------------------------

/** @param {string} name @param {string} [rest] */
export const projectUrl = (name, rest = '') => `/project/${name}${rest}`;

/** @param {string} name @param {string} unit @param {number} [lines] */
export const logsUrl = (name, unit, lines = LOG_SIZES[0]) =>
  projectUrl(name, `/logs?unit=${encodeURIComponent(unit)}&lines=${lines}`);

/** @param {string} name @param {string} log a file from the history */
export const deployLogUrl = (name, log) => projectUrl(name, `/deploy-log?log=${encodeURIComponent(log)}`);

/** @param {string} name @param {import('./Requests.js').Action} action @param {string} [value] */
export const confirmUrl = (name, action, value) =>
  projectUrl(name, `/confirm?action=${action}${value ? `&value=${encodeURIComponent(value)}` : ''}`);

/** What the page calls a project: its name, or `Server` for cbvps itself (A13). @param {string} name */
export const label = (name) => (name === SERVER_NAME ? 'Server' : name);

/** The same inside a sentence. @param {string} name */
export const inText = (name) => (name === SERVER_NAME ? 'the server' : name);

/** The unit whose log is shown first: the app, or the deploys for the server. @param {string} name */
export const defaultUnit = (name) => (name === SERVER_NAME ? 'cbvps-deploy.service' : `${name}.service`);

/**
 * A commit's short hash, linked to GitHub when the repo is there.
 * @param {string} hash 40 hex
 * @param {string | null} [repoUrl] checked by parseSnapshot
 */
export function hashText(hash, repoUrl) {
  return repoUrl
    ? html`<a class="hash" href="${repoUrl}/commit/${hash}" rel="noreferrer">${short(hash)}</a>`
    : html`<code class="hash">${short(hash)}</code>`;
}

/**
 * A commit as `abc1234 subject`, with its subject where one is known.
 * @param {string | null} hash
 * @param {string | null | undefined} subject
 * @param {string | null} [repoUrl]
 */
export function commitText(hash, subject, repoUrl) {
  if (!hash) return html`<span class="muted">not known</span>`;
  return html`${hashText(hash, repoUrl)}${subject ? html` ${subject}` : ''}`;
}
