// @ts-check
// The monitor (host.md H34): one pass over the projects and the server, started every minute by cbvps-monitor.timer as
// the account cbvps-monitor, which has no privileges. It reads what the engine writes, checks each project, writes
// what it found for the admin page (formats.md §4), and sends the alerts. It runs in place from /srv/cbvps/monitor.
//
//   node monitor/Monitor.js                one pass
//   node monitor/Monitor.js --test-alert   sends one message to ALERT_URL; exits with 1 when it doesn't arrive
//
// host.conf is root's; systemd passes it as a credential, and it is read from $CREDENTIALS_DIRECTORY. By hand:
//   sudo CREDENTIALS_DIRECTORY=/etc/cbvps node /srv/cbvps/monitor/Monitor.js --test-alert
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  alertText, changeMessage, cleanText, duration, failureMessage, parseConfig, postAlert, sendHeartbeat,
} from './Alerts.js';
import {
  errorCode, realCertificateCheck, realHealthCheck, realHostNumbers, realRunner, securityUpdates, serviceState,
} from './Checks.js';
import {
  dropRecords, makePaths, newFailures, newProjectState, parseBackup, parseCertificates, parseRecord, parseSnapshot, parseUpdatesEnd,
  parseState, readSites, readText, SERVER_NAME, writeRecord, writeState,
} from './Files.js';
import { clearRecord, countCheck, healthTarget, keepRecord } from './Project.js';

/**
 * @typedef {object} Options stand-ins, for the tests
 * @property {string} [root] CBVPS_ROOT: a folder instead of `/`
 * @property {string} [credentials] the folder host.conf is in
 * @property {import('./Checks.js').Runner} [run]
 * @property {import('./Checks.js').HealthCheck} [health]
 * @property {import('./Checks.js').CertificateCheck} [certificate]
 * @property {(paths: import('./Files.js').Paths) => Promise<import('./Checks.js').HostNumbers>} [host]
 * @property {typeof fetch} [fetch]
 * @property {() => number} [now] ms since the epoch
 * @property {(line: string) => void} [log]
 *
 * @typedef {import('./Files.js').State} State
 * @typedef {import('./Files.js').Certificate} Certificate
 */

const HOUR = 3600;
const CERTIFICATE_DAYS = 14;
/** A new site has no certificate for a while: its page needn't say so for an hour after it has one. */
const CERTIFICATE_RETRY = 5 * 60;
const DISK_FULL = 0.9;
const DISK_FINE = 0.85;
const BACKUP_MAX_AGE = 50 * HOUR;
/** A marker older than any deploy can take was left by an engine that was killed. */
const RUNNING_MAX_AGE = HOUR;
/** No new alert is started after this long, so the pass ends well inside a minute. */
const ALERTS_TIME = 10000;

/** @param {Options} options */
function withDefaults(options) {
  return {
    paths: makePaths(options.root ?? process.env.CBVPS_ROOT ?? ''),
    credentials: options.credentials ?? process.env.CREDENTIALS_DIRECTORY ?? '',
    run: options.run ?? realRunner,
    health: options.health ?? realHealthCheck,
    certificate: options.certificate ?? realCertificateCheck,
    host: options.host ?? realHostNumbers,
    fetch: options.fetch ?? fetch,
    now: options.now ?? Date.now,
    log: options.log ?? console.log,
  };
}

/** @typedef {ReturnType<typeof withDefaults>} Monitor */

/** @param {Monitor} monitor */
async function readConfig({ credentials }) {
  return parseConfig(credentials ? await readText(`${credentials}/host.conf`) : null);
}

/**
 * A host's certificate, asked for once an hour, or every five minutes while that fails.
 * @param {Monitor} monitor
 * @param {string} host
 * @param {Certificate | null | undefined} last
 * @param {number} now
 * @returns {Promise<Certificate>}
 */
async function checkCertificate(monitor, host, last, now) {
  const wait = last?.error ? CERTIFICATE_RETRY : HOUR;
  if (last?.host === host && now - last.checked >= 0 && now - last.checked < wait) return last;
  return { host, ...await monitor.certificate(host), checked: now };
}

/** @param {string} folder @param {number} now */
async function isRunning(folder, now) {
  const text = await readText(`${folder}/running`);
  if (text === null) return false;
  const start = Date.parse(text.trim().split('\t')[2] ?? '') / 1000;
  return Number.isNaN(start) || now - start < RUNNING_MAX_AGE;
}

