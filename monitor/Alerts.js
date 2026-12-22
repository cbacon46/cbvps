// @ts-check
// What the alerts say, and sending them (host.md H34). ALERT_URL and HEARTBEAT_URL may be secrets: nothing here puts an
// address in a message, an error or the journal.
import { errorCode } from './Checks.js';
import { hostName, parseKeys, SERVER_NAME } from './Files.js';

/**
 * @typedef {object} Config what the monitor needs of /etc/cbvps/host.conf
 * @property {string} alertUrl empty when there is none, or it can't be used
 * @property {string} heartbeatUrl
 * @property {string} domain
 * @property {boolean} publicCertificates false with CERTS=internal, whose certificates last hours and renew themselves
 * @property {string[]} problems
 */

const SEND_TIMEOUT = 5000;
/** An alert that took longer than this to send says when it was. */
const LATE = 3 * 60;

/** Only an https address, or http on this server itself. */
function usable(/** @type {string} */ value) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  // fetch refuses a user name in an address.
  if (url.username || url.password) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
}

/**
 * @param {string | null} text host.conf, or null when it can't be read
 * @returns {Config}
 */
export function parseConfig(text) {
  const values = parseKeys(text ?? '');
  /** @type {string[]} */
  const problems = text === null ? ['host.conf can\'t be read: no alerts and no heartbeat are sent.'] : [];
  /** @param {string} key */
  const address = (key) => {
    const value = values.get(key) ?? '';
    if (!value || usable(value)) return value;
    problems.push(`${key} in host.conf isn't an https address that can be used, so it isn't.`);
    return '';
  };
  return {
    alertUrl: address('ALERT_URL'),
    heartbeatUrl: address('HEARTBEAT_URL'),
    domain: hostName(values.get('DOMAIN') ?? ''),
    publicCertificates: values.get('CERTS') !== 'internal',
    problems,
  };
}

/**
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @param {RequestInit} options
 * @returns {Promise<{ status: number, error: string }>} status 0 when there was no answer
 */
async function ask(fetcher, url, options) {
  try {
    // A redirect isn't followed: a POST would arrive as a GET, or leave https.
    const response = await fetcher(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT) });
    await response.body?.cancel();
    return { status: response.status, error: `HTTP ${response.status}` };
  } catch (error) {
    return { status: 0, error: errorCode(error) };
  }
}

/**
 * Posts one message, in the form both Slack (`text`) and Discord (`content`) take.
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @param {string} message
 * @returns {Promise<string>} what went wrong, or empty
 */
export async function postAlert(fetcher, url, message) {
  const { status, error } = await ask(fetcher, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: message, content: message }),
  });
  return status >= 200 && status < 300 ? '' : error;
}

/**
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @returns {Promise<string>} what went wrong, or empty
 */
export async function sendHeartbeat(fetcher, url) {
  const { status, error } = await ask(fetcher, url, { method: 'GET' });
  return status >= 200 && status < 400 ? '' : error;
}

/** @param {number} at */
const clock = (at) => `${new Date(at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** @param {number} value @param {string} unit */
const plural = (value, unit) => `${value} ${unit}${value === 1 ? '' : 's'}`;

/** @param {number} seconds */
export function duration(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${plural(hours, 'hour')} ${plural(minutes % 60, 'minute')}` : plural(hours, 'hour');
  return plural(Math.round(hours / 24), 'day');
}

/**
 * Text from another part, made fit for a chat message: one line, no addresses (restic's may hold a password), and
 * nothing a chat takes for a mention.
 * @param {string} text
 */
export function cleanText(text) {
  return text
    .replace(/\S*:\/\/\S*/g, '(address)')
    .replace(/[\s\x00-\x1f\x7f<>@`]+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * @param {string} name
 * @param {import('./Project.js').Change} change
 */
export function changeMessage(name, change) {
  if (change.kind === 'up') return `${name} is back up, after ${duration(change.end - change.start)}.`;
  return `${name} is down since ${clock(change.start)}: ${change.detail}.`;
}

/** Where a failed deploy left the old release running, untouched (host.md §3). */
const BEFORE_SWITCH = ['check', 'checkout', 'install', 'test', 'backup', 'migrate', 'files'];
const OF_A_RELEASE = ['deploy', 'redeploy', 'rollback'];

/**
 * @param {string} name
 * @param {import('./Files.js').Failure} failure
 */
export function failureMessage(name, { action, from, to, step, note }) {
  const commit = to ? ` of ${to.slice(0, 7)}` : '';
  const text = `${name}: a ${action}${commit} failed${step ? ` at the ${step} step` : ''}.`;
  if (action === 'settings') {
    return `${name}: changing its settings failed${step ? ` at the ${step} step` : ''}.${note === 'rolled-back' ? ' It is back on the settings from before.' : ''}`;
  }
  const old = from ? ` (${from.slice(0, 7)})` : '';
  if (note === 'rolled-back') return `${text} It was rolled back to the release before it${old}.`;
  if (note === 'kept') return `${text} It was not rolled back: the new release is still in place.`;
  // cbvps itself has no releases, and a restart or a park has nothing to go back to.
  if (name === SERVER_NAME || !OF_A_RELEASE.includes(action)) return text;
  if (from && BEFORE_SWITCH.includes(step)) return `${text} Nothing to roll back: the release before it${old} still runs.`;
  return `${text} It was not rolled back.`;
}

/**
 * The alert as it is sent: which server it is about, and when, if it is late.
 * @param {{ at: number, text: string }} alert
 * @param {string} domain
 * @param {number} now
 */
export function alertText({ at, text }, domain, now) {
  return `${domain ? `[${domain}] ` : ''}${text}${now - at > LATE ? ` (${clock(at)}; this alert is late)` : ''}`;
}
