// @ts-check
// What the admin asks the server itself (admin.md A6, A18): logs from the journal and from a deploy's log file, and, when
// the monitor has nothing recent to say, service state from systemd, the health check and the host's numbers. Commands
// run through a runner that takes an argument array and never a shell, with a timeout, so the tests and the preview
// can put stand-ins in its place.
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { existsSync } from 'node:fs';
import { open, readdir, statfs } from 'node:fs/promises';
import { freemem, loadavg, totalmem, uptime } from 'node:os';
import { join } from 'node:path';
import { LOG_PATTERN } from './Status.js';

/**
 * @typedef {{ ok: boolean, stdout: string, error: string }} RunResult
 * @typedef {(command: string, args: string[], timeoutMs: number) => Promise<RunResult>} Runner
 * @typedef {{ ok: boolean, detail: string }} Health
 * @typedef {(port: number, path: string) => Promise<Health>} HealthCheck
 * @typedef {object} HostNumbers
 * @property {{ total: number, free: number } | null} disk bytes
 * @property {{ total: number, free: number } | null} memory bytes; free is what is available
 * @property {number[] | null} load 1, 5 and 15 minutes
 * @property {number | null} uptime seconds
 * @property {boolean | null} rebootPending
 */

const COMMAND_TIMEOUT = 5000;
const JOURNAL_TIMEOUT = 15000;
const HEALTH_TIMEOUT = 2000;
/** The end of a deploy's log is what matters; more than this isn't put in a page. */
const LOG_BYTES = 512 * 1024;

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
 * A unit's state, as the monitor would have it (formats.md §4). The unit name comes from a checked project name.
 * @param {Runner} run
 * @param {string} unit
 * @returns {Promise<import('./Monitor.js').Service | null>} null when systemd didn't say
 */
export async function serviceState(run, unit) {
  const result = await run(
    'systemctl',
    ['show', unit, '--property=ActiveState,SubState,StateChangeTimestamp,NRestarts,MemoryCurrent', '--timestamp=unix', '--no-pager'],
    COMMAND_TIMEOUT,
  );
  if (!result.ok) return null;
  const values = parseShow(result.stdout);
  if (!values.ActiveState) return null;
  /** @param {string | undefined} value systemd prints `[not set]` or 2^64-1 for a number it doesn't have */
  const number = (value) => (value && /^\d{1,15}$/.test(value) ? Number(value) : null);
  return {
    active: values.ActiveState,
    sub: values.SubState ?? '',
    since: values.StateChangeTimestamp ? parseTimestamp(values.StateChangeTimestamp) : null,
    restarts: number(values.NRestarts),
    memory: number(values.MemoryCurrent),
    cpu: null,
  };
}

/**
 * The last lines of a unit's log (A18). `unit` is one of the project's units, `lines` one of the page's own sizes.
 * @param {Runner} run
 * @param {string} unit
 * @param {number} lines
 * @param {'short-iso' | 'cat'} [output] `cat` is the text alone
 */
export async function unitLog(run, unit, lines, output = 'short-iso') {
  const result = await run('journalctl', ['-u', unit, '-n', String(lines), '--no-pager', '-o', output], JOURNAL_TIMEOUT);
  // An app writes lines as long as it likes, and each character can become six in a page.
  return result.stdout.length > LOG_BYTES ? { ...result, stdout: result.stdout.slice(-LOG_BYTES) } : result;
}

/**
 * A deploy's log (formats.md §2), the end of it when it is long: `cut` says so. Null when it can't be read.
 * @param {import('./Paths.js').Paths} paths
 * @param {string} name already checked
 * @param {string} file from the history
 * @param {number} [lineCount] only the last lines
 * @returns {Promise<{ text: string, cut: boolean } | null>}
 */
export async function deployLog(paths, name, file, lineCount) {
  if (!LOG_PATTERN.test(file)) return null;
  let handle;
  try {
    handle = await open(join(paths.logs(name), file), 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, LOG_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    // Colours and cursor movements are for terminals.
    let lines = buffer.toString('utf8', 0, bytesRead).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').trimEnd().split('\n');
    let cut = size > length;
    if (cut) lines = lines.slice(1);
    if (lineCount && lines.length > lineCount) {
      lines = lines.slice(-lineCount);
      cut = true;
    }
    return { text: lines.join('\n'), cut };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/**
 * The log of the deploy that is running: the newest file that isn't older than its start.
 * @param {import('./Paths.js').Paths} paths
 * @param {string} name already checked
 * @param {string} start the running marker's, 2026-12-19T10:00:00Z
 * @returns {Promise<string | null>}
 */
export async function runningLog(paths, name, start) {
  const from = start.replaceAll(/[-:]/g, '');
  if (!/^\d{8}T\d{6}Z$/.test(from)) return null;
  const files = await readdir(paths.logs(name)).catch(() => /** @type {string[]} */ ([]));
  return files.filter((file) => LOG_PATTERN.test(file) && file.slice(0, 16) >= from).sort().at(-1) ?? null;
}

/**
 * GET http://127.0.0.1:PORT+HEALTH_PATH: a 200 is healthy, as for the engine (formats.md §4).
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
      done(res.statusCode === 200 ? { ok: true, detail: '200' } : { ok: false, detail: `HTTP ${res.statusCode}` });
      // The status is the answer; a body could go on for ever.
      req.destroy();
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
 * The server's numbers (A8), read now. Each is null when it can't be read; none stops the page.
 * @param {import('./Paths.js').Paths} paths
 * @returns {Promise<HostNumbers>}
 */
export async function realHostNumbers(paths) {
  /** @type {HostNumbers['disk']} */
  let disk = null;
  try {
    const stats = await statfs(paths.disk);
    disk = { total: stats.blocks * stats.bsize, free: stats.bavail * stats.bsize };
  } catch {
    disk = null;
  }
  const isWindows = process.platform === 'win32';
  return {
    disk,
    // os.freemem() is MemAvailable on Linux: what can be used without swapping.
    memory: { total: totalmem(), free: freemem() },
    load: isWindows ? null : loadavg(),
    uptime: uptime(),
    rebootPending: existsSync(paths.rebootRequired),
  };
}
