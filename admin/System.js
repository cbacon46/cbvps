// @ts-check
// What the admin asks the server itself, live on each page load (admin.md A6, A8, A18): service state from systemd,
// the health check, logs from the journal, and the host's numbers. Commands run through a runner that takes an
// argument array and never a shell, with a timeout, so the tests and the preview can put stand-ins in its place.
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { freemem, loadavg, totalmem, uptime } from 'node:os';

/**
 * @typedef {{ ok: boolean, stdout: string, error: string }} RunResult
 * @typedef {(command: string, args: string[], timeoutMs: number) => Promise<RunResult>} Runner
 * @typedef {{ ok: boolean, detail: string }} Health
 * @typedef {(port: number, path: string) => Promise<Health>} HealthCheck
 * @typedef {{ load: string, active: string, sub: string, since: number | null, sinceText: string, error: string }} ServiceState
 * @typedef {object} HostNumbers
 * @property {{ total: number, free: number } | null} disk bytes
 * @property {{ total: number, free: number } | null} memory bytes; free is what is available
 * @property {number[] | null} load 1, 5 and 15 minutes
 * @property {number | null} uptime seconds
 * @property {boolean | null} rebootPending
 * @property {number | null} timerLastRun ms since the epoch
 * @property {string} timerText what systemd said, when it isn't a time
 */

const COMMAND_TIMEOUT = 5000;
const JOURNAL_TIMEOUT = 15000;
const HEALTH_TIMEOUT = 2000;

/**
 * Runs commands with execFile: an argument array, no shell, a timeout, and room for 2000 log lines.
 * @returns {Runner}
 */
export function realRunner() {
  return (command, args, timeoutMs) =>
    new Promise((resolve) => {
      execFile(
        command,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
          env: { ...process.env, SYSTEMD_COLORS: '0', SYSTEMD_PAGER: '', LC_ALL: 'C.UTF-8' },
        },
        (error, stdout, stderr) => {
          resolve({
            ok: !error,
            stdout: String(stdout),
            error: error ? String(stderr).trim() || error.message : '',
          });
        },
      );
    });
}

/**
 * `@<seconds>` (systemctl's --timestamp=unix) or a date systemd printed, as ms; null when it is neither.
 * @param {string} value
 */
function parseTimestamp(value) {
  const unix = /^@(\d+)$/.exec(value);
  if (unix) return Number(unix[1]) * 1000;
  const parsed = Date.parse(value.replace(/^[A-Za-z]{3} /, ''));
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * `KEY=value` lines from `systemctl show`.
 * @param {string} text
 */
function parseShow(text) {
  /** @type {Record<string, string>} */
  const values = {};
  for (const line of text.split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) values[line.slice(0, index)] = line.slice(index + 1).trim();
  }
  return values;
}

/**
 * A unit's state and since when (A8). The unit name comes from a checked project name, or the units file.
 * @param {Runner} run
 * @param {string} unit
 * @returns {Promise<ServiceState>}
 */
export async function serviceState(run, unit) {
  const result = await run(
    'systemctl',
    ['show', unit, '--property=LoadState,ActiveState,SubState,StateChangeTimestamp', '--timestamp=unix', '--no-pager'],
    COMMAND_TIMEOUT,
  );
  if (!result.ok) return { load: '', active: '', sub: '', since: null, sinceText: '', error: result.error };
  const values = parseShow(result.stdout);
  const sinceText = values.StateChangeTimestamp ?? '';
  return {
    load: values.LoadState ?? '',
    active: values.ActiveState ?? '',
    sub: values.SubState ?? '',
    since: sinceText ? parseTimestamp(sinceText) : null,
    sinceText,
    error: '',
  };
}

/**
 * The deploy timer's last run (A8).
 * @param {Runner} run
 * @returns {Promise<{ at: number | null, text: string }>}
 */
export async function timerLastRun(run) {
  const result = await run(
    'systemctl',
    ['show', 'cbvps-deploy.timer', '--property=LastTriggerUSec', '--timestamp=unix', '--no-pager'],
    COMMAND_TIMEOUT,
  );
  if (!result.ok) return { at: null, text: 'unknown' };
  const text = parseShow(result.stdout).LastTriggerUSec ?? '';
  const at = text && text !== 'n/a' ? parseTimestamp(text) : null;
  return { at, text: text || 'never' };
}

/**
 * The last lines of a unit's log (A18). `lines` is one of the three sizes, `unit` one of the project's units.
 * @param {Runner} run
 * @param {string} unit
 * @param {number} lines
 */
export function unitLog(run, unit, lines) {
  return run('journalctl', ['-u', unit, '-n', String(lines), '--no-pager', '-o', 'short-iso'], JOURNAL_TIMEOUT);
}

/**
 * The deploy journal for one history entry (§3.4): deploys run one at a time under the lock, so its start time and
 * its seconds pick out exactly its lines.
 * @param {Runner} run
 * @param {number} startMs
 * @param {number} seconds
 */
export function deployLog(run, startMs, seconds) {
  const since = Math.floor(startMs / 1000);
  return run(
    'journalctl',
    [
      '-u', 'cbvps-deploy', '-u', 'cbvps-admin-run',
      '--since', `@${since}`, '--until', `@${since + seconds + 1}`,
      '--no-pager', '-o', 'short-iso',
    ],
    JOURNAL_TIMEOUT,
  );
}

/**
 * GET http://127.0.0.1:PORT+HEALTH_PATH: a 200 is healthy, as for the engine (host.md §3).
 * @type {HealthCheck}
 */
export function realHealthCheck(port, path) {
  return new Promise((resolve) => {
    /** @param {Health} health */
    const done = (health) => {
      clearTimeout(timer);
      resolve(health);
    };
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', agent: false }, (res) => {
      res.resume();
      done(res.statusCode === 200 ? { ok: true, detail: '200' } : { ok: false, detail: `HTTP ${res.statusCode}` });
    });
    const timer = setTimeout(() => {
      req.destroy();
      done({ ok: false, detail: `no answer in ${HEALTH_TIMEOUT / 1000} s` });
    }, HEALTH_TIMEOUT);
    req.on('error', (error) => {
      done({ ok: false, detail: /** @type {NodeJS.ErrnoException} */ (error).code ?? error.message });
    });
    req.end();
  });
}

/**
 * The host section's numbers (A8). Each is null when it can't be read; none stops the page.
 * @param {import('./Paths.js').Paths} paths
 * @param {Runner} run
 * @returns {Promise<HostNumbers>}
 */
export async function realHostNumbers(paths, run) {
  /** @type {HostNumbers['disk']} */
  let disk = null;
  try {
    const stats = await statfs(paths.disk);
    disk = { total: stats.blocks * stats.bsize, free: stats.bavail * stats.bsize };
  } catch {
    disk = null;
  }
  const timer = await timerLastRun(run);
  const isWindows = process.platform === 'win32';
  return {
    disk,
    // os.freemem() is MemAvailable on Linux: what can be used without swapping.
    memory: { total: totalmem(), free: freemem() },
    load: isWindows ? null : loadavg(),
    uptime: uptime(),
    rebootPending: existsSync(paths.rebootRequired),
    timerLastRun: timer.at,
    timerText: timer.text,
  };
}