/**
 * One project's pass. It changes nothing but its own part of the state.
 * @param {Monitor} monitor
 * @param {string} name
 * @param {State} state
 * @param {number} nowMs
 * @returns {Promise<{ record: import('./Files.js').ProjectRecord, alerts: string[] }>}
 */
async function checkProject(monitor, name, state, nowMs) {
  const { paths } = monitor;
  const now = Math.floor(nowMs / 1000);
  const folder = paths.status(name);
  const own = state.projects.get(name) ?? newProjectState();
  state.projects.set(name, own);
  const [last, snapshot] = await Promise.all([
    readText(paths.project(name)).then(parseRecord),
    readText(`${folder}/snapshot`).then(parseSnapshot),
  ]);
  const target = healthTarget(snapshot);
  const hasService = 'port' in target || (target.reason === 'not known' && snapshot !== null);
  const hasSite = Boolean(snapshot?.commit && !snapshot.parked && snapshot.site);
  const [health, { service, cpu }, certificate] = await Promise.all([
    'port' in target ? checkHealth(monitor, folder, target, now) : null,
    hasService ? serviceState(monitor.run, `${name}.service`, nowMs, own.cpu) : { service: null, cpu: null },
    snapshot && hasSite ? checkCertificate(monitor, snapshot.site, last?.certificate, now) : null,
  ]);
  own.cpu = cpu;
  const { record, change } = 'reason' in target
    ? { record: clearRecord(last, own, target.reason, now), change: null }
    : health ? countCheck(last, own, health, now) : { record: keepRecord(last, now), change: null };
  // Read after the check, so a deploy that failed during it is in this pass's alerts.
  const failures = await checkHistory(monitor, name, state);
  return {
    record: { ...record, service, certificate },
    alerts: [...failures, ...(change ? [changeMessage(name, change)] : [])],
  };
}

/**
 * The health check, or null while a deploy runs, or when one began during a check that failed.
 * @param {Monitor} monitor
 * @param {string} folder
 * @param {{ port: number, path: string }} target
 * @param {number} now
 */
async function checkHealth(monitor, folder, target, now) {
  if (await isRunning(folder, now)) return null;
  const health = await monitor.health(target.port, target.path);
  return !health.ok && await isRunning(folder, now) ? null : health;
}

/**
 * Alerts for the failures new in a history.
 * @param {Monitor} monitor
 * @param {string} name
 * @param {State} state
 */
async function checkHistory({ paths }, name, state) {
  const own = state.projects.get(name) ?? newProjectState();
  state.projects.set(name, own);
  const { last, failures } = newFailures(await readText(`${paths.status(name)}/history`), own.history, state.started);
  own.history = last;
  return failures.map((failure) => failureMessage(name, failure));
}

/**
 * Something that is wrong until it is right again: one alert when it starts and one when it ends. `wrong` null: not
 * known, so nothing changes.
 * @param {State} state
 * @param {string} condition
 * @param {boolean | null} wrong
 * @param {string} started
 * @param {string} ended
 * @returns {string[]}
 */
function follow(state, condition, wrong, started, ended) {
  if (wrong === null || wrong === state.conditions.has(condition)) return [];
  if (wrong) state.conditions.add(condition);
  else state.conditions.delete(condition);
  return [wrong ? started : ended];
}

/**
 * The disk, the updates, cbvps's own certificates and history, and the backups.
 * @param {Monitor} monitor
 * @param {State} state
 * @param {number} now
 */
