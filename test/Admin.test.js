// @ts-check
// The admin page (docs/admin.md), served from a throwaway root folder with stand-ins for systemctl, journalctl, the
// health check and the host's numbers, on a port on 127.0.0.1 (A20). Runs anywhere, Windows included, and as root on
// the server during the server repo's deploy, so everything is in temporary folders and on a free port.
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
import { realHealthCheck, realHostNumbers } from '../admin/System.js';
import { buildDemo, fakeHash, writeRootFile, writeStatus } from '../scripts/AdminDemo.js';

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

/**
 * A small server: `alpha` deployed with a history, `beta` listed with no status yet, and the server repo.
 * @param {string} root
 */
function writeFixture(root) {
  writeRootFile(root, '/etc/cbvps/sites', '# projects\nalpha\n\nbeta\n');
  mkdirSync(join(root, SPOOL), { recursive: true });
  writeStatus(root, 'alpha', {
    snapshot: {
      NAME: 'alpha', COMMIT: ALPHA[1], COMMIT_DATE: '2026-12-18T10:00:00+01:00', SUBJECT: 'Second commit',
      BRANCH: 'master', PORT: 3101, HEALTH_PATH: '/healthz', WAITING: 1, HOLD: '', FAILED: '',
      UPDATED: '2026-12-19T11:59:00Z',
    },
    commits: [
      [ALPHA[0], '2026-12-19T09:00:00+00:00', 'Third commit'],
      [ALPHA[1], '2026-12-18T10:00:00+01:00', 'Second commit'],
      [ALPHA[2], '2026-12-17T10:00:00+00:00', 'First commit'],
    ],
    units: ['alpha.service', 'alpha-backup.timer'],
    history: [
      ['2026-12-17T10:00:00Z', 'timer', 'deploy', ALPHA[3], ALPHA[2], 'ok', '', 30],
      ['2026-12-18T10:00:00Z', 'hand', 'deploy', ALPHA[2], ALPHA[1], 'ok', '', 40],
      ['2026-12-19T10:00:00Z', 'admin', 'deploy', ALPHA[1], ALPHA[0], 'failed', 'test', 25],
    ],
  });
  writeStatus(root, 'cbvps', {
    snapshot: {
      NAME: 'cbvps', COMMIT: fakeHash('cbvps'), COMMIT_DATE: '2026-12-19T08:00:00+00:00', SUBJECT: 'Server change',
      BRANCH: 'master', WAITING: 0, FAILED: '', UPDATED: '2026-12-19T11:59:00Z',
    },
    commits: [[fakeHash('cbvps'), '2026-12-19T08:00:00+00:00', 'Server change']],
    units: ['cbvps-deploy.service', 'cbvps-deploy.timer'],
    history: [['2026-12-19T08:01:00Z', 'timer', 'deploy', fakeHash('cbvps-old'), fakeHash('cbvps'), 'ok', '', 60]],
  });
}

