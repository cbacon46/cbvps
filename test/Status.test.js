// @ts-check
// The status folder, the logs, the admin page's requests, stopping a deploy, and deleting (formats.md,
// host.md H21), through its command line, against a throwaway server (FakeServer.js).
// Linux only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE, FakeServer } from './support/FakeServer.js';

const skip = process.platform === 'win32' ? 'the engine runs on Linux' : false;

/** @type {FakeServer} */
let server;
beforeEach(() => {
  server = new FakeServer();
});
afterEach(() => {
  server.remove();
});

const hooks = (/** @type {{ log: string[] }} */ run) => run.log.filter((line) => line.startsWith('hook ')).map((line) => line.split(' ')[1]);

// ---- The status folder and logs ------------------------------------------------------------------------------------

test('the status folder says what is deployed, what waits and which settings are missing, and never a value', { skip }, () => {
  const first = server.addProject('alpha', {
    env: 'SECRET=hunter2\nEMPTY=\n',
    files: { '.env.example': 'SECRET=\nEMPTY=\nMISSING=x\nPORT=3000\n#OPTIONAL=\n# PROSE=no\n' },
  });
  const second = server.commit('alpha', { 'README.md': 'v2\n' }, 'Tabs\tand more');
  server.deploy('alpha', '--auto-update', 'off');
  server.deploy('--auto');
  const snapshot = server.snapshot('alpha');
  assert.equal(snapshot.COMMIT, first);
  assert.equal(snapshot.SUBJECT, 'First commit');
  assert.equal(snapshot.RELEASE, server.current('alpha'));
  assert.equal(snapshot.WAITING, '1');
  assert.equal(snapshot.TITLE, 'The alpha');
  assert.match(snapshot.DISK_KB, /^\d+$/);
  assert.match(server.read('var/lib/cbvps/status/alpha/commits'), new RegExp(`^${second}\t[^\t]+\tTabs and more\n${first}\t`));
  assert.equal(server.read('var/lib/cbvps/status/alpha/settings'), 'EMPTY\tempty\nMISSING\tmissing\nOPTIONAL\tdefault\nSECRET\tset\n');
  for (const file of readdirSync(server.at('var/lib/cbvps/status/alpha'))) {
    assert.doesNotMatch(server.read(`var/lib/cbvps/status/alpha/${file}`), /hunter2/, file);
    assert.equal(statSync(server.at(`var/lib/cbvps/status/alpha/${file}`)).mode & 0o777, 0o644, file);
  }
});

test('every deploy has a log of its own with what the hooks printed, readable by root and the admin only', { skip }, () => {
  server.addProject('alpha', { files: { 'deploy/hooks/install': 'echo to stdout; echo to stderr >&2\n' } });
  const entry = server.history('alpha').at(-1);
  assert.match(entry?.log ?? '', /^\d{8}T\d{6}Z-\d+\.log$/);
  const path = `var/log/cbvps/alpha/${entry?.log}`;
  assert.match(server.read(path), /to stdout/);
  assert.match(server.read(path), /to stderr/);
  assert.match(server.read(path), /Deployed/);
  assert.equal(statSync(server.at(path)).mode & 0o777, 0o640);
  for (let count = 0; count < 21; count++) server.deploy('alpha', '--restart');
  assert.equal(readdirSync(server.at('var/log/cbvps/alpha')).length, 20);
  assert.equal(server.history('alpha').length, 20);
});

test('the running marker is there only while the engine works, and a killed run\'s is cleared', { skip }, () => {
  server.addProject('alpha', { files: { 'deploy/hooks/install': 'cat "$CBVPS_ROOT/var/lib/cbvps/status/alpha/running" >>"$CBVPS_TEST_LOG"\n' }, deploy: false });
  const run = server.deploy('--auto');
  assert.ok(run.log.some((line) => /^deploy\ttimer\t\d{4}-/.test(line)), run.log.join('\n'));
  assert.ok(!server.exists('var/lib/cbvps/status/alpha/running'));
  server.write('var/lib/cbvps/status/alpha/running', 'deploy\ttimer\tlong ago\n');
  server.deploy('--auto');
  assert.ok(!server.exists('var/lib/cbvps/status/alpha/running'));
});

test('the trigger is timer for --auto and hand otherwise, and nothing else is believed', { skip }, () => {
  server.addProject('alpha', { deploy: false });
  server.deploy('--auto');
  server.deployWith({ CBVPS_TRIGGER: 'evil\tthing' }, 'alpha', '--restart');
  assert.deepEqual(server.history('alpha').map((entry) => entry.trigger), ['timer', 'hand']);
});

// ---- The admin page's requests -------------------------------------------------------------------------------------