async function checkServer(monitor, state, now) {
  const { paths } = monitor;
  const folder = paths.status(SERVER_NAME);
  const [lastCertificates, snapshot, installed] = await Promise.all([
    readText(paths.server).then(parseCertificates),
    readText(`${folder}/snapshot`).then(parseSnapshot),
    readText(`${folder}/updates`).then(parseUpdatesEnd),
  ]);
  const hosts = new Set([
    snapshot?.site ?? '', snapshot?.domain && snapshot.adminAccess === 'web' ? `admin.${snapshot.domain}` : '',
  ].filter((host) => host !== ''));
  const updatesDue = !state.updates || now - state.updates.checked >= HOUR || now < state.updates.checked
    // Just installed: the count from before would ask for it again.
    || (installed !== null && installed >= state.updates.checked);
  const [numbers, updates, certificates, alerts, backup] = await Promise.all([
    monitor.host(paths),
    updatesDue ? securityUpdates(monitor.run) : null,
    Promise.all([...hosts].map((host) =>
      checkCertificate(monitor, host, lastCertificates.find((last) => last.host === host), now))),
    checkHistory(monitor, SERVER_NAME, state),
    readText(`${folder}/backup`).then(parseBackup),
  ]);
  if (updatesDue) state.updates = { checked: now, count: updates };
  const { disk } = numbers;
  if (disk && disk.total > 0) {
    const used = 1 - disk.free / disk.total;
    const percent = `${Math.round(used * 100)}%`;
    const wrong = used > DISK_FULL ? true : used < DISK_FINE ? false : null;
    alerts.push(...follow(state, 'disk', wrong, `the disk is ${percent} full.`, `the disk has room again: ${percent} full.`));
  }
  if (snapshot) alerts.push(...followBackups(state, snapshot.backups, backup, now));
  return {
    record: {
      checked: now, disk, memory: numbers.memory, securityUpdates: state.updates?.count ?? null,
      rebootNeeded: numbers.rebootNeeded, certificates,
    },
    alerts,
  };
}

/**
 * @param {State} state
 * @param {boolean} setUp
 * @param {ReturnType<typeof parseBackup>} backup
 * @param {number} now
 * @returns {string[]}
 */
function followBackups(state, setUp, backup, now) {
  if (!setUp) {
    state.backupsSince = null;
    state.conditions.delete('backup');
    return [];
  }
  state.backupsSince = backup ? now : state.backupsSince ?? now;
  const old = now - (backup?.at ?? state.backupsSince) > BACKUP_MAX_AGE;
  let started = 'the last backup failed.';
  if (backup && !backup.ok) {
    const detail = cleanText(backup.detail);
    if (detail) started = `the last backup failed: ${detail}.`;
  } else {
    started = backup ? `the last backup is ${duration(now - backup.at)} old.` : 'no backup has run yet.';
  }
  // No backup, and not for long: it may only not have run yet, so what was wrong still is.
  const wrong = old || (backup ? !backup.ok : null);
  return follow(state, 'backup', wrong, started, 'backups work again.');
}

/**
 * Certificates that end soon. The ones of hosts that are gone are forgotten.
 * @param {State} state
 * @param {Certificate[]} certificates
 * @param {number} now
 * @returns {string[]}
 */
function followCertificates(state, certificates, now) {
  const known = new Set(certificates.map(({ host }) => `certificate:${host}`));
  for (const condition of state.conditions) {
    if (condition.startsWith('certificate:') && !known.has(condition)) state.conditions.delete(condition);
  }
  return certificates.flatMap(({ host, expires }) => {
    const left = expires === null ? null : expires - now;
    const ends = left !== null && left <= 0 ? 'has ended' : `ends in ${duration(left ?? 0)}`;
    return follow(state, `certificate:${host}`, left === null ? null : left < CERTIFICATE_DAYS * 24 * HOUR,
      `the certificate of ${host} ${ends}, and wasn't renewed.`, `the certificate of ${host} was renewed.`);
  });
}

/**
 * Sends what is waiting, oldest first, and forgets each only once it has arrived; stops at the first that doesn't.
 * The rest goes with the next pass.
 * @param {Monitor} monitor
 * @param {State} state
 * @param {import('./Alerts.js').Config} config
 * @param {number} now
 * @param {string} domain
 * @returns {Promise<string[]>} what went wrong
 */
async function sendPending(monitor, state, config, now, domain) {
  const start = performance.now();
  while (state.pending.length > 0 && performance.now() - start < ALERTS_TIME) {
    const error = await postAlert(monitor.fetch, config.alertUrl, alertText(state.pending[0], domain, now));
    if (error) return [`An alert couldn't be sent (${error}); it is tried again every minute.`];
    state.pending.shift();
    // Now, not at the end: a pass that is stopped mustn't send it twice.
    await writeState(monitor.paths, state);
  }
  return [];
}

/**
 * One pass.
 * @param {Options} [options]
 * @returns {Promise<boolean>} false when something couldn't be checked or written
 */
