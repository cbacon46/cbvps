// @ts-check
// The monitor (docs/host.md H34, docs/formats.md §4), run one pass at a time over a throwaway root folder, with
// stand-ins for systemctl, apt-get, the health and certificate checks, the host's numbers, fetch and the clock. The
// real checks are tried against servers on 127.0.0.1. Runs anywhere, Windows included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanText, duration, failureMessage, parseConfig } from '../monitor/Alerts.js';
import { realCertificateCheck, realHealthCheck, securityUpdates } from '../monitor/Checks.js';
import { newFailures } from '../monitor/Files.js';
import { runPass, testAlert } from '../monitor/Monitor.js';

const START = Date.parse('2026-12-19T12:00:00Z') / 1000;
const DAY = 86400;
const ALERT_URL = 'https://hooks.example.net/services/T0/SECRET-ALERT';
const HEARTBEAT_URL = 'https://ping.example.net/SECRET-HEARTBEAT';
const OWN = '/var/lib/cbvps-monitor';
const MONITOR = fileURLToPath(new URL('../monitor/Monitor.js', import.meta.url));
const HASH = 'a1b2c3d4e5'.repeat(4);
const OLD_HASH = '0f9e8d7c6b'.repeat(4);

/** @param {number} at seconds */
const iso = (at) => new Date(at * 1000).toISOString().replace('.000Z', 'Z');

/**
 * One history line (formats.md §1).
 * @param {{ start: number, action?: string, from?: string, result?: string, step?: string, note?: string }} entry
 */
function historyLine({ start, action = 'deploy', from = OLD_HASH, result = 'failed', step = 'test', note = '' }) {
  return `${[iso(start), 'timer', action, from, HASH, result, result === 'ok' ? '' : step, 30, note, ''].join('\t')}\n`;
}

/**
 * A server with one project, `shop`, up and running, and a monitor that can be moved on a minute at a time.
 * @param {import('node:test').TestContext} t
 */