/**
 * Serves the admin from a root, recording every command it runs.
 * @param {import('node:test').TestContext} t
 * @param {string} root
 * @param {{ log?: string, demo?: import('../scripts/AdminDemo.js').Demo }} [options]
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
      stdout: 'LoadState=loaded\nActiveState=active\nSubState=running\nStateChangeTimestamp=@1766140000\n',
      error: '',
    };
  };
  const server = createAdmin({
    root,
    run,
    health: options.demo?.health ?? (async () => ({ ok: true, detail: '200' })),
    host: options.demo?.host ?? (async () => ({
      disk: { total: 100, free: 50 }, memory: { total: 100, free: 50 }, load: [0, 0, 0], uptime: 60,
      rebootPending: false, timerLastRun: NOW - 30000, timerText: '',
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
  assert.equal(reply.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'none'");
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

test('the overview shows the server first, its numbers and deploy in one card, then the projects in the sites order', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const { status, body } = await send(port, '/');
  assert.equal(status, 200);
  assertNoScript(body);
  for (const fact of ['Disk', 'Memory', 'Load', 'Up', 'Reboot', 'Deploy timer last ran']) assert.match(body, new RegExp(`<dt>${fact}</dt>`));
  const order = [['cbvps', 'Server'], ['alpha', 'alpha'], ['beta', 'beta']].map(([name, label]) => body.indexOf(`<a href="/project/${name}">${label}</a>`));
  assert.ok(order.every((index) => index > 0), 'each has a card');
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const cards = body.split('<section class="card">').slice(1);
  assert.equal(cards.length, 3, 'the server has one card, not two');
  for (const text of ['<dt>Site</dt>', '<dt>Disk</dt>', '<dt>Deploy timer</dt>', 'Server change', 'badge-ok">deployed<']) {
    assert.ok(cards[0].includes(text), `${text} in the Server card`);
  }
  assert.ok(!cards[1].includes('<dt>Disk</dt>'), 'only the server has the host numbers');
  assert.match(body, /Second commit/);
  assert.match(body, /1 commit waiting/);
  assert.doesNotMatch(body, /http-equiv="refresh"/, 'nothing queued or running, so no reload');
});

test('the page works with no sites file and no status folders at all', async (t) => {
  const root = makeRoot(t);
  const { port } = await serve(t, root);
  const overview = await send(port, '/');
  assert.equal(overview.status, 200);
  assert.match(overview.body, /no status yet/);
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
  assert.match((await send(port, '/project/beta')).body, /hasn't written a status for beta yet/);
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
  const { port, calls } = await serve(t, root);
  for (const path of ['/', '/project/alpha', '/project/cbvps', '/project/alpha/confirm?action=redeploy']) {
    const reply = await send(port, path);
    assert.equal(reply.status, 200, path);
    assertNoScript(reply.body);
  }
  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /First &lt;commit&gt;/, 'the good commit line shows, escaped');
  assert.match(page, /A deploy is running/, 'an empty running marker still means running');
  assert.match(page, /not known \(no port or health path/);
  assert.equal((await send(port, '/project/alpha/logs?unit=-u')).status, 400, 'a garbled unit line is never a unit');
  assert.ok(calls.every((call) => !call.args.includes('-u') || call.args[call.args.indexOf('-u') + 1] !== '-u'));
});

test('every project state renders, in the overview and on its page', async (t) => {
  const root = makeRoot(t);
  const demo = buildDemo(root, NOW);
  const { port } = await serve(t, root, { demo });
  const overview = await send(port, '/');
  assert.equal(overview.status, 200);
  assertNoScript(overview.body);
  assert.match(overview.body, /<meta http-equiv="refresh" content="5">/, 'something is queued or running');
  /** @type {Record<string, RegExp>} */
  const expected = {
    dndsheets: /badge-ok">up</,
    finnequipment: /badge-warn">on hold</,
    ledger: /badge-bad">down \(failed\)</,
    notes: /badge-bad">failed</,
    photos: /badge-busy">queued</,
    blog: /badge-busy">deploy running</,
    newsite: /badge-muted">no status yet</,
    cbvps: /badge-ok">deployed</,
  };
  for (const [name, badge] of Object.entries(expected)) {
    const page = await send(port, `/project/${name}`);
    assert.equal(page.status, 200, name);
    assertNoScript(page.body);
    assert.match(page.body, badge, name);
    const busy = name === 'photos' || name === 'blog';
    assert.equal(/http-equiv="refresh"/.test(page.body), busy, `${name} reloads only while busy`);
    assert.equal(/class="button"/.test(page.body), !busy, `${name} has buttons only when idle`);
    assert.match(overview.body, new RegExp(`<a href="/project/${name}">${name === 'cbvps' ? 'Server' : name}</a>`));
  }
  const queued = (await send(port, '/project/photos')).body;
  assert.match(queued, /A request is queued/);
  const running = (await send(port, '/project/blog')).body;
  assert.match(running, /A deploy is running<\/strong>, started by timer/);
  const server = (await send(port, '/project/cbvps')).body;
  assert.match(server, /confirm\?action=deploy/);
  assert.doesNotMatch(server, /action=(redeploy|restart|rollback)/, 'the server repo has Fetch and deploy only (A9, A13)');
});