export async function runPass(options = {}) {
  const monitor = withDefaults(options);
  const { paths } = monitor;
  const nowMs = monitor.now();
  const now = Math.floor(nowMs / 1000);
  const [config, state, sites] = await Promise.all([
    readConfig(monitor), readText(paths.state).then((text) => parseState(text, now)), readSites(paths),
  ]);
  /** What stops the pass from having worked. @type {string[]} */
  const broken = [];
  /** @type {string[]} */
  const alerts = [];
  /** @type {Map<string, unknown>} */
  const records = new Map();
  /** @type {Certificate[]} */
  const certificates = [];
  /**
   * @template T
   * @param {string} what
   * @param {Promise<T>} work
   */
  const attempt = async (what, work) => {
    try {
      return await work;
    } catch (error) {
      broken.push(`${what} failed (${errorCode(error)}).`);
      return null;
    }
  };
  // Without the list, no project is checked and none is forgotten.
  if (!sites) broken.push('/etc/cbvps/sites can\'t be read, so no project is checked.');
  const [server, ...projects] = await Promise.all([
    attempt('Checking the server', checkServer(monitor, state, now)),
    ...(sites ?? []).map((name) => attempt(`Checking ${name}`, checkProject(monitor, name, state, nowMs))),
  ]);
  if (server) {
    records.set(paths.server, server.record);
    alerts.push(...server.alerts);
    certificates.push(...server.record.certificates);
  }
  projects.forEach((project, index) => {
    if (!project || !sites) return;
    records.set(paths.project(sites[index]), project.record);
    alerts.push(...project.alerts);
    if (project.record.certificate) certificates.push(project.record.certificate);
  });
  if (broken.length === 0) alerts.push(...followCertificates(state, config.publicCertificates ? certificates : [], now));
  if (sites) {
    for (const name of state.projects.keys()) {
      if (name !== SERVER_NAME && !sites.includes(name)) state.projects.delete(name);
    }
  }
  state.pending = config.alertUrl ? [...state.pending, ...alerts.map((text) => ({ at: now, text }))] : [];

  // The state first: what isn't remembered mustn't be sent, or it would be sent again every minute. Then the next pass
  // sees the same changes again, and there is no heartbeat.
  const remembered = await attempt('Writing the state', writeState(paths, state).then(() => true));
  if (remembered) {
    await Promise.all([...records].map(([path, record]) => attempt('Writing a record', writeRecord(path, record))));
    if (sites) await attempt('Deleting old records', dropRecords(paths, sites));
  }
  const problems = [...config.problems];
  if (remembered && config.alertUrl) {
    const sent = await attempt('Sending the alerts', sendPending(monitor, state, config, now, config.domain));
    problems.push(...(sent ?? []));
  }
  if (broken.length === 0 && config.heartbeatUrl) {
    const error = await sendHeartbeat(monitor.fetch, config.heartbeatUrl);
    if (error) problems.push(`The heartbeat couldn't be sent (${error}).`);
  }

  // Each problem is printed when it starts, not every minute.
  const said = [...problems, ...broken];
  for (const line of said) {
    if (!state.said.includes(line)) monitor.log(line);
  }
  if (state.said.join('\n') !== said.join('\n') && remembered) {
    state.said = said;
    await attempt('Writing the state', writeState(paths, state));
  }
  return broken.length === 0;
}

/**
 * Sends one message to ALERT_URL.
 * @param {Options} [options]
 * @returns {Promise<boolean>}
 */
export async function testAlert(options = {}) {
  const monitor = withDefaults(options);
  const { alertUrl, domain, problems } = await readConfig(monitor);
  if (!alertUrl) {
    monitor.log(problems[0] ?? 'ALERT_URL isn\'t set in host.conf.');
    return false;
  }
  const at = Math.floor(monitor.now() / 1000);
  const error = await postAlert(monitor.fetch, alertUrl, alertText({ at, text: 'a test alert: alerts work.' }, domain, at));
  monitor.log(error ? `The test alert couldn't be sent (${error}).` : 'The test alert was sent.');
  return error === '';
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--test-alert')) {
    console.error('Usage: node monitor/Monitor.js [--test-alert]');
    process.exit(2);
  }
  const worked = args.length === 1 ? await testAlert() : await runPass();
  process.exit(worked ? 0 : 1);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(`The monitor failed (${errorCode(error)}).`);
    process.exit(1);
  });
}
