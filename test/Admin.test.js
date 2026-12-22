// @ts-check
// The admin page (docs/admin.md) as it is over SSH, served from a throwaway root folder with stand-ins for systemctl,
// journalctl, the health check and the host's numbers, on a port on 127.0.0.1 (A20). Runs anywhere, Windows included.
// Passkeys.test.js covers the page on the web.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdmin, listenOnPort, listenOnSocket } from '../admin/Server.js';
import { makePaths } from '../admin/Paths.js';
import { deployLog, realHealthCheck, realHostNumbers, serviceState, unitLog } from '../admin/System.js';
import { formatUptime } from '../admin/Format.js';
import { parseMeasured } from '../admin/Monitor.js';
import { parseSnapshot } from '../admin/Status.js';
import { buildDemo, fakeHash, logName, measured, writeMeasured, writeRootFile, writeStatus } from '../scripts/AdminDemo.js';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const SPOOL = '/var/spool/cbvps-admin';
const ALPHA = [0, 1, 2, 3].map((index) => fakeHash(`alpha-${index}`));

/**
 * @typedef {{ command: string, args: string[] }} Call
 * @typedef {{ status: number, headers: import('node:http').IncomingHttpHeaders, body: string }} Reply
 */

/** A fresh root folder, removed after the test. */
function makeRoot(/** @type {import('node:test').TestContext} */ t) {
  const root = mkdtempSync(join(tmpdir(), 'cbvps-admin-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const FAILED_AT = '2026-12-19T10:00:00Z';

/**
 * A small server: `alpha` deployed with a history, `beta` listed with no status yet, and cbvps itself.
 * @param {string} root
 * @param {{ alpha?: Record<string, string | number>, server?: Record<string, string | number> }} [changes] to the snapshots
 */
function writeFixture(root, { alpha = {}, server = {} } = {}) {
  writeRootFile(root, '/etc/cbvps/sites', '# projects\nalpha\n\nbeta\n');
  mkdirSync(join(root, SPOOL), { recursive: true });
  writeStatus(root, 'alpha', {
    snapshot: {
      NAME: 'alpha', TITLE: 'Alpha', COMMIT: ALPHA[1], COMMIT_DATE: '2026-12-18T10:00:00+01:00', SUBJECT: 'Second commit',
      BRANCH: 'main', PORT: 3101, HEALTH_PATH: '/healthz', WAITING: 1, HOLD: '', FAILED: '', SITE: 'alpha.example.org',
      AUTO_UPDATE: 'on', REPO_URL: 'https://github.com/example/alpha', DISK_KB: 2048, UPDATED: '2026-12-19T11:59:00Z', ...alpha,
    },
    commits: [
      [ALPHA[0], '2026-12-19T09:00:00+00:00', 'Third commit'],
      [ALPHA[1], '2026-12-18T10:00:00+01:00', 'Second commit'],
      [ALPHA[2], '2026-12-17T10:00:00+00:00', 'First commit'],
    ],
    units: ['alpha.service', 'alpha-backup.timer'],
    settings: [['SECRET', 'set'], ['SMTP_URL', 'empty']],
    history: [
      ['2026-12-17T10:00:00Z', 'timer', 'deploy', ALPHA[3], ALPHA[2], 'ok', '', 30],
      ['2026-12-18T10:00:00Z', 'hand', 'deploy', ALPHA[2], ALPHA[1], 'ok', '', 40, '', logName('2026-12-18T10:00:00Z')],
      [FAILED_AT, 'admin', 'deploy', ALPHA[1], ALPHA[0], 'failed', 'test', 25, '', logName(FAILED_AT)],
    ],
  });
  writeRootFile(root, `/var/log/cbvps/alpha/${logName('2026-12-18T10:00:00Z')}`, 'installed\nHealthy.\n');
  writeRootFile(root, `/var/log/cbvps/alpha/${logName(FAILED_AT)}`, `${Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n')}\n`);
  writeStatus(root, 'cbvps', {
    snapshot: {
      NAME: 'cbvps', COMMIT: fakeHash('cbvps'), COMMIT_DATE: '2026-12-19T08:00:00+00:00', SUBJECT: 'Server change',
      BRANCH: 'master', WAITING: 0, FAILED: '', AUTO_UPDATE: 'on', UPDATED: '2026-12-19T11:59:00Z', SITE: 'example.org',
      VERSION: 'v2.0.0', LATEST: '', CHANNEL: 'stable', ENVIRONMENT: 'staging', DOMAIN: 'example.org', ADMIN_ACCESS: 'web',
      BACKUPS: 1, ALERTS: 1, SETUP_NEEDED: '', ...server,
    },
    commits: [[fakeHash('cbvps'), '2026-12-19T08:00:00+00:00', 'Server change']],
    units: ['cbvps-deploy.service', 'cbvps-deploy.timer'],
    backup: ['2026-12-19T03:00:00Z', 'ok', '2 projects'],
    history: [['2026-12-19T08:01:00Z', 'timer', 'deploy', fakeHash('cbvps-old'), fakeHash('cbvps'), 'ok', '', 60]],
  });
  writeMeasured(root, 'alpha', measured({ name: 'alpha', now: NOW }));
}

/** What the last run in alpha's history was, replaced. @param {string} root @param {Array<Array<string | number>>} history */
const writeHistory = (root, history) => writeStatus(root, 'alpha', { history });

/**
 * Serves the admin from a root, recording every command it runs.
 * @param {import('node:test').TestContext} t
 * @param {string} root
 * @param {{ log?: string, demo?: import('../scripts/AdminDemo.js').Demo, health?: import('../admin/System.js').Health }} [options]
 */
async function serve(t, root, options = {}) {
  /** @type {Call[]} */
  const calls = [];
  /** @type {import('../admin/System.js').Runner} */
  const run = async (command, args) => {
    calls.push({ command, args });
    if (options.demo) return options.demo.run(command, args, 1000);
    if (command === 'journalctl') return { ok: true, stdout: options.log ?? 'a log line\n', error: '' };
    return {
      ok: true,
      stdout: 'ActiveState=active\nSubState=running\nStateChangeTimestamp=@1766140000\nNRestarts=0\nMemoryCurrent=1048576\n',
      error: '',
    };
  };
  const server = createAdmin({
    root,
    run,
    health: options.demo?.health ?? (async () => options.health ?? { ok: true, detail: '200' }),
    host: options.demo?.host ?? (async () => ({
      disk: { total: 100, free: 50 }, memory: { total: 100, free: 50 }, load: [0, 0, 0], uptime: 60, rebootPending: false,
    })),
    now: () => NOW,
  });
  const port = await listenOnPort(server, 0);
  t.after(() => new Promise((done) => server.close(() => done(undefined))));
  return { port, calls };
}

/**
 * One request, with Host set as the tunnel sets it unless the headers say otherwise.
 * @param {number} port
 * @param {string} path
 * @param {{ method?: string, headers?: Record<string, string>, body?: string }} [options]
 * @returns {Promise<Reply>}
 */
function send(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1', port, path, method: options.method ?? 'GET',
        headers: { Host: `localhost:${port}`, ...options.headers }, agent: false,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

/**
 * Posts an action as the confirm page's form does, from the same origin unless the headers say otherwise.
 * @param {number} port
 * @param {string} name
 * @param {Record<string, string>} form
 * @param {Record<string, string>} [headers]
 */
function post(port, name, form, headers) {
  return send(port, `/project/${name}/action`, {
    method: 'POST',
    headers: {
      Origin: `http://localhost:${port}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });
}

/** @param {string} root */
const spool = (root) => readdirSync(join(root, SPOOL)).sort();

/** @param {Reply} reply */
function assertHeaders(reply) {
  assert.equal(reply.headers['content-security-policy'], "default-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  assert.equal(reply.headers['x-content-type-options'], 'nosniff');
  assert.equal(reply.headers['referrer-policy'], 'same-origin');
  assert.equal(reply.headers['cache-control'], 'no-store');
}

/** A14: nothing the security policy blocks. @param {string} body */
function assertNoScript(body) {
  assert.doesNotMatch(body, /<script/i);
  assert.doesNotMatch(body, /<style/i);
  assert.doesNotMatch(body, /<[^>]*\sstyle=/i);
  assert.doesNotMatch(body, /<[^>]*\son[a-z]+=/i);
}

test('every response has the security headers and no-store (A14)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const replies = [
    await send(port, '/'),
    await send(port, '/css/Admin.css'),
    await send(port, '/project/alpha'),
    await send(port, '/nothing-here'),
    await send(port, '/', { headers: { Host: 'evil.example' } }),
    await post(port, 'alpha', { action: 'restart' }, { Origin: 'http://evil.example' }),
    await post(port, 'alpha', { action: 'restart' }),
  ];
  assert.deepEqual(replies.map((reply) => reply.status), [200, 200, 200, 404, 403, 403, 303]);
  replies.forEach(assertHeaders);
  assert.match(replies[1].headers['content-type'] ?? '', /^text\/css/);
});

test('a request with a foreign Host gets a 403 and nothing else (A15)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port, calls } = await serve(t, root);
  for (const host of ['evil.example', 'localhost.evil.example', 'evil.example:80', '127.0.0.2', 'LOCALHOST.evil']) {
    const reply = await send(port, '/project/alpha', { headers: { Host: host } });
    assert.equal(reply.status, 403, `Host: ${host}`);
    assert.doesNotMatch(reply.body, /Second commit/);
  }
  // No Host at all (HTTP/1.0), which the client above can't send
  const noHost = await new Promise((resolve, reject) => {
    let text = '';
    const socket = connect(port, '127.0.0.1', () => socket.end('GET / HTTP/1.0\r\n\r\n'));
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
  });
  assert.match(String(noHost), /^HTTP\/1\.1 403/);
  const posted = await post(port, 'alpha', { action: 'restart' }, { Host: 'evil.example', Origin: 'http://evil.example' });
  assert.equal(posted.status, 403);
  assert.deepEqual(spool(root), []);
  assert.deepEqual(calls, [], 'nothing ran');
  for (const host of ['localhost', `localhost:${port}`, '127.0.0.1', '127.0.0.1:8081']) {
    assert.equal((await send(port, '/', { headers: { Host: host } })).status, 200, `Host: ${host}`);
  }
});

/** The overview's rows, in order: each project's name and its text. @param {string} body */
const rows = (body) => [...body.matchAll(/<tr class="row row-(\w+)">([\s\S]*?)<\/tr>/g)].map(([, standing, text]) => ({
  standing, name: /class="name"[^>]*>([^<]*)</.exec(text)?.[1] ?? '', text,
}));
/** The part between a heading and the end of its section. @param {string} body @param {string} heading */
const section = (body, heading) => body.split('<section').find((part) => part.includes(`<h2>${heading}`)) ?? '';

test('the overview: how many are down, failed and healthy, what needs attention, then a row each, problems first', async (t) => {
  const root = makeRoot(t);
  const demo = buildDemo(root, NOW);
  const { port, calls } = await serve(t, root, { demo });
  const { status, body } = await send(port, '/');
  assert.equal(status, 200);
  assertNoScript(body);
  assert.equal(/<h1 class="summary">(.*?)<\/h1>/.exec(body)?.[1].replaceAll(/<[^>]*>/g, ''),
    '1 down, 2 failed, 2 need setup, 5 healthy, 1 not deployed, 1 parked');
  const shown = rows(body);
  assert.deepEqual(shown.map(({ name }) => name).sort(), [...demo.projects].sort(), 'every project has a row');
  assert.deepEqual(shown.map(({ standing }) => standing),
    ['down', 'failed', 'failed', 'attention', 'attention', 'healthy', 'healthy', 'healthy', 'healthy', 'healthy', 'new', 'parked']);

  const attention = section(body, 'Needs attention');
  assert.deepEqual([...attention.matchAll(/class="word">([^<]*)</g)].map(([, word]) => word),
    ['Down', 'Backup', 'Failed', 'Disk', 'Reboot', 'Updates', 'Certificate', 'Rolled back', 'Settings', 'Setup', 'Version']);
  assert.match(attention, /ledger is down<\/a> <span class="why">For 23 min: its service has failed/);
  assert.match(attention, /notes: deploy failed at test/);
  assert.match(attention, /deploy\/app\.conf is missing/);
  assert.match(attention, /photos is missing 1 setting<\/a> <span class="why">SMTP_URL/);
  assert.match(attention, /recipes&#39;s certificate ends in 9 days/);

  const dndsheets = shown.find(({ name }) => name === 'dndsheets')?.text ?? '';
  assert.match(dndsheets, /99\.\d\d%/);
  for (const text of ['12 ms', ' MB', '2 waiting', 'auto update off', 'https://dndsheets.staging.example.org/', '>Deploy</a>']) {
    assert.ok(dndsheets.includes(text), `${text} in the row`);
  }
  assert.doesNotMatch(shown.find(({ name }) => name === 'shop')?.text ?? '', /class="button/, 'nothing waits, so no button');
  assert.match(shown.find(({ name }) => name === 'notes')?.text ?? '', />Try again</, 'what waits has failed already');
  assert.doesNotMatch(body, />none</i, 'a fact that says nothing is left out');
  assert.deepEqual(calls, [], 'the monitor had it all, so nothing was asked');
});

test('nothing wrong: no attention area, and no reload', async (t) => {
  const root = makeRoot(t);
  const demo = buildDemo(root, NOW, { calm: true });
  const { port } = await serve(t, root, { demo });
  const { body } = await send(port, '/');
  assert.doesNotMatch(body, /Needs attention/);
  assert.match(body, /4 healthy/);
  assert.doesNotMatch(body, /http-equiv="refresh"/);
});

test('what the server itself needs is said: failed and missed backups, a stopped timer or monitor, setup, a full disk', async (t) => {
  const root = makeRoot(t);
  writeFixture(root, { server: { UPDATED: '2026-12-19T11:00:00Z', SETUP_NEEDED: 1, FAILED: fakeHash('cbvps-new') } });
  writeStatus(root, 'cbvps', { backup: ['2026-12-17T03:00:00Z', 'ok', ''] });
  writeMeasured(root, 'server', { checked: NOW / 1000 - 3600, disk: { total: 100, free: 1 }, memory: null, securityUpdates: 0, rebootNeeded: false });
  const { port } = await serve(t, root);
  const { body } = await send(port, '/');
  for (const text of ['No backup for 2 days', 'The deploy timer has stopped', 'The monitor has stopped', 'Setup needs to run again', 'Upgrading cbvps failed']) {
    assert.ok(body.includes(text), text);
  }
  assert.doesNotMatch(body, /The disk is/, 'an hour-old number isn\'t used');

  writeMeasured(root, 'server', { checked: NOW / 1000 - 30, disk: { total: 100, free: 5 }, memory: null, securityUpdates: 0, rebootNeeded: false });
  assert.match((await send(port, '/')).body, /The disk is nearly full/);
});

test('security updates: how many wait, the button, one install at a time, and how it went (H5)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const count = (/** @type {number} */ securityUpdates, ago = 30) => writeMeasured(root, 'server', {
    checked: NOW / 1000 - ago, disk: { total: 100, free: 50 }, memory: null, securityUpdates, rebootNeeded: false,
  });
  const { port } = await serve(t, root);
  const page = async (path = '/project/cbvps') => (await send(port, path)).body;
  const BUTTON = /confirm\?action=updates/;
  assert.match(section(await page(), 'Security updates'), /isn't known|isn&#39;t known/);
  count(5);
  assert.match(await page('/'), /href="\/project\/cbvps#updates">5 security updates waiting/);
  let card = section(await page(), 'Security updates');
  assert.match(card, /5 updates waiting/);
  assert.match(card, BUTTON);

  // Under way: it is said, it reloads, and nothing else can be asked of the server.
  writeStatus(root, 'cbvps', { updates: ['2026-12-19T11:58:00Z', 'running', ''] });
  let body = await page();
  assert.match(body, /Installing security updates/);
  assert.match(body, /http-equiv="refresh"/);
  assert.doesNotMatch(body, /confirm\?action=/);
  assert.match(section(body, 'Security updates'), /logs\?unit=cbvps-updates\.service/);
  const overview = await page('/');
  assert.match(overview, /Installing security updates/);
  assert.doesNotMatch(overview, /security updates waiting/);
  const second = await post(port, 'cbvps', { action: 'updates' });
  assert.equal(second.status, 409);
  assert.match(second.body, /An install of the security updates is running/);

  // Done, and the monitor hasn't counted again yet: the old count isn't repeated.
  writeStatus(root, 'cbvps', { updates: ['2026-12-19T11:59:45Z', 'ok', '5 installed'] });
  assert.doesNotMatch(await page('/'), /security updates waiting/);
  card = section(await page(), 'Security updates');
  assert.match(card, /The last install from here went well/);
  assert.match(card, /5 installed/);
  count(0, 5);
  assert.match(section(await page(), 'Security updates'), /None waiting/);

  count(5);
  writeStatus(root, 'cbvps', { updates: ['2026-12-19T11:59:45Z', 'failed', 'unattended-upgrade failed'] });
  body = await page();
  assert.match(section(body, 'Security updates'), /The last install from here failed/);
  assert.match(body, /5 security updates waiting/);
  writeStatus(root, 'cbvps', { updates: ['2026-12-19T09:00:00Z', 'running', ''] });
  card = section(await page(), 'Security updates');
  assert.match(card, /it was cut off/, 'one the unit can\'t still be running doesn\'t block the page for ever');
  assert.match(card, BUTTON);
});

test('the page works with no sites file and no status folders at all', async (t) => {
  const root = makeRoot(t);
  const { port } = await serve(t, root);
  const overview = await send(port, '/');
  assert.equal(overview.status, 200);
  assert.match(overview.body, /No projects yet/);
  assert.equal((await send(port, '/project/cbvps')).status, 200);
});

test('a project with its status folder missing shows as having no status yet', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  for (const path of ['/', '/project/beta', '/project/beta/confirm?action=redeploy', '/project/beta/logs']) {
    const reply = await send(port, path);
    assert.equal(reply.status, 200, path);
    assertNoScript(reply.body);
  }
  assert.match((await send(port, '/project/beta')).body, /Nothing is known about beta yet/);
});

test('half-written and garbled status files still give a page', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const folder = '/var/lib/cbvps/status/alpha';
  writeRootFile(root, `${folder}/snapshot`, `NAME=alpha\nCOMMIT=${ALPHA[1].slice(0, 20)}\nPORT=99999\nHEALTH_PATH=no slash\nWAITING=x\nSUBJ`);
  writeRootFile(root, `${folder}/history`, `2026-12-17T10:00:00Z\ttimer\tdeploy\t${ALPHA[3]}\t${ALPHA[2]}\tok\t\t30\n2026-12-18T10:00:00Z\tadmin\tdep`);
  writeRootFile(root, `${folder}/commits`, `not a hash\tdate\tsubject\n${ALPHA[2]}\t2026-12-17T10:00:00+00:00\tFirst <commit>\n\u0000\u0001`);
  writeRootFile(root, `${folder}/units`, '-u\n../../etc/passwd\nalpha.service\n');
  writeRootFile(root, `${folder}/running`, '');
  // A folder where a file should be
  rmSync(join(root, '/var/lib/cbvps/status/cbvps/snapshot'));
  mkdirSync(join(root, '/var/lib/cbvps/status/cbvps/snapshot'));
  writeRootFile(root, `${folder}/settings`, 'SECRET\tset\nSMTP=hunter2\tset\nOTHER\thunter2\nTHIRD\tset\thunter2\n');
  writeRootFile(root, '/var/lib/cbvps-monitor/server.json', '[1, 2');
  const { port, calls } = await serve(t, root);
  for (const monitor of ['{"checked":', '[]', 'null', '{"checked":"x"}', JSON.stringify({
    checked: NOW / 1000, up: 'yes', since: -5, detail: ['<b>'], ms: 'fast', service: 7, certificate: { expires: 1e300, error: {} },
    recent: [1, [2], [NOW / 1000, 'x'], null], days: [{ day: '2026-99-99', checks: 1, ok: 1 }, { day: '<b>', checks: 1, ok: 0 }, { day: '2026-12-19', checks: 1, ok: 9 }],
    outages: [{ start: 'x' }, 5, { start: NOW / 1000, end: {}, detail: { toString: 1 } }],
  })]) {
    writeRootFile(root, '/var/lib/cbvps-monitor/alpha.json', monitor);
    for (const path of ['/', '/project/alpha']) assert.equal((await send(port, path)).status, 200, monitor);
  }
  for (const path of ['/', '/project/alpha', '/project/cbvps', '/project/alpha/confirm?action=redeploy']) {
    const reply = await send(port, path);
    assert.equal(reply.status, 200, path);
    assertNoScript(reply.body);
  }
  const page = (await send(port, '/project/alpha')).body;
  assert.match((await send(port, '/project/alpha/confirm?action=deploy')).body, /First &lt;commit&gt;/, 'the good commit line shows, escaped');
  assert.match(page, /Deploying/, 'an empty running marker still means running');
  assert.doesNotMatch(page, /hunter2/, 'a settings line with more than a name and a state is left out');
  assert.match(page, /<code>SECRET<\/code>/);
  assert.equal((await send(port, '/project/alpha/logs?unit=-u')).status, 400, 'a garbled unit line is never a unit');
  assert.ok(calls.every((call) => !call.args.includes('-u') || call.args[call.args.indexOf('-u') + 1] !== '-u'));
});

test('every project state renders on its page, with its buttons only while nothing runs', async (t) => {
  const root = makeRoot(t);
  const demo = buildDemo(root, NOW);
  const { port } = await serve(t, root, { demo });
  assert.match((await send(port, '/')).body, /<meta http-equiv="refresh" content="5">/, 'something is queued or running');
  /** @type {Record<string, string[]>} */
  const expected = {
    dndsheets: ['ok:Up'], shop: ['ok:Up'], recipes: ['ok:Up', 'warn:On hold'], ledger: ['bad:Down'], notes: ['ok:Up', 'bad:Deploy failed'],
    tracker: ['ok:Up', 'warn:Rolled back'], photos: ['ok:Up', 'busy:Queued'], blog: ['ok:Up', 'busy:Deploying'], docs: ['ok:Static'],
    oldsite: ['muted:Parked'], wiki: ['warn:Needs setup'], newsite: ['muted:No status yet'],
  };
  for (const [name, badges] of Object.entries(expected)) {
    const page = await send(port, `/project/${name}`);
    assert.equal(page.status, 200, name);
    assertNoScript(page.body);
    const title = /<header class="title">[\s\S]*?<\/header>/.exec(page.body)?.[0] ?? '';
    assert.deepEqual([...title.matchAll(/badge badge-(\w+)">([^<]*)</g)].map(([, kind, text]) => `${kind}:${text}`), badges, name);
    const busy = name === 'photos' || name === 'blog';
    assert.equal(/http-equiv="refresh"/.test(page.body), busy, `${name} reloads only while busy`);
    assert.equal(/class="button/.test(page.body), !busy && name !== 'newsite', `${name} has buttons only when idle`);
  }
  const blog = (await send(port, '/project/blog')).body;
  assert.match(blog, /Started by the timer/);
  assert.match(blog, /renders a post/, 'the log of what is running, so far');
  assert.match((await send(port, '/project/ledger')).body, /SQLITE_CORRUPT/, 'a project that is down shows what its service said last');
  const server = (await send(port, '/project/cbvps')).body;
  assertNoScript(server);
  assert.match(server, /Upgrade to v2\.1\.0/);
  assert.match(server, /confirm\?action=backup/);
  assert.doesNotMatch(server, /action=(redeploy|restart|rollback|park)/, 'cbvps itself has no other actions (A9, A13)');
});

test('a production server says so on every page, and staging doesn\'t (A22)', async (t) => {
  const root = makeRoot(t);
  const demo = buildDemo(root, NOW, { production: true });
  const { port } = await serve(t, root, { demo });
  const pages = ['/', '/project/shop', '/project/cbvps', '/project/shop/logs', '/project/shop/confirm?action=deploy', '/devices',
    '/devices/confirm?action=link', '/project/nothing', '/project/shop/confirm?action=no'];
  for (const path of pages) {
    const { body } = await send(port, path);
    assert.match(body, /<p class="production"><strong>PRODUCTION<\/strong>/, path);
    assert.match(body, /<title>PRODUCTION · /, path);
  }
  for (const path of ['/project/shop/confirm?action=deploy', '/devices/confirm?action=link']) {
    assert.match((await send(port, path)).body, /<strong>This is production: example\.org\.<\/strong>/, path);
  }
  const staging = makeRoot(t);
  writeFixture(staging);
  const other = await serve(t, staging);
  for (const path of ['/', '/project/alpha/confirm?action=deploy']) assert.doesNotMatch((await send(other.port, path)).body, /production/i, path);
});

test('the page calls cbvps itself Server (A13)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const page = (await send(port, '/project/cbvps')).body;
  assert.match(page, /<title>Server · example\.org<\/title>/);
  assert.match(page, /<h1>Server<\/h1>/);
  assert.match((await send(port, '/project/cbvps/confirm?action=stop')).body, /an action the server has/);
  assert.equal((await post(port, 'cbvps', { action: 'deploy' })).status, 303);
  assert.match((await post(port, 'cbvps', { action: 'deploy' })).body, /A request for the server is already queued/);
});

test('each deploy\'s log is its file; a line from v1 has none (A18, formats.md §2)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port, calls } = await serve(t, root);
  const page = (await send(port, '/project/alpha')).body;
  const links = [...section(page, 'History').matchAll(/href="(\/project\/alpha\/deploy-log[^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(links, ['/project/alpha/deploy-log?log=20261219T100000Z-1.log', '/project/alpha/deploy-log?log=20261218T100000Z-1.log'], 'newest first');
  assert.match(section(page, 'History'), /not kept/);
  const good = await send(port, links[1]);
  assert.equal(good.status, 200);
  assert.match(good.body, /<pre class="log" tabindex="0">installed\nHealthy\.<\/pre>/);
  assert.match((await send(port, links[0])).body, /failed at test/);

  // Only a file its own history names, whatever else is there.
  writeRootFile(root, '/var/log/cbvps/alpha/20261201T000000Z-1.log', 'not in the history');
  writeRootFile(root, '/var/log/cbvps/secret', 'outside');
  for (const log of ['', '20261201T000000Z-1.log', '../secret', '..%2Fsecret', '20261219T100000Z-1.log/../../secret', '/etc/passwd']) {
    assert.equal((await send(port, `/project/alpha/deploy-log?log=${log}`)).status, 404, log);
  }
  assert.equal((await send(port, '/project/cbvps/deploy-log?log=20261219T100000Z-1.log')).status, 404, 'another project\'s');
  writeHistory(root, [['2026-12-19T10:00:00Z', 'timer', 'deploy', ALPHA[1], ALPHA[0], 'ok', '', 5, '', '../../../../etc/passwd']]);
  assert.doesNotMatch((await send(port, '/project/alpha')).body, /deploy-log/, 'a log name that isn\'t one is no link');

  rmSync(join(root, '/var/log/cbvps/alpha'), { recursive: true });
  writeFixture(root);
  rmSync(join(root, '/var/log/cbvps/alpha'), { recursive: true });
  assert.match((await send(port, links[0])).body, /The log can&#39;t be read|The log can't be read/);
  assert.ok(calls.every((call) => call.command !== 'journalctl'), 'none of it from the journal');
});

test('a long log shows its end, without a terminal\'s colours', async (t) => {
  const root = makeRoot(t);
  const file = logName(FAILED_AT);
  writeRootFile(root, `/var/log/cbvps/alpha/${file}`, `${'x'.repeat(99)}\n`.repeat(6000) + '\u001b[31mred\u001b[0m end\n');
  const log = await deployLog(makePaths(root), 'alpha', file);
  assert.ok(log?.cut && log.text.length <= 512 * 1024);
  assert.match(log.text, /^x{99}\n/, 'from the start of a line');
  assert.match(log.text, /\nred end$/);
  assert.equal(await deployLog(makePaths(root), 'alpha', '../alpha/x.log'), null);
});

test('after a failed deploy the project\'s page has the step and the last 20 lines, until something goes well', async (t) => {
  const root = makeRoot(t);
  writeFixture(root, { alpha: { FAILED: ALPHA[0] } });
  const { port } = await serve(t, root);
  const failed = (await send(port, '/project/alpha')).body;
  const panel = section(failed, 'Deploy failed at <code>test</code>');
  assert.match(panel, /line 21\n/);
  assert.match(panel, /line 40</);
  assert.doesNotMatch(panel, /line 20\n/);
  assert.match(panel, /Third commit/);
  assert.match(panel, /The timer won&#39;t try this commit again|won't try this commit again/);
  assert.match(panel, /deploy-log\?log=20261219T100000Z-1\.log/);

  // A restart since then changes nothing about the commit that failed.
  const failure = [FAILED_AT, 'timer', 'deploy', ALPHA[1], ALPHA[0], 'failed', 'health', 25, 'rolled-back', logName(FAILED_AT)];
  const restart = ['2026-12-19T11:00:00Z', 'admin', 'restart', ALPHA[1], ALPHA[1], 'ok', '', 2, '', logName('2026-12-19T11:00:00Z')];
  writeHistory(root, [failure, restart]);
  const rolledBack = (await send(port, '/project/alpha')).body;
  assert.match(rolledBack, /and was rolled back/);
  assert.match(rolledBack, /went back to the one before by itself/);

  writeFixture(root, { alpha: { FAILED: '' } });
  writeHistory(root, [failure, ['2026-12-19T11:00:00Z', 'timer', 'deploy', ALPHA[1], ALPHA[0], 'ok', '', 2, '', '']]);
  assert.doesNotMatch((await send(port, '/project/alpha')).body, /class="card panel/);
});

test('logs: a unit that isn\'t the project\'s is refused before journalctl runs, and the sizes are fixed', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port, calls } = await serve(t, root);
  for (const unit of ['beta.service', 'cbvps-deploy.service', 'ssh.service', '--all', 'alpha.service --all', '']) {
    const reply = await send(port, `/project/alpha/logs?unit=${encodeURIComponent(unit)}`);
    assert.equal(reply.status, 400, unit);
  }
  for (const lines of ['50', '1e3', '-1', '2000; ls']) {
    assert.equal((await send(port, `/project/alpha/logs?lines=${encodeURIComponent(lines)}`)).status, 400, lines);
  }
  assert.equal(calls.filter((call) => call.command === 'journalctl').length, 0);

  assert.equal((await send(port, '/project/alpha/logs')).status, 200, 'the main service by default');
  assert.equal((await send(port, '/project/alpha/logs?unit=alpha-backup.timer&lines=2000')).status, 200);
  assert.equal((await send(port, '/project/cbvps/logs')).status, 200, 'the engine\'s log for the server');
  assert.deepEqual(calls.filter((call) => call.command === 'journalctl').map((call) => call.args), [
    ['-u', 'alpha.service', '-n', '100', '--no-pager', '-o', 'short-iso'],
    ['-u', 'alpha-backup.timer', '-n', '2000', '--no-pager', '-o', 'short-iso'],
    ['-u', 'cbvps-deploy.service', '-n', '100', '--no-pager', '-o', 'short-iso'],
  ]);
});

test('a log line containing HTML is escaped (A15)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root, { log: 'ok <script>alert("x")</script> & <img src=x onerror=y>\n' });
  const { status, body } = await send(port, '/project/alpha/logs');
  assert.equal(status, 200);
  assertNoScript(body);
  assert.match(body, /ok &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &lt;img src=x onerror=y&gt;/);
});

test('whatever comes from a repo, a hook or a monitor is escaped wherever it shows (A14)', async (t) => {
  const root = makeRoot(t);
  const bad = '<script>bad()</script>"\'><b onclick=x>';
  const failed = [FAILED_AT, 'timer', 'deploy', ALPHA[1], ALPHA[0], 'failed', 'test', 5, '', logName(FAILED_AT)];
  writeFixture(root, { alpha: { SUBJECT: bad, BRANCH: bad, TITLE: bad, SITE: bad, REPO_URL: `https://github.com/a/${bad}` }, server: { VERSION: bad, LATEST: bad, CHANNEL: bad, SUBJECT: bad, SITE: bad } });
  writeStatus(root, 'alpha', { commits: ALPHA.map((hash) => [hash, bad, bad]), history: [failed] });
  writeStatus(root, 'cbvps', { backup: ['2026-12-19T03:00:00Z', 'failed', bad] });
  writeStatus(root, 'beta', { snapshot: { NAME: 'beta', NEEDS: bad } });
  writeRootFile(root, `/var/log/cbvps/alpha/${logName(FAILED_AT)}`, `${bad}\n`);
  writeMeasured(root, 'alpha', { ...measured({ name: 'alpha', now: NOW, down: true }), detail: bad, certificate: { host: bad, expires: 1, error: bad }, service: { active: bad, sub: bad }, outages: [{ start: 1766100000, end: null, detail: bad }] });
  const { port } = await serve(t, root, { log: bad });
  for (const path of ['/', '/project/alpha', '/project/beta', '/project/cbvps', '/project/alpha/logs', `/project/alpha/deploy-log?log=${logName(FAILED_AT)}`,
    '/project/alpha/confirm?action=deploy', '/project/alpha/confirm?action=redeploy', `/project/alpha/confirm?action=rollback&value=${ALPHA[2]}`,
    '/project/alpha/confirm?action=auto-update&value=on', '/project/cbvps/confirm?action=deploy']) {
    const { status, body } = await send(port, path);
    assert.equal(status, 200, path);
    assertNoScript(body);
    assert.match(body, /&lt;script&gt;bad\(\)&lt;\/script&gt;/, path);
    assert.doesNotMatch(body, /<b onclick/, path);
  }
});

test('characters that hide or reorder text don\'t reach the page', async (t) => {
  const root = makeRoot(t);
  writeFixture(root, { alpha: { SUBJECT: 'Fix \u202egnihton\u202c \u0007\u001b[2Jx\u2066y' } });
  const { port } = await serve(t, root);
  const { body } = await send(port, '/project/alpha/confirm?action=redeploy');
  assert.match(body, /Fix gnihton \[2Jxy/);
  assert.doesNotMatch(body, /[\u0007\u001b\u202a-\u202e\u2066-\u2069]/);
});

test('links go only to the sites and to GitHub', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const page = (await send(port, '/project/alpha')).body;
  assert.ok(page.includes(`href="https://github.com/example/alpha/compare/${ALPHA[1]}...${ALPHA[0]}"`), 'what waits, to compare');
  assert.ok(page.includes(`href="https://github.com/example/alpha/commit/${ALPHA[1]}"`));
  assert.ok(page.includes('href="https://alpha.example.org/"'));
  assert.equal(parseSnapshot('REPO_URL=https://github.com/example/alpha.git\n').repoUrl, 'https://github.com/example/alpha');
  for (const url of ['http://github.com/a/b', 'https://github.com.evil.example/a/b', 'https://github.com/a/b/../../c', 'https://github.com/a/..', 'javascript:alert(1)', 'https://github.com/a/b?x', 'https://github.com/a/b#x', 'https://gitlab.com/a/b', 'https://github.com/a']) {
    assert.equal(parseSnapshot(`REPO_URL=${url}\n`).repoUrl, null, url);
  }
  for (const site of ['evil.example/x', 'evil.example:80', '-x.example', 'a b', 'javascript:x', '.', 'x.']) {
    assert.equal(parseSnapshot(`SITE=${site}\n`).site, null, site);
  }
});

test('the confirm pages say what will run, and post exactly that (A16)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  /** @param {string} query @param {string} [name] */
  const confirm = async (query, name = 'alpha') => (await send(port, `/project/${name}/confirm?${query}`)).body;
  /** @param {string} body */
  const inputs = (body) => [...body.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].map(([, name, value]) => `${name}=${value}`).join('&');

  const deploy = await confirm('action=deploy');
  assert.match(deploy, /<dt>From<\/dt><dd><code class="hash">[0-9a-f]{7}<\/code> Second commit/);
  assert.match(deploy, /<dt>To<\/dt><dd><code class="hash">[0-9a-f]{7}<\/code> Third commit/);
  assert.match(deploy, /sudo deploy alpha</);
  assert.match(deploy, /restarts <code>alpha\.service<\/code>/);
  assert.equal(inputs(deploy), 'action=deploy');

  const redeploy = await confirm('action=redeploy');
  assert.match(redeploy, /deploy alpha --current/);
  assert.match(redeploy, /fetches nothing/);
  assert.doesNotMatch(redeploy, /Third commit/, 'the newest commit has no part in it');
  assert.equal(inputs(redeploy), 'action=redeploy');

  assert.equal(inputs(await confirm('action=restart')), 'action=restart');
  const rollback = await confirm(`action=rollback&value=${ALPHA[2]}`);
  assert.match(rollback, /on hold there/);
  assert.match(rollback, /data isn&#39;t rolled back|data isn't rolled back/);
  assert.equal(inputs(rollback), `action=rollback&value=${ALPHA[2]}`);
  const park = await confirm('action=park');
  assert.match(park, /takes <strong>alpha\.example\.org<\/strong> down/);
  assert.equal(inputs(park), 'action=park');
  const off = await confirm('action=auto-update&value=off');
  assert.match(off, /unlike a hold/);
  assert.equal(inputs(off), 'action=auto-update&value=off');
  assert.match(await confirm('action=auto-update&value=on'), /1 commit waiting now go out|go out on the next pass/);
  assert.equal(inputs(await confirm('action=backup', 'cbvps')), 'action=backup');
  const updates = await confirm('action=updates', 'cbvps');
  assert.equal(inputs(updates), 'action=updates');
  assert.match(updates, /sudo cbvps updates/);
  assert.match(await confirm('action=deploy', 'cbvps'), /Upgrade cbvps\?/);

  for (const path of [
    '/project/cbvps/confirm?action=redeploy',
    '/project/cbvps/confirm?action=restart',
    '/project/cbvps/confirm?action=park',
    `/project/cbvps/confirm?action=rollback&value=${fakeHash('cbvps')}`,
    '/project/alpha/confirm?action=backup',
    '/project/alpha/confirm?action=updates',
    '/project/alpha/confirm?action=auto-update',
    '/project/alpha/confirm?action=auto-update&value=maybe',
    '/project/alpha/confirm?action=stop',
    '/project/alpha/confirm?action=constructor',
    '/project/alpha/confirm',
    `/project/alpha/confirm?action=rollback&value=${fakeHash('elsewhere')}`,
    `/project/alpha/confirm?action=rollback&value=${ALPHA[2].slice(0, 7)}`,
    `/project/alpha/confirm?action=rollback&value=${ALPHA[2].toUpperCase()}`,
  ]) {
    assert.equal((await send(port, path)).status, 400, path);
  }
});

test('the rollback list is the history\'s commits and the branch\'s, without the one deployed (A17)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const list = section((await send(port, '/project/alpha')).body, 'Roll back');
  assert.deepEqual([...list.matchAll(/action=rollback&amp;value=([0-9a-f]{40})/g)].map((match) => match[1]), [ALPHA[2], ALPHA[3], ALPHA[0]],
    'what ran and worked first, what failed last');
  assert.match(list, /First commit/);
  assert.match(list, /older than the last 20 commits/, 'a history commit older than the commits file');
  assert.match(list, /failed at test/);
});

test('a request file has exactly the contract\'s name and content', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  /** @type {Array<{ name: string, form: Record<string, string>, content: string }>} */
  const cases = [
    { name: 'alpha', form: { action: 'deploy' }, content: 'deploy\n' },
    { name: 'alpha', form: { action: 'redeploy' }, content: 'redeploy\n' },
    { name: 'alpha', form: { action: 'restart' }, content: 'restart\n' },
    { name: 'alpha', form: { action: 'rollback', value: ALPHA[3] }, content: `rollback ${ALPHA[3]}\n` },
    { name: 'alpha', form: { action: 'park' }, content: 'park\n' },
    { name: 'alpha', form: { action: 'auto-update', value: 'on' }, content: 'auto-update on\n' },
    { name: 'alpha', form: { action: 'auto-update', value: 'off' }, content: 'auto-update off\n' },
    { name: 'cbvps', form: { action: 'deploy' }, content: 'deploy\n' },
    { name: 'cbvps', form: { action: 'auto-update', value: 'off' }, content: 'auto-update off\n' },
    { name: 'cbvps', form: { action: 'backup' }, content: 'backup\n' },
    { name: 'cbvps', form: { action: 'updates' }, content: 'updates\n' },
    { name: 'cbvps', form: { action: 'default-site', value: 'alpha' }, content: 'default-site alpha\n' },
    { name: 'cbvps', form: { action: 'default-site', value: '--none' }, content: 'default-site --none\n' },
  ];
  for (const { name, form, content } of cases) {
    const reply = await post(port, name, form);
    assert.equal(reply.status, 303, `${name} ${form.action}`);
    assert.equal(reply.headers.location, `/project/${name}`);
    assert.deepEqual(spool(root), [name], 'one file, named for the project, and no temporary file left');
    assert.equal(readFileSync(join(root, SPOOL, name), 'utf8'), content);
    if (process.platform !== 'win32') assert.equal(statSync(join(root, SPOOL, name)).mode & 0o777, 0o600);
    rmSync(join(root, SPOOL, name));
  }
});

test('an action that isn\'t the project\'s, or a commit not in its list, writes nothing', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const bad = [
    ['alpha', { action: 'stop' }],
    ['alpha', { action: 'rollback' }],
    ['alpha', { action: 'rollback', value: fakeHash('not in the list') }],
    ['alpha', { action: 'rollback', value: `${ALPHA[2]}\nredeploy` }],
    ['alpha', { action: 'redeploy\nrestart' }],
    ['alpha', { action: 'auto-update', value: 'on\npark' }],
    ['alpha', { action: 'backup' }],
    ['alpha', { action: 'updates' }],
    ['cbvps', { action: 'redeploy' }],
    ['cbvps', { action: 'park' }],
    ['cbvps', { action: 'restart' }],
    ['cbvps', { action: 'default-site' }],
    ['cbvps', { action: 'default-site', value: 'nothere' }],
    ['cbvps', { action: 'default-site', value: 'cbvps' }],
    ['cbvps', { action: 'default-site', value: 'alpha\ndeploy' }],
    ['alpha', { action: 'default-site', value: 'alpha' }],
  ];
  for (const [name, form] of bad) {
    const reply = await post(port, /** @type {string} */ (name), /** @type {Record<string, string>} */ (form));
    assert.equal(reply.status, 400, JSON.stringify(form));
  }
  assert.equal((await send(port, '/project/alpha/action', { method: 'POST', headers: { Origin: `http://localhost:${port}` }, body: `action=deploy&x=${'y'.repeat(5000)}` })).status, 413);
  assert.deepEqual(spool(root), []);
  writeFixture(root, { server: { BACKUPS: '' } });
  assert.equal((await post(port, 'cbvps', { action: 'backup' })).status, 400, 'no backups are set up');
});

test('a second request is refused while one is queued or running (A12)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  assert.equal((await post(port, 'alpha', { action: 'restart' })).status, 303);
  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /Queued/);
  assert.match(page, /http-equiv="refresh"/);
  const second = await post(port, 'alpha', { action: 'redeploy' });
  assert.equal(second.status, 409);
  assert.match(second.body, /already queued/);
  assert.equal(readFileSync(join(root, SPOOL, 'alpha'), 'utf8'), 'restart\n', 'the first request is untouched');
  assert.deepEqual(spool(root), ['alpha']);

  // Running, with the request file already gone
  rmSync(join(root, SPOOL, 'alpha'));
  writeRootFile(root, '/var/lib/cbvps/status/alpha/running', 'restart\tadmin\t2026-12-19T11:59:50Z\n');
  const running = await post(port, 'alpha', { action: 'redeploy' });
  assert.equal(running.status, 409);
  assert.match(running.body, /restart of alpha is running/);
  assert.deepEqual(spool(root), []);
  const busy = (await send(port, '/project/alpha')).body;
  assert.match(busy, /Restarting<\/h2>/);
  assert.match(busy, /Started by this page/);
  assert.match(busy, /http-equiv="refresh"/);
  assert.doesNotMatch(busy, /class="button/);
  assert.doesNotMatch((await send(port, '/project/alpha/confirm?action=redeploy')).body, /<form/);

  // Another project is not held up
  assert.equal((await post(port, 'cbvps', { action: 'deploy' })).status, 303);
});

test('a POST with a missing or foreign Origin is refused and writes nothing (A15)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const origins = [
    undefined,
    'null',
    'http://evil.example',
    `http://localhost:${port + 1}`,
    `https://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}/path`,
    `http://localhost:${port}.evil.example`,
  ];
  for (const origin of origins) {
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (origin !== undefined) headers.Origin = origin;
    const reply = await send(port, '/project/alpha/action', { method: 'POST', headers, body: 'action=restart' });
    assert.equal(reply.status, 403, `Origin: ${origin}`);
  }
  assert.deepEqual(spool(root), []);
  // The same origin as the Host, whichever of the two names the tunnel used
  const ok = await post(port, 'alpha', { action: 'restart' }, { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` });
  assert.equal(ok.status, 303);
});

test('a GET (or anything but POST) to the action route changes nothing', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
    const reply = await send(port, '/project/alpha/action?action=restart', {
      method, headers: { Origin: `http://localhost:${port}` },
    });
    assert.equal(reply.status, 405, method);
    assert.match(reply.headers.allow ?? '', /POST/);
  }
  assert.equal((await send(port, '/project/alpha', { method: 'POST', headers: { Origin: `http://localhost:${port}` } })).status, 405);
  assert.deepEqual(spool(root), []);
});