test('the page calls the server repo Server, not cbvps (A13)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const page = (await send(port, '/project/cbvps')).body;
  assert.match(page, /<title>Server · cbvps admin<\/title>/);
  assert.match(page, /<h1>Server<\/h1>/);
  const log = (await send(port, '/project/cbvps/deploy-log?at=2026-12-19T08%3A01%3A00Z')).body;
  assert.match(log, /<title>Server deploy log/);
  for (const body of [(await send(port, '/')).body, page, log, (await send(port, '/project/cbvps/logs')).body]) {
    assert.doesNotMatch(body, />cbvps</);
  }
  assert.match((await send(port, '/project/cbvps/confirm?action=stop')).body, /an action the server has/);
  assert.equal((await post(port, 'cbvps', { action: 'deploy' })).status, 303);
  assert.match((await post(port, 'cbvps', { action: 'deploy' })).body, /A request for the server is already queued/);
});

test('the history links each entry to its deploy log, except one run by hand, which says so', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port, calls } = await serve(t, root);
  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /deploy-log\?at=2026-12-17T10%3A00%3A00Z/);
  assert.match(page, /deploy-log\?at=2026-12-19T10%3A00%3A00Z/);
  assert.doesNotMatch(page, /deploy-log\?at=2026-12-18T10%3A00%3A00Z/, 'no link for the hand entry');
  assert.match(page, /by hand: printed to its terminal, not the journal/);

  const hand = await send(port, '/project/alpha/deploy-log?at=2026-12-18T10%3A00%3A00Z');
  assert.equal(hand.status, 200);
  assert.match(hand.body, /ran by hand/);
  assert.equal(calls.filter((call) => call.command === 'journalctl').length, 0);

  const admin = await send(port, '/project/alpha/deploy-log?at=2026-12-19T10%3A00%3A00Z');
  assert.equal(admin.status, 200);
  const start = Date.parse('2026-12-19T10:00:00Z') / 1000;
  assert.deepEqual(calls.filter((call) => call.command === 'journalctl').map((call) => call.args), [[
    '-u', 'cbvps-deploy', '-u', 'cbvps-admin-run', '--since', `@${start}`, '--until', `@${start + 26}`,
    '--no-pager', '-o', 'short-iso',
  ]]);
  assert.equal((await send(port, '/project/alpha/deploy-log?at=2026-01-01T00%3A00%3A00Z')).status, 404);
});

test('entries that started in the same second each link to their own deploy log', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const same = '2026-12-19T11:00:00Z';
  writeStatus(root, 'alpha', {
    history: [
      [same, 'timer', 'deploy', ALPHA[2], ALPHA[1], 'ok', '', 3],
      [same, 'timer', 'deploy', ALPHA[1], ALPHA[0], 'failed', 'test', 1],
      [same, 'admin', 'rollback', ALPHA[0], ALPHA[2], 'ok', '', 0],
    ],
  });
  const { port } = await serve(t, root);
  const page = (await send(port, '/project/alpha')).body;
  const at = `at=${encodeURIComponent(same)}`;
  // Newest first on the page; numbered from the oldest, so a link stays right as the history grows.
  const links = [...page.matchAll(/href="\/project\/alpha\/deploy-log\?([^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(links, [`${at}&amp;n=3`, `${at}&amp;n=2`, `${at}&amp;n=1`]);

  const heading = async (/** @type {string} */ query) =>
    /<h1>(.*?)<\/h1>/.exec((await send(port, `/project/alpha/deploy-log?${query}`)).body)?.[1];
  assert.equal(await heading(`${at}&n=1`), 'deploy <span class="ok">ok</span>');
  assert.equal(await heading(`${at}&n=2`), 'deploy <span class="bad">failed at test</span>');
  assert.equal(await heading(`${at}&n=3`), 'rollback <span class="ok">ok</span>');
  assert.equal(await heading(at), 'deploy <span class="ok">ok</span>', 'no number is the first');
  for (const bad of ['4', '0', 'x', '1e1']) {
    assert.equal((await send(port, `/project/alpha/deploy-log?${at}&n=${bad}`)).status, 404, bad);
  }
});

test('logs: a unit that isn\'t the project\'s is refused before journalctl runs, and the sizes are fixed', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port, calls } = await serve(t, root);
  for (const unit of ['beta.service', 'cbvps-deploy.service', 'ssh.service', '--all', 'alpha.service --all']) {
    const reply = await send(port, `/project/alpha/logs?unit=${encodeURIComponent(unit)}`);
    assert.equal(reply.status, 400, unit);
  }
  for (const lines of ['50', '1e3', '-1', '2000; ls']) {
    assert.equal((await send(port, `/project/alpha/logs?lines=${encodeURIComponent(lines)}`)).status, 400, lines);
  }
  assert.equal(calls.filter((call) => call.command === 'journalctl').length, 0);

  assert.equal((await send(port, '/project/alpha/logs')).status, 200, 'the main service by default');
  assert.equal((await send(port, '/project/alpha/logs?unit=alpha-backup.timer&lines=2000')).status, 200);
  assert.equal((await send(port, '/project/cbvps/logs')).status, 200, 'the deploy log for the server repo');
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

test('a commit subject or branch containing HTML is escaped (A15)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const folder = '/var/lib/cbvps/status/alpha';
  const snapshot = readFileSync(join(root, folder, 'snapshot'), 'utf8')
    .replace('SUBJECT=Second commit', 'SUBJECT=<script>bad()</script>')
    .replace('BRANCH=master', 'BRANCH="><b onclick=x>');
  writeFileSync(join(root, folder, 'snapshot'), snapshot);
  const { port } = await serve(t, root);
  for (const path of ['/', '/project/alpha', '/project/alpha/confirm?action=redeploy']) {
    const { body } = await send(port, path);
    assertNoScript(body);
    assert.match(body, /&lt;script&gt;bad\(\)&lt;\/script&gt;/, path);
  }
});

