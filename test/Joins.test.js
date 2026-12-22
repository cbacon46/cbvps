// @ts-check
// Where the engine and the admin page meet (docs/admin.md §3): the status files and history the real engine writes
// render in the admin, and a request file the real admin writes is accepted by the engine's request handler. The
// engine runs against a throwaway server (FakeServer.js), so these are Linux only, like Engine.test.js.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAdmin, listenOnPort } from '../admin/Server.js';
import { FakeServer } from './support/FakeServer.js';

const LINUX_ONLY = process.platform === 'win32' ? 'the engine runs on Linux' : false;

/** @type {FakeServer} */
let server;
beforeEach(() => {
  server = new FakeServer();
});
afterEach(() => {
  server.remove();
});

/**
 * Serves the admin from the fake server's root, with stand-ins for systemctl, journalctl, the health check and the
 * host's numbers. @param {import('node:test').TestContext} t
 */
async function serveAdmin(t) {
  const admin = createAdmin({
    root: server.root,
    run: async (command) => ({
      ok: true,
      stdout: command === 'journalctl'
        ? 'a log line\n'
        : 'LoadState=loaded\nActiveState=active\nSubState=running\nStateChangeTimestamp=@1766140000\n',
      error: '',
    }),
    health: async () => ({ ok: true, detail: '200' }),
    host: async () => ({
      disk: { total: 100, free: 50 }, memory: { total: 100, free: 50 }, load: [0, 0, 0], uptime: 60,
      rebootPending: false, timerLastRun: null, timerText: 'never',
    }),
  });
  const port = await listenOnPort(admin, 0);
  t.after(() => new Promise((done) => admin.close(() => done(undefined))));
  return port;
}

/**
 * One request through the tunnel: Host as the browser sends it, and an Origin that matches on a POST.
 * @param {number} port @param {string} path @param {string} [body]
 * @returns {Promise<{ status: number, body: string }>}
 */