function makeServer(t) {
  const root = mkdtempSync(join(tmpdir(), 'cbvps-monitor-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, OWN), { recursive: true });
  /** @param {string} path @param {string} text */
  const write = (path, text) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const server = {
    root,
    write,
    /** @param {string} path */
    remove: (path) => rmSync(join(root, path), { recursive: true, force: true }),
    /** @param {string} file @param {string} text @param {string} [name] */
    status: (file, text, name = 'shop') => write(`/var/lib/cbvps/status/${name}/${file}`, text),
    /** @param {Record<string, string | number>} [values] @param {string} [name] */
    snapshot(values = {}, name = 'shop') {
      const all = { NAME: name, COMMIT: HASH, PORT: 3001, HEALTH_PATH: '/healthz', ...values };
      server.status('snapshot', Object.entries(all).map(([key, value]) => `${key}=${value}\n`).join(''), name);
    },
    /** @param {Record<string, string | number>} [values] */
    ownSnapshot(values = {}) {
      server.snapshot({ PORT: '', HEALTH_PATH: '', DOMAIN: 'example.org', ...values }, 'cbvps');
    },
    /** @param {Record<string, string>} [values] */
    config(values = {}) {
      const all = { DOMAIN: 'example.org', ALERT_URL, HEARTBEAT_URL, ...values };
      write('/etc/cbvps/host.conf', `# config\n${Object.entries(all).map(([key, value]) => `${key}=${value}\n`).join('')}`);
    },
    /** @param {string} [name] */
    record: (name = 'shop') => JSON.parse(readFileSync(join(root, OWN, `${name}.json`), 'utf8')),
    now: START,
    /** What each port answers; 200 when it isn't here. @type {Map<number, string>} */
    answers: new Map(),
    ms: 10,
    /** @type {number[]} */
    checked: [],
    beforeAnswer: () => {},
    /** Seconds until each host's certificate ends. @type {Map<string, number | null>} */
    certificates: new Map(),
    /** @type {string[]} */
    certificateChecks: [],
    unit: { ActiveState: 'active', SubState: 'running', StateChangeTimestamp: `@${START - 100}`, NRestarts: '2', MemoryCurrent: '1000', CPUUsageNSec: '5000000000' },
    apt: '',
    aptRuns: 0,
    /** @type {import('../monitor/Checks.js').HostNumbers} */
    host: { disk: { total: 100, free: 50 }, memory: { total: 100, free: 50 }, rebootNeeded: false },
    /** What ALERT_URL does with a message. @type {() => Response} */
    receive: () => new Response('ok'),
    /** @type {string[]} */
    alerts: [],
    heartbeats: 0,
    /** @type {string[]} */
    log: [],
    /** @returns {import('../monitor/Monitor.js').Options} */
    options: () => ({
      root,
      credentials: join(root, '/etc/cbvps'),
      now: () => server.now * 1000,
      log: (line) => server.log.push(line),
      host: async () => server.host,
      health: async (port, path) => {
        assert.equal(path, '/healthz');
        server.checked.push(port);
        server.beforeAnswer();
        const answer = server.answers.get(port) ?? '200';
        if (answer === 'throw') throw new Error(`a check that fails, ${ALERT_URL}`);
        return { ok: answer === '200', detail: answer, ms: server.ms };
      },
      certificate: async (host) => {
        server.certificateChecks.push(host);
        const left = server.certificates.get(host);
        if (left === null) return { expires: null, error: 'ECONNREFUSED' };
        return { expires: server.now + (left ?? 60 * DAY), error: '' };
      },
      run: async (command, args) => {
        if (command === 'apt-get') {
          server.aptRuns += 1;
          return { ok: true, stdout: server.apt };
        }
        assert.equal(command, 'systemctl');
        assert.match(args[1], /^[a-z-]+\.service$/);
        return { ok: true, stdout: Object.entries(server.unit).map(([key, value]) => `${key}=${value}\n`).join('') };
      },
      fetch: async (url, options) => {
        if (url === HEARTBEAT_URL) {
          server.heartbeats += 1;
          return new Response('ok');
        }
        assert.equal(url, ALERT_URL);
        assert.equal(options?.method, 'POST');
        const body = JSON.parse(String(options?.body));
        assert.deepEqual(Object.keys(body), ['text', 'content']);
        assert.equal(body.text, body.content);
        const response = server.receive();
        if (response.ok) server.alerts.push(body.text);
        return response;
      },
    }),
    /** One pass, a minute after the last. */
    async pass() {
      const worked = await runPass(server.options());
      server.now += 60;
      return worked;
    },
    /** @param {number} count */
    async passes(count) {
      for (let index = 0; index < count; index += 1) assert.equal(await server.pass(), true, server.log.join('\n'));
    },
    /** The alerts since the last time this was asked. */
    newAlerts: () => server.alerts.splice(0),
  };
  write('/etc/cbvps/sites', '# projects\nshop\n');
  server.config();
  server.snapshot();
  server.ownSnapshot();
  return server;
}

test('a pass writes each project and the server as formats.md §4 says', async (t) => {
  const server = makeServer(t);
  server.snapshot({ SITE: 'shop.example.org' });
  server.ownSnapshot({ SITE: 'example.org', ADMIN_ACCESS: 'web' });
  server.apt = [
    'Inst libssl3 [3.0.13-1] (3.0.13-2 Ubuntu:26.04/resolute-updates, Ubuntu:26.04/resolute-security [amd64])',
    'Inst curl [8.5.0-1] (8.5.0-2 Ubuntu:26.04/resolute-security [amd64])',
    'Inst not-security [1] (2 Ubuntu:26.04/resolute-updates [amd64])',
    'Conf curl (8.5.0-2 Ubuntu:26.04/resolute-security [amd64])',
  ].join('\n');
  await server.passes(1);
  server.unit.CPUUsageNSec = '29000000000';
  server.ms = 21;
  await server.passes(1);
  assert.deepEqual(server.record(), {
    checked: START + 60, up: true, since: START, detail: '200', ms: 21,
    service: { active: 'active', sub: 'running', since: START - 100, restarts: 2, memory: 1000, cpu: 0.4 },
    certificate: { host: 'shop.example.org', expires: START + 60 * DAY, error: '', checked: START },
    recent: [[START, 10], [START + 60, 21]],
    days: [{ day: '2026-12-19', checks: 2, ok: 2, ms: 16 }],
    outages: [],
  });
  assert.deepEqual(server.record('server'), {
    checked: START + 60, disk: { total: 100, free: 50 }, memory: { total: 100, free: 50 }, securityUpdates: 2,
    rebootNeeded: false,
    certificates: ['example.org', 'admin.example.org']
      .map((host) => ({ host, expires: START + 60 * DAY, error: '', checked: START })),
  });
  assert.deepEqual(server.newAlerts(), []);
  assert.equal(server.heartbeats, 2);
  assert.deepEqual(server.log, [], 'a pass with nothing wrong prints nothing');
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(server.root, OWN, 'shop.json')).mode & 0o777, 0o644);
    assert.equal(statSync(join(server.root, OWN, '.state.json')).mode & 0o777, 0o600);
  }
});