test('the confirm pages say exactly what will run (A16)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const deploy = (await send(port, '/project/alpha/confirm?action=deploy')).body;
  assert.match(deploy, /<code>deploy alpha<\/code>/);
  assert.match(deploy, /<dt>From<\/dt><dd><code>[0-9a-f]{7}<\/code> Second commit/);
  assert.match(deploy, /<dt>To<\/dt><dd><code>[0-9a-f]{7}<\/code> Third commit/);
  for (const step of ['backup', 'install', 'test', 'migrate', 'restart']) assert.match(deploy, new RegExp(step));
  assert.match(deploy, /It fetches <code>master<\/code> from GitHub first/);
  assert.match(deploy, /<input type="hidden" name="action" value="deploy">/);

  const redeploy = (await send(port, '/project/alpha/confirm?action=redeploy')).body;
  assert.match(redeploy, /<code>deploy alpha --current<\/code>/);
  assert.match(redeploy, /<dt>Commit<\/dt><dd><code>[0-9a-f]{7}<\/code> Second commit/);
  assert.doesNotMatch(redeploy, /Third commit/, 'the newest commit has no part in it');
  assert.match(redeploy, /It fetches nothing from GitHub/);
  assert.doesNotMatch(redeploy, /the checkout/);
  assert.match(deploy, /the checkout/);
  for (const step of ['backup', 'install', 'test', 'migrate', 'restart']) assert.match(redeploy, new RegExp(step));
  assert.match(redeploy, /<input type="hidden" name="action" value="redeploy">/);

  const restart = (await send(port, '/project/alpha/confirm?action=restart')).body;
  assert.match(restart, /<code>deploy alpha --restart<\/code>/);
  assert.match(restart, /restarts <code>alpha\.service<\/code> only/);

  const rollback = (await send(port, `/project/alpha/confirm?action=rollback&commit=${ALPHA[2]}`)).body;
  assert.match(rollback, new RegExp(`<code>deploy alpha ${ALPHA[2]}</code>`));
  assert.match(rollback, /holds automatic deploys/);
  assert.match(rollback, new RegExp(`name="commit" value="${ALPHA[2]}"`));

  const server = (await send(port, '/project/cbvps/confirm?action=deploy')).body;
  assert.match(server, /<code>deploy cbvps<\/code>/);
  assert.match(server, /revert it on <code>master<\/code>/);

  for (const path of [
    '/project/cbvps/confirm?action=redeploy',
    '/project/cbvps/confirm?action=restart',
    `/project/cbvps/confirm?action=rollback&commit=${fakeHash('cbvps')}`,
    '/project/alpha/confirm?action=stop',
    '/project/alpha/confirm',
    `/project/alpha/confirm?action=rollback&commit=${fakeHash('elsewhere')}`,
    `/project/alpha/confirm?action=rollback&commit=${ALPHA[2].slice(0, 7)}`,
    `/project/alpha/confirm?action=rollback&commit=${ALPHA[2].toUpperCase()}`,
  ]) {
    assert.equal((await send(port, path)).status, 400, path);
  }
});

