// @ts-check
// What the monitor asks the server and its projects (host.md H34). Commands run through a runner that takes an argument
// array and never a shell. Every check gives up after its own timeout and answers with "not known" instead of failing.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { request } from 'node:http';
import { freemem, totalmem } from 'node:os';
import { connect } from 'node:tls';

/**
 * @typedef {{ ok: boolean, stdout: string }} RunResult
 * @typedef {(command: string, args: string[], timeoutMs: number) => Promise<RunResult>} Runner
 * @typedef {{ ok: boolean, detail: string, ms: number }} Health
 * @typedef {(port: number, path: string) => Promise<Health>} HealthCheck
 * @typedef {{ expires: number | null, error: string }} CertificateResult expires in seconds since the epoch
 * @typedef {(host: string) => Promise<CertificateResult>} CertificateCheck
 * @typedef {{ total: number, free: number }} Space bytes
 * @typedef {{ disk: Space | null, memory: Space | null, rebootNeeded: boolean | null }} HostNumbers
 */

const COMMAND_TIMEOUT = 5000;
const APT_TIMEOUT = 15000;
const HEALTH_TIMEOUT = 5000;
const TLS_TIMEOUT = 5000;
/** A CPU share is only of "the last minute" when the last pass was about that long ago. */
const CPU_MAX_GAP = 5 * 60 * 1000;

/**
 * Runs commands with execFile: an argument array, no shell, and a timeout.
 * @type {Runner}
 */
export function realRunner(command, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, SYSTEMD_COLORS: '0', LC_ALL: 'C.UTF-8' } },
      (error, stdout) => resolve({ ok: !error, stdout: String(stdout) }),
    );
  });
}

/** @param {unknown} error a short name for it; its message may hold an address */
export function errorCode(error) {
  const cause = /** @type {{ code?: unknown, name?: unknown, cause?: { code?: unknown } } | null} */ (error);
  for (const name of [cause?.cause?.code, cause?.code, cause?.name]) {
    if (typeof name === 'string' && /^\w{1,60}$/.test(name)) return name;
  }
  return 'error';
}

/**
 * GET http://127.0.0.1:PORT+HEALTH_PATH: a 200 is up.
 * @type {HealthCheck}
 */
export function realHealthCheck(port, path) {
  const start = performance.now();
  return new Promise((resolve) => {
    /** @param {boolean} ok @param {string} detail */
    const done = (ok, detail) => {
      clearTimeout(timer);
      resolve({ ok, detail, ms: Math.round(performance.now() - start) });
    };
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', agent: false }, (res) => {
      done(res.statusCode === 200, res.statusCode === 200 ? '200' : `HTTP ${res.statusCode}`);
      // Only the status matters; a body that never ends mustn't hold the pass up.
      req.destroy();
    });
    const timer = setTimeout(() => {
      done(false, `no answer in ${HEALTH_TIMEOUT / 1000} s`);
      req.destroy();
    }, HEALTH_TIMEOUT);
    req.on('error', (error) => done(false, errorCode(error)));
    req.end();
  });
}

/**
 * When the certificate Caddy serves for a host ends: asked on this server, so DNS has no say in it. Whether it is
 * trusted isn't checked: `CERTS=internal` ones aren't.
 * @param {string} host
 * @param {number} [port]
 * @returns {Promise<CertificateResult>}
 */
export function realCertificateCheck(host, port = 443) {
  return new Promise((resolve) => {
    /** @param {number | null} expires @param {string} error */
    const done = (expires, error) => {
      clearTimeout(timer);
      resolve({ expires, error });
      socket.destroy();
    };
    const socket = connect({ host: '127.0.0.1', port, servername: host, rejectUnauthorized: false }, () => {
      const expires = Date.parse(socket.getPeerCertificate().valid_to);
      if (Number.isNaN(expires)) done(null, 'no certificate');
      else done(Math.floor(expires / 1000), '');
    });
    const timer = setTimeout(() => done(null, `no answer in ${TLS_TIMEOUT / 1000} s`), TLS_TIMEOUT);
    socket.on('error', (error) => done(null, errorCode(error)));
  });
}

/**
 * @param {import('./Files.js').Paths} paths
 * @returns {Promise<HostNumbers>}
 */
export async function realHostNumbers(paths) {
  /** @type {Space | null} */
  let disk = null;
  try {
    const stats = await statfs(paths.disk);
    disk = { total: stats.blocks * stats.bsize, free: stats.bavail * stats.bsize };
  } catch {
    disk = null;
  }
  // os.freemem() is MemAvailable on Linux: what can be used without swapping.
  return { disk, memory: { total: totalmem(), free: freemem() }, rebootNeeded: existsSync(paths.rebootRequired) };
}

/**
 * A count systemd gives; it says `[not set]`, or the largest 64-bit number, for one it doesn't have.
 * @param {string | undefined} value
 */
function count(value) {
  return value !== undefined && /^\d{1,16}$/.test(value) ? Number(value) : null;
}

/**
 * A project's service, and the CPU time to compare the next pass with.
 * @param {Runner} run
 * @param {string} unit made from a checked project name
 * @param {number} nowMs
 * @param {{ at: number, nsec: number } | null} last
 * @returns {Promise<{ service: import('./Files.js').Service | null, cpu: { at: number, nsec: number } | null }>}
 */
export async function serviceState(run, unit, nowMs, last) {
  const result = await run('systemctl', [
    'show', unit, '--property=ActiveState,SubState,StateChangeTimestamp,NRestarts,MemoryCurrent,CPUUsageNSec',
    '--timestamp=unix', '--no-pager',
  ], COMMAND_TIMEOUT);
  /** @type {Map<string, string>} */
  const values = new Map();
  for (const line of result.ok ? result.stdout.split('\n') : []) {
    const index = line.indexOf('=');
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  const active = values.get('ActiveState') ?? '';
  if (!/^[a-z-]+$/.test(active)) return { service: null, cpu: null };
  const sub = values.get('SubState') ?? '';
  const nsec = count(values.get('CPUUsageNSec'));
  const gap = last ? nowMs - last.at : 0;
  // Less CPU time than before: the service was started again, and counts from zero.
  const share = last && nsec !== null && nsec >= last.nsec && gap > 0 && gap <= CPU_MAX_GAP
    ? (nsec - last.nsec) / (gap * 1e6) : null;
  return {
    service: {
      active,
      sub: /^[a-z-]+$/.test(sub) ? sub : '',
      since: count(/^@(\d+)$/.exec(values.get('StateChangeTimestamp') ?? '')?.[1]),
      restarts: count(values.get('NRestarts')),
      memory: count(values.get('MemoryCurrent')),
      cpu: share === null ? null : Math.round(share * 1000) / 1000,
    },
    cpu: nsec === null ? null : { at: nowMs, nsec },
  };
}

/**
 * How many security updates are waiting: what an upgrade would install from a `-security` archive. A simulation, which
 * needs no privileges and changes nothing.
 * @param {Runner} run
 * @returns {Promise<number | null>}
 */
export async function securityUpdates(run) {
  const result = await run('apt-get', ['-s', '-o', 'Debug::NoLocking=1', 'dist-upgrade'], APT_TIMEOUT);
  if (!result.ok) return null;
  // Inst libssl3 [3.0.13-1] (3.0.13-2 Ubuntu:26.04/resolute-updates, Ubuntu:26.04/resolute-security [amd64])
  return result.stdout.split('\n').filter((line) => /^Inst \S+ .*\([^)]*-security\b/.test(line)).length;
}