test('security updates are counted hourly, and again once an install of them has ended', async (t) => {
  const server = makeServer(t);
  await server.passes(3);
  assert.equal(server.aptRuns, 1);
  server.status('updates', `${iso(server.now)}\trunning\t\n`, 'cbvps');
  await server.passes(2);
  assert.equal(server.aptRuns, 1, 'not while it runs');
  server.status('updates', `${iso(server.now - 10)}\tok\t5 installed\n`, 'cbvps');
  await server.passes(3);
  assert.equal(server.aptRuns, 2, 'once');
});

test('two failures in a row are an outage from the first; one alert when it starts and one when it ends', async (t) => {
  const server = makeServer(t);
  await server.passes(1);
  server.answers.set(3001, 'HTTP 502');
  await server.passes(1);
  assert.equal(server.record().up, true, 'one failure is not an outage');
  assert.deepEqual(server.newAlerts(), []);
  await server.passes(1);
  let record = server.record();
  assert.equal(record.up, false);
  assert.equal(record.since, START + 60);
  assert.equal(record.ms, null);
  assert.deepEqual(record.outages, [{ start: START + 60, end: null, detail: 'HTTP 502' }]);
  assert.deepEqual(server.newAlerts(), ['[example.org] shop is down since 2026-12-19 12:01 UTC: HTTP 502.']);
  await server.passes(3);
  assert.deepEqual(server.newAlerts(), [], 'not said again while it lasts');
  server.answers.delete(3001);
  await server.passes(1);
  record = server.record();
  assert.equal(record.up, true);
  assert.equal(record.since, START + 360);
  assert.deepEqual(record.outages, [{ start: START + 60, end: START + 360, detail: 'HTTP 502' }]);
  assert.deepEqual(record.days, [{ day: '2026-12-19', checks: 7, ok: 2, ms: 10 }]);
  assert.deepEqual(record.recent.map((/** @type {number[]} */ entry) => entry[1]), [10, -1, -1, -1, -1, -1, 10]);
  assert.deepEqual(server.newAlerts(), ['[example.org] shop is back up, after 5 minutes.']);
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), []);
});

test('single failures with a success between them are never an outage', async (t) => {
  const server = makeServer(t);
  for (const answer of ['HTTP 500', '200', 'HTTP 500', '200']) {
    server.answers.set(3001, answer);
    await server.passes(1);
  }
  assert.deepEqual(server.record().outages, []);
  assert.deepEqual(server.newAlerts(), []);
});

test('failures on both sides of a time the server was off are not in a row', async (t) => {
  const server = makeServer(t);
  await server.passes(1);
  server.answers.set(3001, 'ECONNREFUSED');
  await server.passes(1);
  server.now += 8 * 3600;
  await server.passes(1);
  assert.deepEqual(server.record().outages, []);
  await server.passes(1);
  assert.equal(server.record().outages[0].start, server.now - 120);
});

test('nothing is counted while a deploy runs, or when one starts during a check that fails', async (t) => {
  const server = makeServer(t);
  await server.passes(1);
  const before = server.record();
  server.answers.set(3001, 'ECONNREFUSED');
  server.status('running', `deploy\ttimer\t${iso(server.now)}\n`);
  await server.passes(3);
  assert.deepEqual(server.checked, [3001], 'it is not even asked');
  assert.deepEqual({ ...server.record(), service: null }, { ...before, checked: START + 180, service: null });
  server.remove('/var/lib/cbvps/status/shop/running');
  server.beforeAnswer = () => server.status('running', `restart\tadmin\t${iso(server.now)}\n`);
  await server.passes(1);
  assert.equal(server.record().days[0].checks, 1);
  // A marker no deploy can be old enough for was left behind; the project is checked again.
  server.beforeAnswer = () => {};
  server.now += 2 * 3600;
  await server.passes(2);
  assert.equal(server.record().up, false);
});