test('the rollback list is the history\'s commits and the branch\'s, each with its subject (A17)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const page = (await send(port, '/project/alpha')).body;
  for (const hash of ALPHA) assert.match(page, new RegExp(`action=rollback&amp;commit=${hash}`), hash);
  assert.match(page, /First commit/);
  assert.match(page, /subject not in the last 20 commits/, 'a history commit older than the commits file');
});

test('a request file has exactly the contract\'s name and content', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const cases = [
    { name: 'alpha', form: { action: 'deploy' }, content: 'deploy\n' },
    { name: 'alpha', form: { action: 'redeploy' }, content: 'redeploy\n' },
    { name: 'alpha', form: { action: 'restart' }, content: 'restart\n' },
    { name: 'alpha', form: { action: 'rollback', commit: ALPHA[3] }, content: `rollback ${ALPHA[3]}\n` },
    { name: 'cbvps', form: { action: 'deploy' }, content: 'deploy\n' },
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
    ['alpha', { action: 'rollback', commit: fakeHash('not in the list') }],
    ['alpha', { action: 'rollback', commit: `${ALPHA[2]}\nredeploy` }],
    ['alpha', { action: 'redeploy\nrestart' }],
    ['cbvps', { action: 'redeploy' }],
    ['cbvps', { action: 'restart' }],
  ];
  for (const [name, form] of bad) {
    const reply = await post(port, /** @type {string} */ (name), /** @type {Record<string, string>} */ (form));
    assert.equal(reply.status, 400, JSON.stringify(form));
  }
  assert.deepEqual(spool(root), []);
});

test('a second request is refused while one is queued or running (A12)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  assert.equal((await post(port, 'alpha', { action: 'restart' })).status, 303);
  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /A request is queued/);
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
  assert.match(busy, /A restart is running<\/strong>, started by admin/);
  assert.match(busy, /http-equiv="refresh"/);
  assert.doesNotMatch(busy, /class="button"/);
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
    assert.equal(reply.headers.allow, 'POST');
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
    for (const rest of ['', '/logs', '/confirm?action=restart', '/deploy-log?at=x']) {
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

test('the health check asks 127.0.0.1 for a 200, and gives up on no answer', async (t) => {
  const app = createServer((req, res) => {
    if (req.url === '/hang') return;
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
  const closed = createServer();
  const closedPort = await listenOnPort(closed, 0);
  await new Promise((done) => closed.close(() => done(undefined)));
  assert.deepEqual(await realHealthCheck(closedPort, '/healthz'), { ok: false, detail: 'ECONNREFUSED' });
});

test('the host numbers are read live, and the timer from systemd', async (t) => {
  const root = makeRoot(t);
  writeRootFile(root, '/run/reboot-required', '*** System restart required ***\n');
  /** @type {Call[]} */
  const calls = [];
  const numbers = await realHostNumbers(makePaths(root), async (command, args) => {
    calls.push({ command, args });
    return { ok: true, stdout: 'LastTriggerUSec=@1766145600\n', error: '' };
  });
  assert.ok(numbers.disk && numbers.disk.total > 0);
  assert.ok(numbers.memory && numbers.memory.total > 0);
  assert.ok(numbers.uptime !== null && numbers.uptime > 0);
  assert.equal(numbers.rebootPending, true);
  assert.equal(numbers.timerLastRun, 1766145600000);
  assert.deepEqual(calls.map((call) => [call.command, ...call.args]), [
    ['systemctl', 'show', 'cbvps-deploy.timer', '--property=LastTriggerUSec', '--timestamp=unix', '--no-pager'],
  ]);
});

test('a static project shows no service and has no restart (host.md H24)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const file = join(root, '/var/lib/cbvps/status/alpha/snapshot');
  writeFileSync(file, readFileSync(file, 'utf8').replace('PORT=3101\nHEALTH_PATH=/healthz\n', 'PORT=\nHEALTH_PATH=\nSTATIC=1\n'));
  const { port, calls } = await serve(t, root);

  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /<span class="badge badge-ok">static<\/span>/);
  assert.match(page, /none: a static project, whose files Caddy serves/);
  assert.match(page, /confirm\?action=deploy/);
  assert.match(page, /confirm\?action=redeploy/);
  assert.doesNotMatch(page, /confirm\?action=restart/);
  assert.ok(!calls.some((call) => call.args.includes('alpha.service')), 'systemd isn\'t asked about a service it doesn\'t have');

  assert.equal((await send(port, '/project/alpha/confirm?action=restart')).status, 400);
  const redeploy = (await send(port, '/project/alpha/confirm?action=redeploy')).body;
  assert.match(redeploy, /alpha is static, so nothing is restarted/);
});

test('each card and project page links to the site, but not for a project that is parked or not deployed yet (A8)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const { port } = await serve(t, root);
  const domain = /^DOMAIN=(\S+)$/m.exec(readFileSync(new URL('../host/host.conf', import.meta.url), 'utf8'))?.[1];
  assert.ok(domain);
  const alpha = `<a href="https://alpha.${domain}/">alpha.${domain}</a>`;
  const landing = `<a href="https://${domain}/">${domain}</a>`;
  const overview = (await send(port, '/')).body;
  assert.ok(overview.includes(alpha), overview);
  assert.ok(overview.includes(landing), 'the server repo links the landing page');
  assert.ok(!overview.includes('https://beta.'), 'beta has no status yet');
  assert.ok((await send(port, '/project/alpha')).body.includes(alpha));
  assert.ok((await send(port, '/project/cbvps')).body.includes(landing));

  const file = join(root, '/var/lib/cbvps/status/alpha/snapshot');
  writeFileSync(file, `${readFileSync(file, 'utf8')}PARKED=2026-12-19T11:00:00Z\n`);
  assert.ok(!(await send(port, '/')).body.includes('https://alpha.'), 'a parked project has no site');
  assert.ok(!(await send(port, '/project/alpha')).body.includes('https://alpha.'));
});