test('a name is checked against the pattern and the project list before any path or command', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  // A status folder for a name that isn't in the sites list, and a request it must not reach
  writeStatus(root, 'retired', { snapshot: { NAME: 'retired' } });
  const { port, calls } = await serve(t, root);
  const names = ['Alpha', 'retired', 'gamma', '...', '..%2F..%2Fetc', 'alpha%00', '-alpha', 'al_pha', '%E2%80%8Balpha', 'alpha.service'];
  for (const name of names) {
    for (const rest of ['', '/logs', '/confirm?action=restart', '/deploy-log?log=x']) {
      const reply = await send(port, `/project/${name}${rest}`);
      assert.equal(reply.status, 404, `${name}${rest}`);
    }
    const posted = await post(port, name, { action: 'restart' });
    assert.equal(posted.status, 404, `POST ${name}`);
  }
  assert.deepEqual(calls, [], 'no command ran');
  assert.deepEqual(spool(root), []);
});

test('the stylesheet is the only style, served as a file', async (t) => {
  const root = makeRoot(t);
  const { port } = await serve(t, root);
  const css = await send(port, '/css/Admin.css');
  assert.equal(css.status, 200);
  assert.match(css.body, /prefers-color-scheme: dark/);
  assert.doesNotMatch(css.body, /@import|url\(/, 'nothing from another host (C9)');
  assert.equal((await send(port, '/css/Missing.css')).status, 404);
  assert.equal((await send(port, '/js/Passkeys.js')).status, 404, 'no script at all over SSH');
});

test('on a Unix socket, a stale socket is replaced and the new one is 660 (A2)', { skip: process.platform === 'win32' }, async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const socket = join(root, 'admin.sock');
  // A socket left behind by a process that was killed (a clean close would remove it)
  const script = `require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))`;
  spawnSync(process.execPath, ['-e', script, socket]);
  assert.ok(existsSync(socket), 'the stale socket is there');
  const server = createAdmin({ root, run: async () => ({ ok: true, stdout: '', error: '' }), now: () => NOW });
  t.after(() => new Promise((done) => server.close(() => done(undefined))));
  await listenOnSocket(server, socket);
  assert.equal(statSync(socket).mode & 0o777, 0o660);
  const reply = await new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, path: '/css/Admin.css', headers: { Host: 'localhost:8081' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(reply, 200);

  const notSocket = join(root, 'plain-file');
  writeFileSync(notSocket, 'keep me');
  await assert.rejects(listenOnSocket(createAdmin({ root }), notSocket), /isn't a socket/);
  assert.equal(readFileSync(notSocket, 'utf8'), 'keep me');
});

/** @param {import('node:http').Server} server @returns {Promise<number>} */
const connections = (server) => new Promise((done) => server.getConnections((_, count) => done(count)));

test('a unit\'s log is cut to its end when an app writes endless lines', async () => {
  const stdout = `${'"'.repeat(2_000_000)}the end`;
  const log = await unitLog(async () => ({ ok: true, stdout, error: '' }), 'alpha.service', 100);
  assert.ok(log.stdout.length <= 512 * 1024 && log.stdout.endsWith('the end'));
});

test('the health check asks 127.0.0.1 for a 200, and gives up on no answer', async (t) => {
  const app = createServer((req, res) => {
    if (req.url === '/hang') return;
    if (req.url === '/endless') {
      res.writeHead(200);
      res.on('close', () => clearInterval(endless));
      const endless = setInterval(() => res.write('x'), 5);
      return;
    }
    res.writeHead(req.url === '/healthz' ? 200 : 500);
    res.end();
  });
  const port = await listenOnPort(app, 0);
  t.after(() => {
    app.closeAllConnections();
    app.close();
  });
  assert.deepEqual(await realHealthCheck(port, '/healthz'), { ok: true, detail: '200' });
  assert.deepEqual(await realHealthCheck(port, '/broken'), { ok: false, detail: 'HTTP 500' });
  assert.equal((await realHealthCheck(port, '/hang')).ok, false);
  assert.equal((await realHealthCheck(port, '/endless')).ok, true);
  for (let tries = 0; tries < 100 && (await connections(app)) > 0; tries += 1) await new Promise((done) => setTimeout(done, 20));
  assert.equal(await connections(app), 0, 'it hangs up once it has the status');
  const closed = createServer();
  const closedPort = await listenOnPort(closed, 0);
  await new Promise((done) => closed.close(() => done(undefined)));
  assert.deepEqual(await realHealthCheck(closedPort, '/healthz'), { ok: false, detail: 'ECONNREFUSED' });
});

test('the host numbers are read live when the monitor has none', async (t) => {
  const root = makeRoot(t);
  writeRootFile(root, '/run/reboot-required', '*** System restart required ***\n');
  const numbers = await realHostNumbers(makePaths(root));
  assert.ok(numbers.disk && numbers.disk.total > 0);
  assert.ok(numbers.memory && numbers.memory.total > 0);
  assert.ok(numbers.uptime !== null && numbers.uptime > 0);
  assert.equal(numbers.rebootPending, true);
});

test('systemd\'s answer about a service, and its ways of saying it has none', async () => {
  /** @param {string} stdout @param {boolean} [ok] */
  const ask = (stdout, ok = true) => serviceState(async () => ({ ok, stdout, error: '' }), 'alpha.service');
  assert.deepEqual(await ask('ActiveState=active\nSubState=running\nStateChangeTimestamp=@1766140000\nNRestarts=2\nMemoryCurrent=1048576\n'),
    { active: 'active', sub: 'running', since: 1766140000000, restarts: 2, memory: 1048576, cpu: null });
  assert.deepEqual(await ask('ActiveState=inactive\nSubState=dead\nStateChangeTimestamp=\nNRestarts=0\nMemoryCurrent=18446744073709551615\n'),
    { active: 'inactive', sub: 'dead', since: null, restarts: 0, memory: null, cpu: null });
  assert.equal(await ask('', false), null);
});

test('health is the monitor\'s, and looked at live when that is missing or more than five minutes old (A8)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port, calls } = await serve(t, root, { health: { ok: false, detail: 'HTTP 500' } });
  const fresh = (await send(port, '/project/alpha')).body;
  assert.match(fresh, /badge-ok">Up</);
  assert.match(fresh, /99\.\d\d%/);
  for (const text of ['Response time', '2026-12-07 12:00 UTC', '38 min', 'no answer in 5 s', '62 days']) assert.ok(fresh.includes(text), text);
  assert.deepEqual(calls, []);

  writeMeasured(root, 'alpha', { ...measured({ name: 'alpha', now: NOW }), checked: NOW / 1000 - 301 });
  const stale = (await send(port, '/project/alpha')).body;
  assert.match(stale, /badge-bad">Down</);
  assert.match(stale, /HTTP 500/);
  assert.match(stale, /99\.\d\d%/, 'what it measured before still shows');
  assert.ok(calls.some((/** @type {Call} */ call) => call.command === 'systemctl' && call.args[1] === 'alpha.service'));

  rmSync(join(root, '/var/lib/cbvps-monitor/alpha.json'));
  assert.match((await send(port, '/')).body, /1 down/);
});

test('uptime is never rounded up to 100%', () => {
  const data = parseMeasured({ checked: 1766130000, days: [{ day: '2025-12-19', checks: 43200, ok: 43199, ms: 1 }] });
  assert.equal(data?.days[0].ok, 43199);
  assert.equal(formatUptime({ checks: 43200, ok: 43199 }), '99.99%');
  assert.equal(formatUptime({ checks: 5, ok: 5 }), '100%');
  assert.equal(formatUptime(null), null);
});

test('a static project has no service to show or restart (host.md H24)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root, { alpha: { PORT: '', HEALTH_PATH: '', STATIC: 1 } });
  rmSync(join(root, '/var/lib/cbvps-monitor/alpha.json'));
  const { port, calls } = await serve(t, root);
  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /badge-ok">Static</);
  assert.match(page, /confirm\?action=deploy/);
  assert.match(page, /confirm\?action=redeploy/);
  assert.doesNotMatch(page, /confirm\?action=restart/);
  assert.deepEqual(calls, [], 'systemd isn\'t asked about a service it doesn\'t have');
  assert.equal((await send(port, '/project/alpha/confirm?action=restart')).status, 400);
  assert.match((await send(port, '/project/alpha/confirm?action=redeploy')).body, /There is no service to restart/);
});

test('a parked project says so, has no site, restart or park, and either deploy brings it back (host.md H23)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root, { alpha: { PARKED: '2026-12-19T11:00:00Z' } });
  writeHistory(root, [['2026-12-19T11:00:00Z', 'hand', 'park', ALPHA[1], ALPHA[1], 'ok', '', 1, '', '']]);
  const { port, calls } = await serve(t, root);
  assert.match((await send(port, '/')).body, /1 not deployed<\/span><span class="muted">, <\/span><span class="is-muted">1 parked/);
  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /Parked <time/);
  assert.match(page, />Bring it back</);
  assert.doesNotMatch(page, /https:\/\/alpha\.example\.org/);
  assert.doesNotMatch(page, /confirm\?action=(restart|park)/);
  for (const action of ['restart', 'park']) assert.equal((await send(port, `/project/alpha/confirm?action=${action}`)).status, 400);
  for (const action of ['deploy', 'redeploy']) {
    assert.match((await send(port, `/project/alpha/confirm?action=${action}`)).body, /alpha is parked: this puts its service, jobs and site back/, action);
  }
  assert.deepEqual(calls, []);
});