test('each request runs the engine as `deploy` would, with the trigger admin, and its file is removed', { skip }, () => {
  const admin = { CBVPS_TEST_ADMIN_ACCOUNT: server.user };
  const first = server.addProject('alpha');
  const second = server.commit('alpha', { 'README.md': 'v2\n' });
  const last = (/** @type {string} */ content) => {
    server.request('alpha', content);
    const run = server.deployWith(admin, '--requests');
    assert.equal(run.status, 0, run.output);
    assert.ok(!server.exists('var/spool/cbvps-admin/alpha'), content);
    return server.history('alpha').at(-1);
  };
  assert.deepEqual([last('deploy\n')?.trigger, server.head('alpha')], ['admin', second]);
  assert.equal(last('redeploy\n')?.action, 'redeploy');
  assert.equal(last('restart\n')?.action, 'restart');
  assert.deepEqual([last(`rollback ${first}\n`)?.action, server.head('alpha')], ['rollback', first]);
  assert.equal(last('park\n')?.action, 'park');
  last('auto-update off\n');
  assert.equal(server.snapshot('alpha').AUTO_UPDATE, 'off');
  last('auto-update on\n');
  assert.equal(server.snapshot('alpha').AUTO_UPDATE, 'on');
});

test('a request to install the security updates starts their unit and doesn\'t wait for it (H5)', { skip }, () => {
  server.request('cbvps', 'updates\n');
  const run = server.deployWith({ CBVPS_TEST_ADMIN_ACCOUNT: server.user }, '--requests');
  assert.equal(run.status, 0, run.output);
  assert.ok(run.log.includes('systemctl start --no-block cbvps-updates.service'), run.log.join('\n'));
  assert.ok(!run.log.some((line) => line.startsWith('unattended-upgrade')), 'only the unit installs them');
  assert.match(server.read('var/lib/cbvps/status/cbvps/updates'), /^\d{4}-\S+Z\trunning\t\n$/, 'the page shows it from here on');
  assert.ok(!server.exists('var/spool/cbvps-admin/cbvps'));
});

test('a request changes the default site (H42)', { skip }, () => {
  const admin = { CBVPS_TEST_ADMIN_ACCOUNT: server.user };
  server.addServerRepo();
  server.addProject('alpha');
  for (const [content, chosen] of [['default-site alpha\n', 'alpha'], ['default-site --none\n', '']]) {
    server.request('cbvps', content);
    const run = server.deployWith(admin, '--requests');
    assert.equal(run.status, 0, run.output);
    assert.equal(server.snapshot('cbvps').DEFAULT_SITE, chosen, run.output);
    assert.ok(!server.exists('var/spool/cbvps-admin/cbvps'));
  }
});

test('a bad request is dropped, logged without its content, and its file removed; nothing runs', { skip }, () => {
  const admin = { CBVPS_TEST_ADMIN_ACCOUNT: server.user };
  server.addProject('alpha');
  server.addServerRepo();
  /** @type {[string, string, string][]} */
  const cases = [
    ['alpha', 'remove\n', 'not a request'],
    ['alpha', 'deploy\ndeploy\n', 'not a request'],
    ['alpha', 'rollback main\n', 'not a request'],
    ['alpha', `rollback ${'a'.repeat(40)} --park\n`, 'not a request'],
    ['alpha', `set ${'A=b '.repeat(260)}\n`, 'too long'],
    ['alpha', 'set\n', 'not a request'],
    ['alpha', 'set MODEL=\n', 'not a request'],
    ['alpha', 'set MODEL=a  LEVEL=b\n', 'not a request'],
    ['alpha', 'set MODEL=$(id)\n', 'not a request'],
    ['alpha', 'set MODEL=--park x\n', 'not a request'],
    ['cbvps', 'set MODEL=a\n', 'not a request'],
    ['alpha', 'backup\n', 'not a request'],
    ['alpha', 'updates\n', 'not a request'],
    ['cbvps', 'updates now\n', 'not a request'],
    ['alpha', 'default-site alpha\n', 'not a request'],
    ['cbvps', 'default-site\n', 'not a request'],
    ['cbvps', 'default-site --auto\n', 'not a request'],
    ['cbvps', 'default-site alpha --none\n', 'not a request'],
    ['alpha', 'auto-update off; id\n', 'not a request'],
    ['alpha', 'deploy\0\n', 'changed while being read'],
    ['alpha', '', 'not a request'],
    ['cbvps', 'restart\n', 'not a request'],
    ['cbvps', 'park\n', 'not a request'],
    ['cbvps', `rollback ${'a'.repeat(40)}\n`, 'not a request'],
    ['nothere', 'deploy\n', 'not a project'],
  ];
  const before = server.history('alpha').length;
  for (const [name, content, why] of cases) {
    server.request(name, content);
    const run = server.deployWith(admin, '--requests');
    assert.equal(run.status, 0);
    assert.match(run.stderr, new RegExp(`Dropped the request file ${name}: .*${why}`), JSON.stringify(content));
    assert.ok(!server.exists(`var/spool/cbvps-admin/${name}`));
    assert.equal(server.history('alpha').length, before, JSON.stringify(content));
  }
});