test('a static, parked or undeployed project has nothing to check, and parking ends an outage quietly', async (t) => {
  const server = makeServer(t);
  server.write('/etc/cbvps/sites', 'shop\nflat\nnew\nunknown\n');
  server.snapshot({ STATIC: 1, PORT: '', HEALTH_PATH: '', SITE: 'flat.example.org' }, 'flat');
  server.snapshot({ COMMIT: '', SITE: 'new.example.org' }, 'new');
  server.answers.set(3001, 'HTTP 503');
  await server.passes(2);
  assert.deepEqual(['flat', 'new', 'unknown'].map((name) => [server.record(name).up, server.record(name).detail]),
    [[null, 'static'], [null, 'not deployed'], [null, 'not known']]);
  assert.equal(server.record('flat').service, null);
  assert.equal(server.record('flat').certificate.host, 'flat.example.org');
  assert.equal(server.record('new').certificate, null, 'Caddy has no site for it yet');
  assert.deepEqual(server.record('flat').days, []);
  assert.equal(server.newAlerts().length, 1);
  server.snapshot({ PARKED: iso(server.now), SITE: 'shop.example.org' });
  await server.passes(1);
  const { up, since, detail, certificate, outages } = server.record();
  assert.deepEqual([up, since, detail, certificate], [null, START + 120, 'parked', null]);
  assert.deepEqual(outages, [{ start: START, end: START + 120, detail: 'HTTP 503' }]);
  server.answers.delete(3001);
  server.snapshot();
  await server.passes(1);
  assert.deepEqual(server.newAlerts(), []);
});

test('the lists stay at 120 checks, 90 days and 50 outages', async (t) => {
  const server = makeServer(t);
  await server.passes(1);
  const record = server.record();
  record.recent = Array.from({ length: 120 }, (_, index) => [index, 5]);
  record.days = Array.from({ length: 90 }, (_, index) => (
    { day: new Date((START - (90 - index) * DAY) * 1000).toISOString().slice(0, 10), checks: 1440, ok: 1440, ms: 5 }));
  record.outages = Array.from({ length: 50 }, (_, index) => ({ start: index, end: index + 1, detail: 'HTTP 502' }));
  server.write(`${OWN}/shop.json`, JSON.stringify(record));
  server.answers.set(3001, 'HTTP 502');
  await server.passes(2);
  const { recent, days, outages } = server.record();
  assert.equal(recent.length, 120);
  assert.deepEqual(recent.at(-1), [server.now - 60, -1]);
  assert.equal(days.length, 90);
  assert.equal(days.at(-1).day, '2026-12-19');
  assert.equal(outages.length, 50);
  assert.equal(outages.at(-1).end, null);
});

test('an alert that can\'t be sent is sent by a later pass, once, in order', async (t) => {
  const server = makeServer(t);
  await server.passes(1);
  server.receive = () => { throw new TypeError(`fetch failed for ${ALERT_URL}`, { cause: { code: 'ENOTFOUND' } }); };
  server.answers.set(3001, 'HTTP 502');
  await server.passes(4);
  server.receive = () => new Response('slow down', { status: 429 });
  server.answers.delete(3001);
  await server.passes(4);
  assert.deepEqual(server.alerts, []);
  assert.equal(server.heartbeats, 9, 'the passes themselves worked');
  server.receive = () => new Response('ok');
  await server.passes(1);
  assert.deepEqual(server.newAlerts(), [
    '[example.org] shop is down since 2026-12-19 12:01 UTC: HTTP 502. (2026-12-19 12:02 UTC; this alert is late)',
    '[example.org] shop is back up, after 4 minutes. (2026-12-19 12:05 UTC; this alert is late)',
  ]);
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), []);
  assert.deepEqual(server.log, [
    'An alert couldn\'t be sent (ENOTFOUND); it is tried again every minute.',
    'An alert couldn\'t be sent (HTTP 429); it is tried again every minute.',
  ], 'each problem is printed once');
});