function send(port, path, body) {
  const host = `localhost:${port}`;
  /** @type {Record<string, string>} */
  const headers = { Host: host };
  if (body !== undefined) {
    headers.Origin = `http://${host}`;
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
  }
  return new Promise((resolve, reject) => {
    // A connection of its own: running the engine blocks this process, long enough on a slow machine for the server to
    // close one kept open since the last request.
    const outgoing = request({ host: '127.0.0.1', port, path, agent: false, method: body === undefined ? 'GET' : 'POST', headers }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

test('the snapshot and history the engine writes render in the admin', { skip: LINUX_ONLY }, async (t) => {
  server.addServerRepo();
  const first = server.addProject('alpha', { port: 3101 });
  const second = server.commit('alpha', { 'README.md': 'v2\n' }, 'Say <b>hello</b>');
  assert.equal(server.deploy('--auto').status, 0);
  server.commit('alpha', { 'tests-fail': '' }, 'Break the tests');
  assert.notEqual(server.deploy('--auto').status, null);
  assert.equal(server.deploy('alpha', first).status, 0);

  const history = server.history('alpha');
  assert.deepEqual(history.map((entry) => [entry.trigger, entry.action, entry.result, entry.step]), [
    ['hand', 'deploy', 'ok', ''],
    ['timer', 'deploy', 'ok', ''],
    ['timer', 'deploy', 'failed', 'test'],
    ['hand', 'rollback', 'ok', ''],
  ]);

  const port = await serveAdmin(t);
  const overview = await send(port, '/');
  assert.equal(overview.status, 200, overview.body);
  assert.match(overview.body, new RegExp(first.slice(0, 7)));

  const page = await send(port, '/project/alpha');
  assert.equal(page.status, 200, page.body);
  assert.match(page.body, new RegExp(first.slice(0, 7)), 'the deployed commit');
  assert.match(page.body, /on hold/i, 'the rollback\'s hold');
  assert.match(page.body, /failed/i, 'the failed deploy and its step');
  assert.match(page.body, /Say &lt;b&gt;hello&lt;\/b&gt;/, 'a subject from the repo, escaped');
  assert.doesNotMatch(page.body, /<b>hello<\/b>/);
  assert.match(page.body, new RegExp(second.slice(0, 7)), 'the commits from the branch, for a rollback');
  // Every deploy has a log of its own, whoever started it.
  const links = [...page.body.matchAll(/href="(\/project\/alpha\/deploy-log\?log=[^"]*)"/g)].map((match) => match[1].replaceAll('&amp;', '&'));
  assert.equal(new Set(links).size, 4);
  const failed = history.find((entry) => entry.result === 'failed');
  const failedLog = await send(port, `/project/alpha/deploy-log?log=${failed?.log}`);
  assert.equal(failedLog.status, 200, failedLog.body);
  assert.match(failedLog.body, /The test hook failed|Nothing changed/);

  const serverPage = await send(port, '/project/cbvps');
  assert.equal(serverPage.status, 200, serverPage.body);
  assert.match(serverPage.body, new RegExp(server.head('cbvps').slice(0, 7)));
});

test('a request file the admin writes is accepted by the engine\'s request handler', { skip: LINUX_ONLY }, async (t) => {
  server.addServerRepo();
  const first = server.addProject('alpha', { port: 3101, files: { 'deploy/app.conf': 'NAME=alpha\nSTART=node server.js\nCHOICES_MODEL=small large\n' } });
  server.commit('alpha', { 'README.md': 'v2\n' });
  assert.equal(server.deploy('--auto').status, 0);
  mkdirSync(server.at('var/spool/cbvps-admin'), { recursive: true });
  const port = await serveAdmin(t);
  // The test's own user stands in for the cbvps-admin account, which owns what the admin writes.
  const handle = () => server.deployWith({ CBVPS_TEST_ADMIN_ACCOUNT: server.user }, '--requests');

  const actions = [
    { body: 'action=set&value=MODEL%3Dlarge', name: 'alpha', expect: { action: 'settings', result: 'ok' } },
    { body: 'action=restart', name: 'alpha', expect: { action: 'restart', result: 'ok' } },
    { body: `action=rollback&value=${first}`, name: 'alpha', expect: { action: 'rollback', result: 'ok', to: first } },
    { body: 'action=redeploy', name: 'alpha', expect: { action: 'redeploy', result: 'ok', to: first } },
    { body: 'action=deploy', name: 'alpha', expect: { action: 'deploy', result: 'ok' } },
    { body: 'action=auto-update&value=off', name: 'alpha', expect: null },
    { body: 'action=deploy', name: 'cbvps', expect: { action: 'deploy', result: 'ok' } },
    { body: 'action=default-site&value=alpha', name: 'cbvps', expect: null },
    { body: 'action=default-site&value=--none', name: 'cbvps', expect: null },
  ];
  server.commit('cbvps', { 'README.md': 'v2\n' });
  for (const { body, name, expect } of actions) {
    const posted = await send(port, `/project/${name}/action`, body);
    assert.equal(posted.status, 303, `${body}: ${posted.body}`);
    const file = server.at(`var/spool/cbvps-admin/${name}`);
    assert.match(readFileSync(file, 'utf8'), /^(restart|redeploy|deploy|auto-update off|default-site (alpha|--none)|set MODEL=large|rollback [0-9a-f]{40})\n$/);

    const queued = await send(port, `/project/${name}`);
    assert.match(queued.body, /queued/i, 'the page shows the request as queued');

    const run = handle();
    assert.equal(run.status, 0, run.output);
    assert.ok(!server.exists(`var/spool/cbvps-admin/${name}`), 'the handler removed the request');
    if (!expect) {
      assert.equal(server.snapshot('alpha').AUTO_UPDATE, 'off');
      continue;
    }
    const last = server.history(name).at(-1);
    assert.equal(last?.trigger, 'admin', `${body}: ${run.output}`);
    assert.equal(last?.action, expect.action);
    assert.equal(last?.result, expect.result, run.output);
    if (expect.to) assert.equal(last?.to, expect.to);
  }
  assert.equal(server.head('alpha'), server.git(join(server.base, 'work', 'alpha'), 'rev-parse', 'HEAD'), 'fetching and deploying released the hold');
  assert.match(server.read('etc/alpha/env'), /^MODEL=large$/m);
  assert.match((await send(port, '/project/alpha')).body, /<option value="large" selected>large</);
});