test('a hold and auto update are told apart: a deploy releases one and leaves the other (host.md H33)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root, { alpha: { HOLD: ALPHA[1] } });
  const { port } = await serve(t, root);
  assert.match((await send(port, '/project/alpha')).body, /It starts working again once the hold is released/);
  assert.match((await send(port, '/project/alpha/confirm?action=deploy')).body, /It releases the hold at/);
  const redeploy = (await send(port, '/project/alpha/confirm?action=redeploy')).body;
  assert.match(redeploy, /The hold at <code>[0-9a-f]{7}<\/code> stays/);

  writeFixture(root, { alpha: { AUTO_UPDATE: 'off' } });
  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /Auto update is <span class="warn">off<\/span>/);
  assert.match(page, /confirm\?action=auto-update&amp;value=on/);
  assert.match(page, /unlike a hold, which the next deploy releases/);
});

test('settings show as names with set, empty or missing, and never a value', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  writeStatus(root, 'alpha', { settings: [['SECRET', 'set'], ['SMTP_URL', 'missing'], ['OTHER', 'empty']] });
  writeRootFile(root, '/etc/alpha/env', 'SECRET=hunter2\n');
  const { port } = await serve(t, root);
  const settings = section((await send(port, '/project/alpha')).body, 'Settings');
  assert.deepEqual([...settings.matchAll(/<code>(\w+)<\/code> <span class="\w+">(\w+)</g)].map(([, name, state]) => `${name} ${state}`),
    ['SMTP_URL missing', 'OTHER empty', 'SECRET set']);
});