test('of several alerts, the ones that arrived aren\'t sent again when a later one fails', async (t) => {
  const server = makeServer(t);
  server.write('/etc/cbvps/sites', 'shop\nblog\n');
  server.snapshot({ PORT: 3002 }, 'blog');
  await server.passes(1);
  server.answers.set(3001, 'HTTP 502').set(3002, 'HTTP 503');
  let left = 1;
  server.receive = () => new Response('', { status: left-- > 0 ? 200 : 500 });
  await server.passes(2);
  assert.equal(server.alerts.length, 1);
  left = 10;
  await server.passes(2);
  assert.deepEqual(server.newAlerts().map((text) => text.split(' ')[1]), ['shop', 'blog']);
});

test('a new failed deploy is alerted once, and nothing that is older than the monitor', async (t) => {
  const server = makeServer(t);
  const old = historyLine({ start: START - 500 });
  server.status('history', old);
  server.status('history', old, 'cbvps');
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), []);
  const failures = [
    historyLine({ start: server.now, result: 'ok' }),
    historyLine({ start: server.now + 1 }),
    historyLine({ start: server.now + 2, step: 'health', note: 'rolled-back' }),
    historyLine({ start: server.now + 3, step: 'health', note: 'kept' }),
  ];
  server.status('history', old + failures.join(''));
  server.status('history', old + historyLine({ start: server.now, step: 'health', note: 'rolled-back' }), 'cbvps');
  await server.passes(3);
  assert.deepEqual(server.newAlerts(), [
    '[example.org] cbvps: a deploy of a1b2c3d failed at the health step. It was rolled back to the release before it (0f9e8d7).',
    '[example.org] shop: a deploy of a1b2c3d failed at the test step. Nothing to roll back: the release before it (0f9e8d7) still runs.',
    '[example.org] shop: a deploy of a1b2c3d failed at the health step. It was rolled back to the release before it (0f9e8d7).',
    '[example.org] shop: a deploy of a1b2c3d failed at the health step. It was not rolled back: the new release is still in place.',
  ]);
  // Twenty newer lines: the last one seen has left the file.
  server.status('history', Array.from({ length: 20 }, (_, index) =>
    historyLine({ start: server.now + index, result: index === 7 ? 'failed' : 'ok' })).join(''));
  await server.passes(2);
  assert.equal(server.newAlerts().length, 1);
});

test('the first deploy of a project added later is alerted when it fails', async (t) => {
  const server = makeServer(t);
  await server.passes(2);
  server.write('/etc/cbvps/sites', 'shop\nblog\n');
  server.snapshot({ COMMIT: '' }, 'blog');
  server.status('history', historyLine({ start: server.now - 10, from: '' }), 'blog');
  await server.passes(2);
  assert.deepEqual(server.newAlerts(),
    ['[example.org] blog: a deploy of a1b2c3d failed at the test step. It was not rolled back.']);
});

test('a history line from v1, and actions without a release', () => {
  const v1 = historyLine({ start: START }).split('\t').slice(0, 8).join('\t');
  const { last, failures } = newFailures(`${v1}\nhalf a li`, null, START);
  assert.equal(last, 'half a li');
  assert.deepEqual(failures, [{ start: START, action: 'deploy', from: OLD_HASH, to: HASH, step: 'test', note: '' }]);
  const failure = { start: START, from: OLD_HASH, to: HASH, note: '' };
  assert.equal(failureMessage('shop', { ...failure, action: 'restart', step: 'health' }),
    'shop: a restart of a1b2c3d failed at the health step.');
  assert.equal(failureMessage('shop', { ...failure, action: 'settings', step: 'health', note: 'rolled-back' }),
    'shop: changing its settings failed at the health step. It is back on the settings from before.');
  assert.equal(failureMessage('cbvps', { ...failure, action: 'deploy', step: 'files' }),
    'cbvps: a deploy of a1b2c3d failed at the files step.');
});