test('on hold, fetching and deploying says it releases the hold, and redeploying the current commit says it stays', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const file = join(root, '/var/lib/cbvps/status/alpha/snapshot');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^HOLD=.*$/m, `HOLD=${ALPHA[1]}`));
  const { port } = await serve(t, root);
  assert.match((await send(port, '/project/alpha/confirm?action=deploy')).body, /It releases the hold at/);
  const redeploy = (await send(port, '/project/alpha/confirm?action=redeploy')).body;
  assert.match(redeploy, /The hold at <code>[0-9a-f]{7}<\/code> stays/);
  assert.doesNotMatch(redeploy, /releases the hold/);
});

test('a parked project says so, lists the park in its history, and either deploy brings it back (host.md H23)', async (t) => {
  const root = makeRoot(t);
  writeFixture(root);
  const folder = join(root, '/var/lib/cbvps/status/alpha');
  writeFileSync(join(folder, 'snapshot'), `${readFileSync(join(folder, 'snapshot'), 'utf8')}PARKED=2026-12-19T11:00:00Z\n`);
  writeFileSync(join(folder, 'history'),
    `${readFileSync(join(folder, 'history'), 'utf8')}${['2026-12-19T11:00:00Z', 'hand', 'park', ALPHA[1], ALPHA[1], 'ok', '', 1].join('\t')}\n`);
  const { port } = await serve(t, root);

  const overview = (await send(port, '/')).body;
  assert.match(overview, /<span class="badge badge-muted">parked<\/span>/);
  const page = (await send(port, '/project/alpha')).body;
  assert.match(page, /<dt>Parked<\/dt>/);
  assert.match(page, /<td>park<\/td>/);
  assert.doesNotMatch(page, /confirm\?action=restart/);
  assert.equal((await send(port, '/project/alpha/confirm?action=restart')).status, 400);
  for (const action of ['deploy', 'redeploy']) {
    assert.match((await send(port, `/project/alpha/confirm?action=${action}`)).body,
      /alpha is parked: this installs its files again and brings it back/, action);
  }
});