test('the server\'s page shows the default site and changes it to a project that is up (A9, host.md H42)', async (t) => {
  const root = makeRoot(t);
  /** @param {Record<string, string>} server @param {Record<string, string>} [alpha] */
  const shown = async (server, alpha = {}) => {
    writeFixture(root, { alpha, server });
    return section((await send(port, '/project/cbvps')).body, 'Default site');
  };
  writeFixture(root);
  const { port } = await serve(t, root);

  const none = await shown({});
  assert.match(none, /None is chosen, so <strong>example\.org<\/strong> shows a plain page/);
  assert.match(none, /<option value="--none" selected>none<\/option>\s*<option value="alpha">alpha<\/option>/);
  assert.match(await shown({ SITE: '' }), /nothing answers at <strong>example\.org/);
  const ask = await send(port, '/project/cbvps/confirm?action=default-site&value=alpha');
  assert.equal(ask.status, 200, ask.body);
  assert.match(ask.body, /Make alpha the default site\?/);
  assert.match(ask.body, /sudo cbvps default-site alpha/);

  const chosen = await shown({ DEFAULT_SITE: 'alpha', DOMAIN_SITE: 'alpha' });
  assert.match(chosen, /<strong>example\.org<\/strong> shows <a href="\/project\/alpha">alpha<\/a>/);
  assert.match(chosen, /<option value="alpha" selected>/);
  assert.match((await send(port, '/project/cbvps/confirm?action=default-site&value=alpha')).body, /Nothing to change/);
  assert.match((await send(port, '/project/cbvps/confirm?action=default-site&value=--none')).body, /Have no default site\?/);

  const parked = await shown({ DEFAULT_SITE: 'alpha', DOMAIN_SITE: '' }, { PARKED: '2026-12-19T10:00:00Z' });
  assert.match(parked, /is chosen, but it isn't up|is chosen, but it isn&#39;t up/);
  assert.match(parked, /<option value="alpha" selected>/, 'it is still the one chosen');
  await shown({}, { PARKED: '2026-12-19T10:00:00Z' });
  assert.equal((await post(port, 'cbvps', { action: 'default-site', value: 'alpha' })).status, 400, 'a parked one can\'t be chosen');

  const taken = await shown({ SITE: '', DOMAIN_SITE: 'alpha' });
  assert.match(taken, /own host names/);
  assert.doesNotMatch(taken, /<form/);
  assert.equal((await post(port, 'cbvps', { action: 'default-site', value: 'alpha' })).status, 400);
});

test('settings with choices show theirs, and can be changed to those only (A11, host.md H41)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const settings = [['SECRET', 'set'], ['LIMIT', 'default'], ['MODEL', 'set', 'small', 'small large'], ['LEVEL', 'default', '', 'low high'], ['KIND', 'set', 'hunter2', 'a b']];
  writeStatus(root, 'alpha', { settings });
  const { port } = await serve(t, root);
  const page = (await send(port, '/project/alpha')).body;
  const card = section(page, 'Settings');
  assert.match(card, /<option value="small" selected>small<\/option>/);
  assert.match(card, /<select id="set-LEVEL" name="LEVEL">\s*<option value="" selected>not set</);
  assert.match(card, /<option value="" selected>something else</);
  assert.match(card, /<code>LIMIT<\/code> <span class="muted">default</);
  assert.doesNotMatch(page, /hunter2/, 'a value that isn\'t a choice');
  assert.equal([...card.matchAll(/<select /g)].length, 3);

  /** @param {string} query */
  const confirm = (query) => send(port, `/project/alpha/confirm?action=set&${query}`);
  const both = await confirm('MODEL=large&LEVEL=high&KIND=');
  assert.match(both.body, /<input type="hidden" name="value" value="MODEL=large LEVEL=high">/);
  assert.match(both.body, /sudo deploy alpha --set MODEL=large LEVEL=high</);
  assert.match(both.body, /<dt>MODEL<\/dt><dd><span class="muted">small →<\/span> <strong>large</);
  assert.match((await confirm('MODEL=small&LEVEL=low')).body, /name="value" value="LEVEL=low"/, 'only what changes');
  const none = await confirm('MODEL=small&LEVEL=');
  assert.equal(none.status, 400);
  assert.match(none.body, /Nothing to change/);
  for (const value of ['MODEL=huge', 'SECRET=x', 'MODEL=large MODEL=small', 'MODEL=large SECRET=x', 'MODEL=large=x', 'MODEL', '', 'MODEL=large\nSECRET=x']) {
    assert.equal((await confirm(`value=${encodeURIComponent(value)}`)).status, 400, value);
    assert.equal((await post(port, 'alpha', { action: 'set', value })).status, 400, value);
  }
  assert.ok(!existsSync(join(root, SPOOL, 'alpha')));

  assert.equal((await post(port, 'alpha', { action: 'set', value: 'MODEL=large LEVEL=high' })).status, 303);
  assert.equal(readFileSync(join(root, SPOOL, 'alpha'), 'utf8'), 'set MODEL=large LEVEL=high\n');
  assert.doesNotMatch((await send(port, '/project/alpha')).body, /<select /, 'nothing to change while one is queued');
  rmSync(join(root, SPOOL, 'alpha'));

  writeStatus(root, 'alpha', { history: [[FAILED_AT, 'admin', 'settings', ALPHA[1], ALPHA[1], 'failed', 'health', 9, 'rolled-back', '']] });
  const failed = (await send(port, '/project/alpha')).body;
  assert.match(failed, /Settings change failed at <code>health<\/code> and was rolled back/);
  assert.match(failed, /went back to the ones from before by itself/);

  writeFixture(root, { alpha: { PARKED: '2026-12-19T10:00:00Z' } });
  writeStatus(root, 'alpha', { settings });
  assert.doesNotMatch((await send(port, '/project/alpha')).body, /<select /);
  assert.equal((await confirm('MODEL=large')).status, 400);
});