test('backups: an alert when one fails or none has run for 50 hours, and when they work again', async (t) => {
  const server = makeServer(t);
  server.status('backup', `${iso(START)}\tfailed\twhatever\n`, 'cbvps');
  await server.passes(1);
  assert.deepEqual(server.newAlerts(), [], 'backups aren\'t set up');
  server.ownSnapshot({ BACKUPS: 1 });
  server.status('backup', `${iso(START)}\tfailed\trest:https://me:SECRET@backup.example.net/ said no\n`, 'cbvps');
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), ['[example.org] the last backup failed: (address) said no.']);
  server.status('backup', `${iso(server.now)}\tok\t3 projects\n`, 'cbvps');
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), ['[example.org] backups work again.']);
  server.now += 49 * 3600;
  await server.passes(1);
  assert.deepEqual(server.newAlerts(), []);
  server.now += 3600;
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), ['[example.org] the last backup is 2 days old.']);
});

test('backups that are set up and never run are alerted after 50 hours', async (t) => {
  const server = makeServer(t);
  server.ownSnapshot({ BACKUPS: 1 });
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), []);
  server.now += 50 * 3600;
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), ['[example.org] no backup has run yet.']);
});

test('the disk: an alert over 90%, and another only under 85%', async (t) => {
  const server = makeServer(t);
  for (const free of [11, 9, 5, 12, 9, 14, 16, 12]) {
    server.host = { ...server.host, disk: { total: 100, free } };
    await server.passes(1);
  }
  server.host = { ...server.host, disk: null };
  await server.passes(1);
  assert.deepEqual(server.newAlerts(),
    ['[example.org] the disk is 91% full.', '[example.org] the disk has room again: 84% full.']);
  assert.equal(server.record('server').disk, null);
});

test('certificates: asked for hourly, or sooner while that fails; alerted under 14 days and when renewed', async (t) => {
  const server = makeServer(t);
  server.snapshot({ SITE: 'shop.example.org' });
  server.certificates.set('shop.example.org', 13 * DAY);
  await server.passes(60);
  assert.equal(server.certificateChecks.length, 1);
  assert.equal(server.aptRuns, 1, 'so are the updates');
  assert.deepEqual(server.newAlerts(), ['[example.org] the certificate of shop.example.org ends in 13 days, and wasn\'t renewed.']);
  server.certificates.set('shop.example.org', null);
  await server.passes(4);
  assert.equal(server.certificateChecks.length, 2);
  assert.deepEqual(server.record().certificate,
    { host: 'shop.example.org', expires: null, error: 'ECONNREFUSED', checked: START + 3600 });
  await server.passes(3);
  assert.equal(server.certificateChecks.length, 3, 'five minutes later');
  assert.deepEqual(server.newAlerts(), [], 'not known is not renewed');
  server.certificates.set('shop.example.org', 90 * DAY);
  await server.passes(5);
  assert.deepEqual(server.newAlerts(), ['[example.org] the certificate of shop.example.org was renewed.']);
  server.snapshot({ SITE: 'new.example.org' });
  await server.passes(1);
  assert.equal(server.record().certificate.host, 'new.example.org', 'another host is asked about at once');
});

test('Caddy\'s own certificates, which last hours, are never alerted', async (t) => {
  const server = makeServer(t);
  server.config({ CERTS: 'internal' });
  server.snapshot({ SITE: 'shop.example.org' });
  server.certificates.set('shop.example.org', 12 * 3600);
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), []);
});

test('garbled and missing files never stop a pass', async (t) => {
  const server = makeServer(t);
  const junk = ['', '\0\0\xff\n=\n', '{"checked":', '[]', 'null', '\t\t\t\n\t', 'COMMIT=x\nPORT=99999\nHEALTH_PATH=no\nSITE=../x\n',
    '{"checked":1,"since":2,"recent":[1,[2]],"days":[null,{"day":"x"}],"outages":{"a":1},"certificate":[]}',
    '{"projects":{"shop":7,"constructor":{}},"pending":[{"at":"x"}],"conditions":5,"started":"soon","updates":[]}'];
  for (const text of junk) {
    for (const name of ['shop', 'cbvps']) {
      for (const file of ['snapshot', 'history', 'backup']) server.status(file, text, name);
    }
    for (const file of ['shop.json', 'server.json', '.state.json']) server.write(`${OWN}/${file}`, text);
    await server.passes(1);
  }
  assert.equal(server.record().up, null);
  server.status('running', 'junk');
  server.snapshot();
  server.ownSnapshot();
  await server.passes(1);
  server.remove('/var/lib/cbvps/status');
  server.write('/etc/cbvps/sites', '../etc\nShop\nserver\ncbvps\n-x\n\n#\nconstructor\nshop\nshop\n');
  await server.passes(1);
  assert.deepEqual(readdirSync(join(server.root, OWN)).sort(), ['.state.json', 'constructor.json', 'server.json', 'shop.json']);
  assert.deepEqual(server.newAlerts(), []);
});