test('a request that is a link, or not the admin account\'s, is dropped without being followed', { skip }, () => {
  server.addProject('alpha');
  const admin = { CBVPS_TEST_ADMIN_ACCOUNT: server.user };
  mkdirSync(server.at('var/spool/cbvps-admin'), { recursive: true });
  server.write('secret', 'deploy\n');
  symlinkSync(server.at('secret'), server.at('var/spool/cbvps-admin/alpha'));
  assert.match(server.deployWith(admin, '--requests').stderr, /not a regular file/);
  assert.ok(server.exists('secret'));
  server.request('alpha', 'deploy\n');
  assert.match(server.deployWith({ CBVPS_TEST_ADMIN_ACCOUNT: 'someone' }, '--requests').stderr, /not owned by someone/);
  mkdirSync(server.at('var/spool/cbvps-admin/alpha/sub'), { recursive: true });
  server.deployWith(admin, '--requests');
  assert.ok(!server.exists('var/spool/cbvps-admin/alpha'), 'a folder goes too');
  server.write('var/spool/cbvps-admin/a\nb', 'deploy\n');
  assert.equal(server.deployWith(admin, '--requests').status, 0);
  assert.ok(!server.exists('var/spool/cbvps-admin/a\nb'), 'and a name that is made to get in the way of the rest');
});

// ---- The lock, signals and time ------------------------------------------------------------------------------------

test('the timer leaves quietly when another deploy holds the lock', { skip }, () => {
  server.addProject('alpha');
  server.commit('alpha', { 'README.md': 'v2\n' });
  server.lockBusy();
  const run = server.deploy('--auto');
  assert.equal(run.status, 0);
  assert.equal(run.output, '');
});

/**
 * Runs a deploy and signals it once its hook has started.
 * @param {string[]} args @param {NodeJS.Signals[]} signals
 * @returns {Promise<{ status: number | null, output: string }>}
 */
function interrupted(args, signals) {
  const started = join(server.state, 'hook-started');
  rmSync(started, { force: true });
  const child = spawn('bash', [ENGINE, ...args], { env: server.env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve) => {
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    const poll = setInterval(() => {
      if (!existsSync(started)) return;
      clearInterval(poll);
      signals.forEach((signal, index) => setTimeout(() => child.kill(signal), index * 100));
    }, 20);
    child.on('close', (status) => {
      clearInterval(poll);
      resolve({ status, output });
    });
  });
}

const SLOW_HOOK = 'touch "$CBVPS_TEST_STATE/hook-started"\nexec /bin/sleep 20\n';

test('a deploy that is stopped partway is a failure, and what ran keeps running', { skip }, async () => {
  /** @type {NodeJS.Signals[][]} */
  const ways = [['SIGTERM'], ['SIGINT'], ['SIGTERM', 'SIGINT']];
  const first = server.addProject('alpha');
  let count = 0;
  for (const signals of ways) {
    const commit = server.commit('alpha', { 'deploy/hooks/install': SLOW_HOOK, count: `${++count}` });
    const started = Date.now();
    const { status, output } = await interrupted(['alpha'], signals);
    assert.ok(Date.now() - started < 10_000);
    assert.notEqual(status, 0);
    assert.equal(server.head('alpha'), first, output);
    assert.equal(server.releases('alpha').length, 1);
    const last = server.history('alpha').at(-1);
    assert.deepEqual([last?.result, last?.step, last?.to], ['failed', 'install', commit]);
    assert.match(server.read(`var/log/cbvps/alpha/${last?.log}`), /Nothing changed/, 'the log has the end too');
  }
});

test('a deploy that is stopped while it waits for health goes back', { skip }, async () => {
  const first = server.addProject('alpha');
  server.commit('alpha', { 'README.md': 'v2\n' });
  writeFileSync(join(server.bin, 'curl'), `#!/bin/sh
if readlink "$CBVPS_ROOT/srv/alpha/current" | grep -q ${first}; then printf 200; exit; fi
touch "$CBVPS_TEST_STATE/hook-started"; /bin/sleep 0.3; printf 000
`);
  const { output } = await interrupted(['alpha'], ['SIGTERM']);
  assert.equal(server.head('alpha'), first, output);
  assert.equal(server.history('alpha').at(-1)?.note, 'rolled-back');
});

