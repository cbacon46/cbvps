// @ts-check
// What a project may say in app.conf, and what `deploy` does by hand (host.md H15, H18, H23, H33),
// through its command line, against a throwaway server (FakeServer.js).
// Linux only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, symlinkSync, writeFileSync } from 'node:fs';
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

const short = (/** @type {string} */ commit) => commit.slice(0, 7);
const hooks = (/** @type {{ log: string[] }} */ run) => run.log.filter((line) => line.startsWith('hook ')).map((line) => line.split(' ')[1]);
/** The default app.conf with more lines. @param {string} name @param {string} lines */
const appConf = (name, lines) => `NAME=${name}\nSTART=node server.js\n${lines}`;

// ---- What a project may say ----------------------------------------------------------------------------------------

test('a commit that can\'t be deployed is refused before anything is built', { skip }, () => {
  /** @type {[string, Record<string, string | null>, RegExp][]} */
  const cases = [
    ['another project\'s name', { 'deploy/app.conf': appConf('beta', '') }, /says NAME=beta, but the project is alpha/],
    ['a key that isn\'t a setting', { 'deploy/app.conf': appConf('alpha', 'PORT=80\n') }, /PORT isn't a setting/],
    ['a line that isn\'t KEY=value', { 'deploy/app.conf': appConf('alpha', 'hello\n') }, /isn't a KEY=value line/],
    ['a second command in START', { 'deploy/app.conf': 'NAME=alpha\nSTART=node a.js; id\n' }, /START can't be/],
    ['a systemd specifier in START', { 'deploy/app.conf': 'NAME=alpha\nSTART=node %h/a.js\n' }, /START can't be/],
    ['a variable in START', { 'deploy/app.conf': 'NAME=alpha\nSTART=node $HOME/a.js\n' }, /START can't be/],
    ['Caddy syntax in CSP', { 'deploy/app.conf': 'NAME=alpha\nCSP=x" }\n' }, /CSP can't be/],
    ['a public folder outside the release', { 'deploy/app.conf': 'NAME=alpha\nPUBLIC=../../etc\n' }, /PUBLIC can't be/],
    ['choices for a setting that is the server\'s', { 'deploy/app.conf': appConf('alpha', 'CHOICES_PORT=80 81\n') }, /CHOICES_PORT doesn't name a setting/],
    ['choices for something that isn\'t a setting', { 'deploy/app.conf': appConf('alpha', 'CHOICES_=a\n') }, /CHOICES_ doesn't name a setting/],
    ['a choice a shell would read', { 'deploy/app.conf': appConf('alpha', 'CHOICES_MODEL=a $(id)\n') }, /CHOICES_MODEL can't be/],
    ['a setting without a choice', { 'deploy/app.conf': appConf('alpha', 'CHOICES_MODEL=\n') }, /CHOICES_MODEL can't be/],
    ['a job with no schedule', { 'deploy/app.conf': appConf('alpha', 'JOB_CLEAN=node a.js\n') }, /must be <calendar time> \| <command>/],
    ['a job at a time systemd doesn\'t know', { 'deploy/app.conf': appConf('alpha', 'JOB_CLEAN=nonsense | node a.js\n') }, /isn't a systemd calendar time/],
    ['a Node this server doesn\'t have', { 'package.json': '{"engines":{"node":">=99"}}' }, /needs Node >=99/],
    ['a Node range it doesn\'t understand', { 'package.json': '{"engines":{"node":"^20"}}' }, /understands only >=MAJOR/],
    ['a private project without a password', { 'deploy/app.conf': appConf('alpha', 'PRIVATE=yes\n') }, /has no password on this server/],
  ];
  const first = server.addProject('alpha');
  for (const [name, files, why] of cases) {
    server.commit('alpha', { 'package.json': '{}', 'deploy/app.conf': appConf('alpha', ''), ...files }, name);
    const run = server.deploy('alpha');
    assert.equal(run.status, 1, `${name}: ${run.output}`);
    assert.match(run.stderr, why, name);
    assert.deepEqual(hooks(run), [], name);
    assert.equal(server.head('alpha'), first, name);
  }
});

test('a control character or a carriage return in app.conf can\'t reach a unit', { skip }, () => {
  server.addProject('alpha', { files: { 'deploy/app.conf': 'NAME=alpha\r\nTITLE=Alpha\r\nSTART=node server.js\r\n' } });
  assert.doesNotMatch(server.read('etc/systemd/system/alpha.service'), /\r/);
  server.commit('alpha', { 'deploy/app.conf': 'NAME=alpha\nTITLE=a\u001b[31m\nSTART=node server.js\n' });
  assert.match(server.deploy('alpha').stderr, /control character/);
});

test('without deploy/app.conf nothing is deployed; the timer says so in the status, and not every minute', { skip }, () => {
  server.addProject('alpha', { files: { 'deploy/app.conf': null }, deploy: false });
  const run = server.deploy('--auto');
  assert.doesNotMatch(run.output, /app\.conf/);
  assert.match(server.snapshot('alpha').NEEDS, /has no deploy\/app\.conf/);
  assert.match(server.deploy().stdout, /^alpha +not deployed yet\n +can't deploy: .*has no deploy\/app\.conf/m);
  assert.match(server.deploy('alpha').stderr, /has no deploy\/app\.conf/);
});

test('a PORT in the env file that differs from the server\'s is refused', { skip }, () => {
  server.addProject('alpha', { env: 'PORT=9999\n', deploy: false });
  assert.match(server.deploy('alpha').stderr, /says PORT=9999, but the server gives alpha port 3101/);
});

test('jobs become timers, and go when a commit drops them', { skip }, () => {
  server.addProject('alpha', { files: { 'deploy/app.conf': appConf('alpha', 'JOB_CLEAN_UP=*-*-* 03:00:00 | node scripts/Clean.js --all\n') } });
  assert.match(server.read('etc/systemd/system/alpha.job-clean-up.timer'), /^OnCalendar=\*-\*-\* 03:00:00$/m);
  const job = server.read('etc/systemd/system/alpha.job-clean-up.service');
  assert.match(job, /^ExecStart=\/usr\/bin\/env -- node scripts\/Clean\.js --all$/m);
  assert.match(job, /^User=alpha$/m);
  assert.deepEqual(server.read('var/lib/cbvps/status/alpha/units').trim().split('\n'), ['alpha.service', 'alpha.job-clean-up.service', 'alpha.job-clean-up.timer']);

  server.commit('alpha', { 'deploy/app.conf': appConf('alpha', '') });
  const run = server.deploy('alpha');
  assert.ok(!server.exists('etc/systemd/system/alpha.job-clean-up.timer'));
  assert.ok(run.log.includes('systemctl disable --now --quiet alpha.job-clean-up.timer'));
});

test('a static project is served from its release, with no service', { skip }, () => {
  server.addProject('page', { static: true });
  assert.ok(!server.exists('etc/systemd/system/page.service'));
  assert.match(server.read('etc/caddy/sites/page.caddy'), /root \* \/srv\/page\/current\/public/);
  assert.equal(server.snapshot('page').STATIC, '1');
  server.commit('page', { 'public/index.html': 'v2' });
  const run = server.deploy('page');
  assert.ok(!run.log.some((line) => line.startsWith('curl ') || line.includes('restart page')));
  assert.equal(server.read('srv/page/current/public/index.html'), 'v2');
});

test('a static project can\'t publish the rest of the server through a link', { skip }, () => {
  const first = server.addProject('page', { static: true });
  symlinkSync('/etc', join(server.base, 'work', 'page', 'public', 'etc'));
  server.commit('page', {});
  assert.match(server.deploy('page').stderr, /etc in public is a link that leads out of it/);
  assert.equal(server.head('page'), first);
});

test('a project\'s own host names, and a password on its site', { skip }, () => {
  server.addProject('alpha', {
    settings: { HOSTS: 'shop.org www.shop.org', PRIVATE_USER: 'me', PRIVATE_HASH: '$2a$14$abc.def/G' },
    files: { 'deploy/app.conf': appConf('alpha', 'PRIVATE=yes\n') },
  });
  const site = server.read('etc/caddy/sites/alpha.caddy');
  assert.match(site, /^shop\.org \{\n\timport common\n\timport private me \$2a\$14\$abc\.def\/G\n/m);
  assert.match(site, /^www\.shop\.org \{\n\timport common\n\tredir https:\/\/shop\.org\{uri\} permanent\n\}/m);
  assert.equal(server.snapshot('alpha').PRIVATE, '1');
  assert.equal(server.snapshot('alpha').SITE, 'shop.org');
  assert.doesNotMatch(server.read('var/lib/cbvps/status/alpha/snapshot'), /\$2a/);
});

// ---- By hand -------------------------------------------------------------------------------------------------------

test('a rollback uses the release already built, and holds automatic deploys until a deploy with no commit', { skip }, () => {
  const first = server.addProject('alpha');
  const release = server.current('alpha');
  const second = server.commit('alpha', { 'README.md': 'v2\n' });
  server.deploy('alpha');

  const rollback = server.deploy('alpha', short(first));
  assert.equal(rollback.status, 0, rollback.output);
  assert.equal(server.current('alpha'), release, 'the same folder');
  assert.deepEqual(hooks(rollback), ['backup'], 'not installed or tested again');
  assert.equal(server.snapshot('alpha').HOLD, first);
  assert.equal(server.history('alpha').at(-1)?.action, 'rollback');

  server.commit('alpha', { 'README.md': 'v3\n' });
  server.deploy('--auto');
  assert.equal(server.head('alpha'), first, 'still on hold');
  assert.equal(server.snapshot('alpha').WAITING, '2');

  server.deploy('alpha');
  assert.notEqual(server.head('alpha'), second);
  assert.equal(server.snapshot('alpha').HOLD, '');
});

test('a rollback to a commit whose release is gone builds it again', { skip }, () => {
  const first = server.addProject('alpha', { deploy: false });
  server.commit('alpha', { 'README.md': 'v2\n' });
  server.deploy('alpha');
  const run = server.deploy('alpha', first);
  assert.deepEqual(hooks(run), ['install', 'test', 'backup']);
  assert.equal(server.head('alpha'), first);
});

test('a rollback that isn\'t healthy returns to what was running, without a hold', { skip }, () => {
  const first = server.addProject('alpha');
  const second = server.commit('alpha', { 'README.md': 'v2\n' });
  server.deploy('alpha');
  server.healthFailsFor(first);
  assert.equal(server.deploy('alpha', first).status, 1);
  assert.equal(server.head('alpha'), second);
  assert.equal(server.snapshot('alpha').HOLD, '');
  assert.ok(server.releases('alpha').some((release) => release.startsWith(first)), 'its release stays');
});

test('auto update off: the timer shows what waits and deploys nothing; a deploy by hand leaves it off', { skip }, () => {
  const first = server.addProject('alpha');
  assert.equal(server.deploy('alpha', '--auto-update', 'off').status, 0);
  const second = server.commit('alpha', { 'README.md': 'v2\n' });
  const run = server.deploy('--auto');
  assert.deepEqual(hooks(run), []);
  assert.equal(server.head('alpha'), first);
  assert.equal(server.snapshot('alpha').AUTO_UPDATE, 'off');
  assert.equal(server.snapshot('alpha').WAITING, '1');
  assert.match(server.deploy().stdout, /auto update is off/);

  server.deploy('alpha');
  assert.equal(server.head('alpha'), second);
  server.commit('alpha', { 'README.md': 'v3\n' });
  server.deploy('--auto');
  assert.equal(server.head('alpha'), second, 'still off');

  server.deploy('alpha', '--auto-update', 'on');
  server.deploy('--auto');
  assert.notEqual(server.head('alpha'), second);
  assert.equal(server.deploy('alpha', '--auto-update', 'maybe').status, 1);
});

test('on a production server auto update is off until it is turned on', { skip }, () => {
  server.hostConf({ ENVIRONMENT: 'production', BACKUP_TARGET: '/backups', ALERT_URL: 'https://alerts.example.org/x' });
  const first = server.addProject('alpha');
  server.commit('alpha', { 'README.md': 'v2\n' });
  server.deploy('--auto');
  assert.equal(server.head('alpha'), first);
});

test('--restart restarts the service and checks it, and nothing else', { skip }, () => {
  const first = server.addProject('alpha');
  const run = server.deploy('alpha', '--restart');
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.log.filter((line) => /^(systemctl|curl|hook)/.test(line)), ['systemctl reset-failed --quiet alpha.service', 'systemctl restart alpha.service', 'curl http://127.0.0.1:3101/healthz', 'systemctl is-active --quiet alpha.service']);
  assert.equal(server.history('alpha').at(-1)?.action, 'restart');
  server.healthFails(true);
  assert.equal(server.deploy('alpha', '--restart').status, 1);
  assert.equal(server.head('alpha'), first);
  server.addProject('page', { port: 3102, static: true });
  assert.match(server.deploy('page', '--restart').stderr, /is static/);
});

test('--set changes a setting to a choice app.conf lists, restarts, and touches nothing else in the env file (H41)', { skip }, () => {
  const env = '# mine\nSECRET=hunter2\nMODEL="small"\n\n# the end\nMODEL=other\n';
  const conf = appConf('alpha', 'CHOICES_MODEL=small  large\nCHOICES_LEVEL=low high\nMEMORY=1G\n');
  const settings = () => server.read('var/lib/cbvps/status/alpha/settings');
  server.addProject('alpha', { env, files: { 'deploy/app.conf': conf, '.env.example': 'SECRET=\n#MODEL=\n' } });
  assert.equal(settings(), 'LEVEL\tdefault\t\tlow high\nMODEL\tset\t\tsmall large\nSECRET\tset\n', 'what isn\'t a choice isn\'t said');

  const run = server.deploy('alpha', '--set', 'MODEL=large', 'LEVEL=high');
  assert.equal(run.status, 0, run.output);
  assert.equal(server.read('etc/alpha/env'), '# mine\nSECRET=hunter2\nMODEL=large\n\n# the end\nLEVEL=high\n');
  assert.ok(run.log.includes('systemctl restart alpha.service'), run.log.join('\n'));
  assert.deepEqual(hooks(run), []);
  assert.deepEqual([server.history('alpha').at(-1)?.action, server.history('alpha').at(-1)?.result], ['settings', 'ok']);
  assert.equal(settings(), 'LEVEL\tset\thigh\tlow high\nMODEL\tset\tlarge\tsmall large\nSECRET\tset\n');
  assert.ok(!server.exists('etc/alpha/env.new'));

  const before = server.read('etc/alpha/env');
  const count = server.history('alpha').length;
  for (const change of ['MODEL=huge', 'SECRET=hunter3', 'PORT=80', 'MODEL=small large', 'MODEL', 'MODEL=large\nSECRET=x', 'model=small']) {
    const refused = server.deploy('alpha', '--set', 'LEVEL=low', change);
    assert.equal(refused.status, 1, change);
    assert.match(refused.stderr, /isn't a choice/);
    assert.doesNotMatch(refused.output, /hunter3|huge/, 'what was typed isn\'t repeated');
  }
  assert.equal(server.deploy('alpha', '--set').status, 1);
  assert.equal(server.read('etc/alpha/env'), before);
  assert.equal(server.history('alpha').length, count);
});

test('settings the app isn\'t healthy with are put back; a parked project\'s aren\'t changed, a static one restarts nothing', { skip }, () => {
  const files = { 'deploy/app.conf': appConf('alpha', 'CHOICES_MODEL=small large\n') };
  server.addProject('alpha', { env: 'MODEL=small\n\n', files });
  server.healthFails(true);
  const run = server.deploy('alpha', '--set', 'MODEL=large');
  assert.equal(run.status, 1);
  assert.equal(server.read('etc/alpha/env'), 'MODEL=small\n\n');
  assert.equal(run.log.filter((line) => line === 'systemctl restart alpha.service').length, 2, 'once with each');
  const last = server.history('alpha').at(-1);
  assert.deepEqual([last?.action, last?.result, last?.step, last?.note], ['settings', 'failed', 'health', 'rolled-back']);
  server.healthFails(false);
  server.deploy('alpha', '--park');
  assert.match(server.deploy('alpha', '--set', 'MODEL=large').stderr, /is parked/);
  assert.equal(server.read('etc/alpha/env'), 'MODEL=small\n\n');

  server.addProject('page', { port: 3102, env: '', static: true, files: { 'deploy/app.conf': 'NAME=page\nCHOICES_MODEL=small large\n' } });
  const still = server.deploy('page', '--set', 'MODEL=large');
  assert.equal(still.status, 0, still.output);
  assert.equal(server.read('etc/page/env'), 'MODEL=large\n');
  assert.ok(!still.log.some((line) => line.startsWith('systemctl restart')));
});

test('--current builds the same commit again without fetching, and keeps the hold', { skip }, () => {
  const first = server.addProject('alpha');
  const release = server.current('alpha');
  server.commit('alpha', { 'README.md': 'v2\n' });
  server.deploy('alpha');
  server.deploy('alpha', first);
  // An address nothing answers at: a fetch would fail.
  server.write('etc/cbvps/projects/alpha.conf', 'REPO=/nowhere/at/all.git\nBRANCH=master\nPORT=3101\n');
  const run = server.deploy('alpha', '--current');
  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('alpha'), first);
  assert.notEqual(server.current('alpha'), release);
  assert.deepEqual(hooks(run), ['install', 'test', 'backup']);
  assert.equal(server.snapshot('alpha').HOLD, first);
  assert.equal(server.history('alpha').at(-1)?.action, 'redeploy');
});

test('parking takes the project\'s files off the server, and a deploy by hand brings it back', { skip }, () => {
  const first = server.addProject('alpha');
  const run = server.deploy('alpha', '--park');
  assert.equal(run.status, 0, run.output);
  assert.ok(run.log.includes('systemctl disable --now --quiet alpha.service'));
  assert.ok(!server.exists('etc/caddy/sites/alpha.caddy'));
  assert.ok(server.exists('srv/alpha/current/server.js') && server.exists('etc/alpha/env'));
  assert.match(server.snapshot('alpha').PARKED, /^\d{4}-/);

  server.commit('alpha', { 'tests-fail': '' });
  server.deploy('--auto');
  assert.equal(server.head('alpha'), first, 'the timer leaves it alone');
  assert.equal(server.deploy('alpha').status, 1);
  assert.match(server.snapshot('alpha').PARKED, /^\d{4}-/, 'a failed deploy leaves it parked');

  server.commit('alpha', { 'tests-fail': null });
  assert.equal(server.deploy('alpha').status, 0);
  assert.ok(server.exists('etc/systemd/system/alpha.service'));
  assert.equal(server.snapshot('alpha').PARKED, '');
});

test('removing a project asks for its name, keeps a final copy, and takes everything else away', { skip }, () => {
  server.addProject('alpha');
  server.addProject('beta', { port: 3102 });
  server.addAccount('alpha');
  server.write('var/lib/alpha/data.db', 'data');
  assert.equal(server.runScript(ENGINE, ['alpha', '--remove'], { input: 'beta\n' }).status, 1);
  assert.ok(server.exists('srv/alpha'));

  const run = server.runScript(ENGINE, ['alpha', '--remove'], { input: 'alpha\n' });
  assert.equal(run.status, 0, run.output);
  for (const path of ['srv/alpha', 'etc/alpha', 'var/lib/alpha', 'var/cache/cbvps/alpha', 'var/lib/cbvps/state/alpha', 'var/lib/cbvps/status/alpha',
    'etc/cbvps/projects/alpha.conf', 'etc/systemd/system/alpha.service', 'etc/caddy/sites/alpha.caddy']) {
    assert.ok(!server.exists(path), path);
  }
  const [final] = readdirSync(server.at('root'));
  assert.equal(server.read(`root/${final}/data/data.db`), 'data');
  assert.match(server.read(`root/${final}/env`), /GREETING/);
  assert.ok(run.log.includes('userdel alpha'));
  assert.equal(server.read('etc/cbvps/sites'), 'beta\n');
  assert.ok(server.exists('srv/beta/current/server.js'));
});

test('removing stops the app before the final copy, and a copy that fails removes nothing', { skip }, () => {
  server.addProject('alpha');
  server.write('var/lib/alpha/data.db', 'data');
  writeFileSync(join(server.bin, 'cp'), '#!/bin/sh\ncase "$*" in *-final-*) exit 1 ;; esac\nexec /bin/cp "$@"\n', { mode: 0o755 });
  const run = server.runScript(ENGINE, ['alpha', '--remove'], { input: 'alpha\n' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /nothing was removed/);
  assert.ok(server.exists('srv/alpha/current') && server.exists('etc/caddy/sites/alpha.caddy'));
  const [stop, start] = ['systemctl stop alpha.service', 'systemctl start alpha.service'].map((line) => run.log.indexOf(line));
  assert.ok(stop >= 0 && start > stop, run.log.join('\n'));
});

test('parking while the Caddy config is broken leaves the project up', { skip }, () => {
  server.addProject('alpha');
  server.write('etc/caddy/sites/other.caddy', 'invalid-directive\n');
  const run = server.deploy('alpha', '--park');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /still there, as it was/);
  assert.ok(server.exists('etc/systemd/system/alpha.service') && server.exists('etc/caddy/sites/alpha.caddy'));
  assert.ok(run.log.includes('systemctl restart alpha.service'), 'taking its files away had stopped it');
  assert.equal(server.snapshot('alpha').PARKED, '');
});

test('two projects can\'t have one port', { skip }, () => {
  server.addProject('alpha');
  server.addProject('beta', { deploy: false });
  assert.match(server.deploy('beta').stderr, /both say PORT=3101/);
});

test('`deploy` lists the projects; an unknown name or option is refused', { skip }, () => {
  server.addProject('alpha');
  const list = server.deploy();
  assert.match(list.stdout, /^alpha +[0-9a-f]{7,} First commit\n +last: deploy ok/m);
  assert.match(server.deploy('nothere').stderr, /nothere isn't a project on this server\. Projects: alpha/);
  assert.match(server.deploy('alpha', '--what').stderr, /^Usage/);
  assert.match(server.deploy('--auto-project', 'alpha').stderr, /^Usage/, 'internal commands need the lock');
});