test('one project\'s trouble doesn\'t reach another, and there is no heartbeat for that pass', async (t) => {
  const server = makeServer(t);
  server.write('/etc/cbvps/sites', 'blog\nshop\n');
  server.snapshot({ PORT: 3002 }, 'blog');
  server.answers.set(3002, 'throw');
  assert.equal(await server.pass(), false);
  assert.equal(server.record().up, true);
  assert.equal(server.heartbeats, 0);
  assert.deepEqual(server.log, ['Checking blog failed (Error).']);
});

test('without its state saved, a pass sends nothing, so nothing is sent every minute', async (t) => {
  const server = makeServer(t);
  await server.passes(1);
  server.host = { ...server.host, disk: { total: 100, free: 1 } };
  // A folder in its place: it can't be replaced.
  server.remove(`${OWN}/.state.json`);
  mkdirSync(join(server.root, OWN, '.state.json', 'full'), { recursive: true });
  assert.equal(await server.pass(), false);
  assert.equal(await server.pass(), false);
  assert.deepEqual(server.alerts, []);
  assert.equal(server.heartbeats, 1);
  server.remove(`${OWN}/.state.json`);
  await server.passes(2);
  assert.deepEqual(server.newAlerts(), ['[example.org] the disk is 99% full.']);
});

test('the files of a project that is gone are deleted, but not when the list can\'t be read', async (t) => {
  const server = makeServer(t);
  await server.passes(1);
  server.remove('/etc/cbvps/sites');
  mkdirSync(join(server.root, '/etc/cbvps/sites'));
  assert.equal(await server.pass(), false);
  assert.ok(existsSync(join(server.root, OWN, 'shop.json')));
  server.remove('/etc/cbvps/sites');
  await server.passes(1);
  assert.ok(!existsSync(join(server.root, OWN, 'shop.json')));
  assert.ok(existsSync(join(server.root, OWN, 'server.json')));
});

test('without ALERT_URL nothing is kept to send later', async (t) => {
  const server = makeServer(t);
  server.config({ ALERT_URL: '', HEARTBEAT_URL: '' });
  server.answers.set(3001, 'HTTP 502');
  await server.passes(2);
  server.config();
  await server.passes(1);
  assert.deepEqual(server.alerts, []);
  assert.equal(server.heartbeats, 1);
  assert.deepEqual(server.log, []);
});

test('only https addresses are used, or http on the server itself', () => {
  for (const url of ['https://a.example/x', 'http://localhost:1/x', 'http://127.0.0.1/x', 'http://[::1]/x']) {
    assert.deepEqual([parseConfig(`ALERT_URL=${url}`).alertUrl, parseConfig(`ALERT_URL=${url}`).problems], [url, []]);
  }
  for (const url of ['http://a.example/SECRET', 'http://localhost.a.example/SECRET', 'ftp://localhost/SECRET', 'SECRET', 'https://me:SECRET@a.example/']) {
    const { alertUrl, heartbeatUrl, problems } = parseConfig(`ALERT_URL=${url}\nHEARTBEAT_URL=${url}`);
    assert.deepEqual([alertUrl, heartbeatUrl], ['', '']);
    assert.equal(problems.length, 2);
    assert.doesNotMatch(problems.join(), /SECRET/);
  }
  assert.equal(parseConfig(null).problems.length, 1);
});