test('a hook that takes too long is stopped, and the deploy fails', { skip }, () => {
  const first = server.addProject('alpha');
  server.commit('alpha', { 'deploy/hooks/test': 'exec /bin/sleep 20\n' });
  const run = server.deployWith({ CBVPS_TEST_HOOK_TIMEOUT: '1' }, 'alpha');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /took longer than 1 seconds/);
  assert.equal(server.head('alpha'), first);
});

test('something a hook leaves running holds up neither this deploy nor the next', { skip }, async () => {
  server.realLock();
  server.addProject('alpha', { files: { 'deploy/hooks/install': '/bin/sleep 15 &\n' }, deploy: false });
  const started = Date.now();
  // The hook's child keeps the output open, so none of it is read.
  const run = (/** @type {string[]} */ ...args) => new Promise((resolve) => {
    spawn('bash', [ENGINE, ...args], { env: server.env, stdio: 'ignore' }).on('exit', resolve);
  });
  assert.equal(await run('alpha'), 0);
  assert.equal(await run('alpha', '--restart'), 0);
  assert.ok(Date.now() - started < 12_000);
});

test('fetching is given up on after a while, and never asks for a password', () => {
  const script = readFileSync(join(ENGINE, '..', 'lib', 'project.sh'), 'utf8');
  assert.match(script, /as_account_for "\$FETCH_TIMEOUT" env [^\n]*GIT_TERMINAL_PROMPT=0 git [^\n]* fetch/);
});

// ---- Deleting ------------------------------------------------------------------------------------------------------

test('the engine may delete only what is cbvps\'s own', { skip }, () => {
  // Asks may_remove, which only decides: no test hands a path outside the fake server to anything that deletes.
  const script = join(server.base, 'ask.sh');
  const lib = join(ENGINE, '..', 'lib');
  writeFileSync(script, `NAME=$1 ROOT=$2\n. "${lib}/remove.sh"\nshift 2\nfor path; do if may_remove "$path"; then echo yes; else echo no; fi; done\n`);
  const ask = (/** @type {string} */ name, /** @type {string} */ root, /** @type {string[]} */ paths) =>
    server.runScript(script, [name, root, ...paths]).stdout.trim().split('\n');
  const yes = ['/srv/alpha', '/etc/alpha', '/var/lib/alpha', '/srv/alpha/releases/x', '/etc/systemd/system/alpha.service',
    '/etc/caddy/sites/alpha.caddy', '/var/lib/cbvps/state/alpha', '/var/lib/cbvps/state/alpha/hold', '/var/lib/cbvps/landing',
    '/etc/alpha/add-site', '/etc/cbvps/projects/alpha.conf', '/var/spool/cbvps-admin/x', '/usr/local/bin/deploy'];
  const no = ['', '/', '/etc', '/srv', '/srv/', '/var', '/var/lib', '/srv/beta', '/etc/beta', '/srv/cbvps', '/srv/cbvps/.git', '/etc/cbvps',
    '/etc/cbvps/host.conf', '/etc/passwd', '/etc/caddy', '/etc/caddy/sites', '/etc/systemd/system', '/var/lib/cbvps', '/var/lib/cbvps/state',
    '/srv/alpha/../beta', '/srv/alpha/..', '/srv/./alpha', '/srv//alpha', '/srv/alpha/', '/usr/bin/env', '/usr/local/bin', '/root', '/root/x', '/home/me',
    'srv/alpha', '/tmp', '/tmp/other', '/tmp/cbvps.a/b', '/srv/alpha/x\ny'];
  for (const root of ['', server.root]) {
    assert.deepEqual(ask('alpha', root, yes.map((path) => root + path)), yes.map(() => 'yes'), `root "${root}"`);
    const answers = ask('alpha', root, no.map((path) => root + path));
    no.forEach((path, index) => assert.equal(answers[index], 'no', `${root}${path}`));
  }
  assert.deepEqual(ask('', '', ['/srv/', '/srv/alpha']), ['no', 'no'], 'no project');
  assert.deepEqual(ask('cbvps', '', ['/srv/cbvps', '/etc/cbvps', '/var/lib/cbvps']), ['no', 'no', 'no']);
  assert.deepEqual(ask('alpha', server.root, ['/srv/alpha']), ['no'], 'outside the fake server');
});

test('nothing in the engine deletes except through remove_path', () => {
  const engine = join(ENGINE, '..');
  for (const file of ['deploy.sh', 'add-site', 'cbvps', ...readdirSync(join(engine, 'lib')).filter((name) => name !== 'remove.sh').map((name) => `lib/${name}`)]) {
    const code = readFileSync(join(engine, file), 'utf8').split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
    assert.doesNotMatch(code, /(^|[;&|(]|\bdo|\bthen|\belse)\s*(rm|rmdir|unlink) /m, file);
  }
});