test('no alert, printed line or file holds an address', async (t) => {
  const server = makeServer(t);
  server.ownSnapshot({ BACKUPS: 1 });
  server.status('backup', `${iso(START)}\tfailed\t${ALERT_URL} <!channel> @everyone\n`, 'cbvps');
  const { fetch: _, ...options } = server.options();
  /** @type {string[]} */
  const sent = [];
  /** @type {Array<typeof fetch>} */
  const fetchers = [
    async (url) => { throw new TypeError(`Failed to parse URL from ${url}`); },
    async (url) => { throw Object.assign(new Error(String(url)), { code: String(url) }); },
    async (url) => new Response(String(url), { status: 302, headers: { Location: String(url) } }),
    async (_url, { body } = {}) => { sent.push(String(body)); return new Response(); },
  ];
  for (const fetcher of fetchers) {
    await runPass({ ...options, fetch: fetcher });
    await testAlert({ ...options, fetch: fetcher });
  }
  assert.ok(sent.some((body) => body.includes('the last backup failed: (address) !channel everyone.')));
  const files = readdirSync(join(server.root, OWN)).map((file) => readFileSync(join(server.root, OWN, file), 'utf8'));
  assert.ok(server.log.length > 0);
  assert.doesNotMatch([...server.log, ...sent, ...files].join('\n'), /SECRET|https:|hooks\.example/);
});

test('--test-alert sends one message, and says whether it arrived', async (t) => {
  const server = makeServer(t);
  assert.equal(await testAlert(server.options()), true);
  assert.deepEqual(server.newAlerts(), ['[example.org] a test alert: alerts work.']);
  server.receive = () => new Response('', { status: 404 });
  assert.equal(await testAlert(server.options()), false);
  server.config({ ALERT_URL: '' });
  assert.equal(await testAlert(server.options()), false);
  assert.deepEqual(server.log, [
    'The test alert was sent.', 'The test alert couldn\'t be sent (HTTP 404).', 'ALERT_URL isn\'t set in host.conf.',
  ]);
  assert.deepEqual(readdirSync(join(server.root, OWN)), [], 'it is not a pass');
});

test('the command takes its folder from CBVPS_ROOT and exits non-zero when it can\'t do its work', (t) => {
  const server = makeServer(t);
  server.write('/etc/cbvps/sites', '');
  server.config({ ALERT_URL: 'http://127.0.0.1:1/SECRET', HEARTBEAT_URL: '' });
  /** @param {string[]} args */
  const command = (...args) => spawnSync(process.execPath, [MONITOR, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CBVPS_ROOT: server.root, CREDENTIALS_DIRECTORY: join(server.root, '/etc/cbvps') },
  });
  const pass = command();
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.ok(server.record('server').memory.total > 0);
  const alert = command('--test-alert');
  assert.equal(alert.status, 1);
  assert.match(alert.stdout, /^The test alert couldn't be sent \(\w+\)\.\n$/);
  assert.doesNotMatch(alert.stdout + alert.stderr, /SECRET|127\.0\.0\.1/);
  assert.equal(command('--what').status, 2);
});

test('the real health check: 200 is up, and anything else says why', async (t) => {
  const web = createServer((req, res) => {
    res.writeHead(req.url === '/healthz' ? 200 : 503);
    // Never ended: only the status matters.
    res.write('x');
  });
  await new Promise((done) => { web.listen(0, '127.0.0.1', () => done(undefined)); });
  t.after(() => { web.closeAllConnections(); web.close(); });
  const address = web.address();
  assert.ok(address && typeof address === 'object');
  const good = await realHealthCheck(address.port, '/healthz');
  assert.deepEqual([good.ok, good.detail], [true, '200']);
  assert.ok(good.ms >= 0 && Number.isInteger(good.ms));
  assert.equal((await realHealthCheck(address.port, '/')).detail, 'HTTP 503');
  assert.equal((await realHealthCheck(1, '/')).detail, 'ECONNREFUSED');
  const { expires, error } = await realCertificateCheck('shop.example.org', address.port);
  assert.equal(expires, null, 'no TLS there');
  assert.match(error, /^\w+$/);
});

test('what apt says that isn\'t an answer is not known', async () => {
  assert.equal(await securityUpdates(async () => ({ ok: false, stdout: 'Inst a (1 Ubuntu:26.04/resolute-security [all])' })), null);
  assert.equal(await securityUpdates(async () => ({ ok: true, stdout: '' })), 0);
});

test('durations and text from elsewhere read well in a message', () => {
  assert.deepEqual([5, 60, 119, 3600, 5400, 47 * 3600, 3 * DAY].map(duration),
    ['1 minute', '1 minute', '2 minutes', '1 hour', '1 hour 30 minutes', '47 hours', '3 days']);
  assert.equal(cleanText(' a\tb\nhttps://x/y s3:https://k:v@z c '), 'a b (address) (address) c');
});
