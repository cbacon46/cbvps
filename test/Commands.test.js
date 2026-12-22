// @ts-check
// The commands typed on the server: add-site (host.md H19), cbvps (H18), and backups (H36), against a throwaway server
// (FakeServer.js). Linux only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAKE_GITHUB, FakeServer } from './support/FakeServer.js';

const skip = process.platform === 'win32' ? 'the commands run on Linux' : false;

/** @type {FakeServer} */
let server;
beforeEach(() => {
  server = new FakeServer();
  server.installEngine();
});
afterEach(() => {
  server.remove();
});

/** Runs an installed command with lines typed at its questions. @param {string} name @param {string[]} args @param {string} [input] */
const command = (name, args, input = '') => server.runScript(server.at(`usr/local/bin/${name}`), args, { input });
const url = (/** @type {string} */ name) => `${FAKE_GITHUB}${name}.git`;

// ---- add-site ------------------------------------------------------------------------------------------------------

test('add-site makes the account, key, settings and folders, and deploys', { skip }, () => {
  server.addOrigin('shop', { files: { '.env.example': 'PORT=1\nSECRET=\n' } });
  const run = command('add-site', ['shop', url('shop')], '\n');
  assert.equal(run.status, 0, run.output);
  assert.ok(run.log.includes('useradd --system --user-group --home-dir /srv/shop --no-create-home --shell /usr/sbin/nologin shop'));
  assert.ok(run.log.some((line) => line.startsWith('ssh-keyscan -q -t ed25519 github.test')));
  assert.equal(server.read('etc/cbvps/projects/shop.conf'), `REPO=${url('shop')}\nBRANCH=master\nPORT=3001\n`);
  assert.equal(statSync(server.at('etc/cbvps/projects/shop.conf')).mode & 0o777, 0o600);
  assert.equal(statSync(server.at('etc/shop/env')).mode & 0o777, 0o640);
  assert.equal(server.head('shop').length, 40);
  assert.equal(server.read('etc/cbvps/sites'), 'shop\n');
  assert.match(run.stdout, /settings this server doesn't have: SECRET\n/);
  assert.match(run.stdout, /shop\.example\.org  A /);
  assert.ok(!server.exists('etc/shop/add-site'));
});

test('add-site takes the next free port: past the other projects\', v1 projects\', and what listens', { skip }, () => {
  server.addProject('alpha', { port: 3001 });
  server.write('srv/old/deploy/site.conf', 'NAME=old\nPORT=3002\n');
  server.write('etc/cbvps/sites', 'alpha\nold\n');
  writeFileSync(join(server.state, 'listening'), '22\n3003\n');
  server.addOrigin('shop');
  const run = command('add-site', ['shop', url('shop')]);
  assert.match(server.read('etc/cbvps/projects/shop.conf'), /^PORT=3004$/m, run.output);
});

test('add-site follows the branch it is given, and `production` on a production server', { skip }, () => {
  server.addOrigin('shop');
  const work = join(server.base, 'work', 'shop');
  assert.match(command('add-site', ['shop', url('shop'), 'next']).stderr, /has no branch next yet/);
  server.git(work, 'push', '-q', 'origin', 'master:next');
  assert.equal(command('add-site', ['shop', url('shop'), 'next']).status, 0);
  assert.match(server.read('etc/cbvps/projects/shop.conf'), /^BRANCH=next$/m);

  server.hostConf({ ENVIRONMENT: 'production', BACKUP_TARGET: '/b', ALERT_URL: 'https://a.example.org/' });
  server.addOrigin('live');
  assert.match(command('add-site', ['live', url('live')]).stderr, /has no branch production yet/);
});

test('add-site that stops before the key is accepted carries on when run again', { skip }, () => {
  // Not on the fake GitHub yet: it can't be read, as before the key is added.
  const first = command('add-site', ['shop', url('shop')]);
  assert.equal(first.status, 1);
  assert.match(first.stdout, /ssh-ed25519 AAAASTANDIN/);
  assert.match(first.stderr, /carries on from here/);
  assert.match(command('add-site', ['shop', url('other')]).stderr, /was started with other arguments/);
  server.addOrigin('shop');
  const key = server.read('etc/shop/deploy_key');
  const second = command('add-site', ['shop', url('shop')]);
  assert.equal(second.status, 0, second.output);
  assert.match(second.stdout, /Carrying on with shop/);
  assert.equal(server.read('etc/shop/deploy_key'), key);
});

test('add-site makes no key for a public https repo or a folder', { skip }, () => {
  server.addOrigin('shop');
  const run = command('add-site', ['shop', join(server.base, 'origins', 'shop.git')]);
  assert.equal(run.status, 0, run.output);
  assert.ok(!server.exists('etc/shop/deploy_key'));
});

test('add-site refuses names, addresses and branches it can\'t use, and what is taken', { skip }, () => {
  server.addProject('alpha');
  server.write('etc/systemd/system/taken.service', '');
  /** @type {[string[], RegExp][]} */
  const cases = [
    [[], /^Usage/], [['shop'], /^Usage/], [['shop', 'a', 'b', 'c'], /^Usage/],
    ...['Shop', '1shop', 'cbvps', 'cbvps-x', 'admin', 'www', 'server', 'a'.repeat(32), '../x']
      .map((name) => /** @type {[string[], RegExp]} */ ([[name, url('x')], /can't be a project name/])),
    ...['--upload-pack=id', 'ext::sh -c id', 'http://x.org/a.git', 'https://me:pw@x.org/a.git', 'git@x.org:a b']
      .map((address) => /** @type {[string[], RegExp]} */ ([['shop', address], /isn't a git address/])),
    [['shop', url('x'), '--force'], /can't be a branch name/], [['shop', url('x'), 'a..b'], /can't be a branch name/],
    [['alpha', url('x')], /already a project/], [['taken', url('x')], /taken\.service already exists/],
  ];
  for (const [args, why] of cases) {
    const run = command('add-site', args);
    assert.equal(run.status, 1, args.join(' '));
    assert.match(run.stderr, why, args.join(' '));
    assert.ok(!run.log.some((line) => line.startsWith('useradd')), args.join(' '));
  }
  server.write('etc/cbvps/setup-version', '1\n');
  assert.match(command('add-site', ['shop', url('x')]).stderr, /Run sudo cbvps-setup first/);
});

// ---- cbvps ---------------------------------------------------------------------------------------------------------

test('cbvps passes its commands on to the engine', { skip }, () => {
  const first = server.addProject('alpha');
  assert.match(command('cbvps', []).stdout, /^alpha /m);
  assert.equal(command('cbvps', ['auto-update', 'alpha', 'off']).status, 0);
  assert.equal(server.snapshot('alpha').AUTO_UPDATE, 'off');
  assert.equal(command('cbvps', ['restart', 'alpha']).status, 0);
  assert.equal(command('cbvps', ['park', 'alpha']).status, 0);
  assert.equal(command('cbvps', ['deploy', 'alpha']).status, 0);
  assert.equal(server.head('alpha'), first);
  assert.deepEqual(server.history('alpha').map((entry) => entry.action), ['deploy', 'restart', 'park', 'deploy']);
  const wrong = command('cbvps', ['launch']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /no `cbvps launch`[\s\S]*cbvps status/);
  assert.match(command('cbvps', ['help']).stdout, /cbvps restore/);
});

test('cbvps settings changes a project\'s settings on the server, and refuses a bad value', { skip }, () => {
  server.addProject('alpha');
  assert.match(command('cbvps', ['settings', 'alpha']).stdout, /^Hosts +alpha\.example\.org$/m);
  assert.equal(command('cbvps', ['settings', 'alpha', '--hosts', 'shop.org www.shop.org', '--password', 'me']).status, 0);
  assert.equal(command('cbvps', ['deploy', 'alpha']).status, 0);
  assert.match(server.read('etc/caddy/sites/alpha.caddy'), /^shop\.org \{\n\timport common\n\timport private me \$2a\$14\$standin\.hash$/m);
  const conf = server.read('etc/cbvps/projects/alpha.conf');
  assert.equal(command('cbvps', ['settings', 'alpha', '--hosts', 'not a host{']).status, 1);
  assert.equal(server.read('etc/cbvps/projects/alpha.conf'), conf);
  assert.equal(command('cbvps', ['settings', 'alpha', '--no-password']).status, 0);
  assert.doesNotMatch(server.read('etc/cbvps/projects/alpha.conf'), /PRIVATE/);
});

test('cbvps doctor says what needs fixing', { skip }, () => {
  server.addServerRepo();
  server.addProject('alpha');
  assert.match(command('cbvps', ['doctor']).stdout, /ok +host\.conf \(staging, edge\)[\s\S]*alpha\n +ok +deployed/);
  server.commit('alpha', { 'tests-fail': '' });
  server.deploy('alpha');
  const run = command('cbvps', ['doctor']);
  assert.equal(run.status, 1);
  assert.match(run.stdout, /FIX +the deploy of [0-9a-f]{7} failed/);
});

// ---- Backups -------------------------------------------------------------------------------------------------------

const updates = () => server.read('var/lib/cbvps/status/cbvps/updates');

test('the updates unit fetches the list, runs unattended-upgrade and says how many it installed (H5)', { skip }, () => {
  server.securityUpdates(5);
  const run = server.deploy('--install-updates');
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.log.filter((line) => /^(apt-get|unattended)/.test(line)), [
    'apt-get update -qq', 'apt-get -s -o Debug::NoLocking=1 dist-upgrade', 'unattended-upgrade --verbose',
    'apt-get -s -o Debug::NoLocking=1 dist-upgrade',
  ]);
  assert.match(updates(), /^\d{4}-\S+Z\tok\t5 installed\n$/);
  assert.equal(server.deploy('--install-updates').status, 0);
  assert.match(updates(), /\tok\tnone was waiting\n$/);
});

test('updates that are held back, a list that can\'t be fetched and a run that fails are said', { skip }, () => {
  server.securityUpdates(5, { held: 2, listsFail: true });
  const run = server.deploy('--install-updates');
  assert.equal(run.status, 0, run.output);
  assert.match(run.stderr, /newest list failed/);
  assert.match(updates(), /\tok\t3 installed, 2 still waiting\n$/);
  server.securityUpdates(5, { fails: true });
  assert.equal(server.deploy('--install-updates').status, 1);
  assert.match(updates(), /\tfailed\tunattended-upgrade failed, or another package manager was running\n$/);
});

test('cbvps updates never has systemctl wait, which an update of systemd cuts off, and says how it went (H18)', { skip }, () => {
  const silent = command('cbvps', ['updates']);
  assert.ok(silent.log.includes('systemctl start --no-block cbvps-updates.service'), silent.output);
  assert.equal(silent.status, 1, 'the unit never ran');
  assert.match(silent.stderr, /it ended without saying how it went\. See: journalctl -u cbvps-updates\.service/);
  assert.match(updates(), /\tfailed\tit ended without saying how it went\n$/);

  server.updatesUnitRuns();
  server.securityUpdates(5);
  const run = command('cbvps', ['updates']);
  assert.equal(run.status, 0, run.output);
  assert.match(run.stdout, /Done: 5 installed\./);
  server.securityUpdates(5, { fails: true });
  const failed = command('cbvps', ['updates']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Installing them failed: unattended-upgrade failed/);
});

/** Turns backups on. @returns {string} the folder standing in for the target */
function backups() {
  const target = join(server.base, 'backups');
  server.hostConf({ BACKUP_TARGET: target });
  server.write('etc/cbvps/backup.env', 'RESTIC_PASSWORD=opensesame\n');
  return target;
}

test('a backup runs each project\'s hook, then copies its data and settings, and says how it went', { skip }, () => {
  backups();
  server.addProject('alpha', { files: { 'deploy/hooks/backup': 'echo copy >"$DATA_DIR/backup.db"\n' } });
  server.write('var/lib/alpha/live.db', 'live');
  const run = command('cbvps', ['backup']);
  assert.equal(run.status, 0, run.output);
  assert.ok(run.log.some((line) => line.startsWith('restic --quiet backup --tag project-alpha ') && line.endsWith('password=opensesame')));
  assert.doesNotMatch(run.output, /opensesame/);
  assert.match(server.read('var/lib/cbvps/status/cbvps/backup'), /^\d{4}-\S+Z\tok\t1 projects\n$/);
  assert.ok(!run.log.some((line) => line.includes('restart')), 'nothing stops for it');
});

test('one project\'s failing hook is reported, and the others are still backed up', { skip }, () => {
  const target = backups();
  server.addProject('alpha');
  server.addProject('beta', { port: 3102 });
  server.commit('alpha', { 'deploy/hooks/backup': 'if [ -e "$DATA_DIR/broken" ]; then exit 1; fi\n' });
  server.deploy('alpha');
  server.write('var/lib/alpha/broken', '');
  const run = command('cbvps', ['backup']);
  assert.equal(run.status, 1);
  assert.match(server.read('var/lib/cbvps/status/cbvps/backup'), /\tfailed\tfailed for: alpha's backup hook\n/);
  assert.deepEqual(readdirSync(target).sort(), ['config', 'project-alpha', 'project-beta', 'server']);
});

test('a target that can\'t be reached is a failed backup, and no target or password is said plainly', { skip }, () => {
  assert.match(command('cbvps', ['backup']).stderr, /has no BACKUP_TARGET/);
  backups();
  writeFileSync(join(server.state, 'restic-fails'), '');
  assert.equal(command('cbvps', ['backup']).status, 1);
  assert.match(server.read('var/lib/cbvps/status/cbvps/backup'), /\tfailed\t/);
  server.write('etc/cbvps/backup.env', '');
  assert.match(command('cbvps', ['backup']).stderr, /has no RESTIC_PASSWORD/);
});

test('restoring a project brings its data back and keeps what it replaces', { skip }, () => {
  backups();
  const commit = server.addProject('alpha');
  server.write('var/lib/alpha/data.db', 'good');
  command('cbvps', ['backup']);
  server.write('var/lib/alpha/data.db', 'ruined');
  const run = command('cbvps', ['restore', 'alpha']);
  assert.equal(run.status, 0, run.output);
  assert.equal(server.read('var/lib/alpha/data.db'), 'good');
  const [aside] = readdirSync(server.at('root'));
  assert.equal(server.read(`root/${aside}/data/data.db`), 'ruined');
  const stop = run.log.indexOf('systemctl stop alpha.service');
  assert.ok(stop >= 0 && stop < run.log.lastIndexOf('systemctl restart alpha.service'));
  assert.equal(server.head('alpha'), commit);
  assert.equal(command('cbvps', ['restore', 'alpha', '../../x']).status, 1);
  assert.match(command('cbvps', ['restore', 'nothere']).output, /nothere: Fetching/);
});

test('a restore whose deploy fails says so, and starts the app again', { skip }, () => {
  backups();
  server.addProject('alpha', { files: { 'deploy/hooks/test': 'if [ -e "$DATA_DIR/broken" ]; then exit 1; fi\n' } });
  server.write('var/lib/alpha/broken', '');
  command('cbvps', ['backup']);
  const run = command('cbvps', ['restore', 'alpha']);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /The data is back, but deploying alpha with it failed/);
  assert.ok(run.log.lastIndexOf('systemctl start alpha.service') > run.log.indexOf('systemctl stop alpha.service'));
});

test('a project that is gone from the server is added again from its backup, with its settings and key', { skip }, () => {
  const target = backups();
  server.addOrigin('shop');
  assert.equal(command('add-site', ['shop', url('shop')]).status, 0);
  server.write('etc/shop/env', 'SECRET=kept\n');
  server.write('var/lib/shop/data.db', 'good');
  const key = server.read('etc/shop/deploy_key');
  command('cbvps', ['backup']);

  // A new server with the same backups.
  const old = server;
  server = new FakeServer();
  try {
    server.installEngine();
    server.hostConf({ BACKUP_TARGET: target });
    server.write('etc/cbvps/backup.env', 'RESTIC_PASSWORD=opensesame\n');
    // It needs its data to start, and its port is taken here.
    server.addOrigin('shop', { files: { 'deploy/hooks/test': 'test -e "$DATA_DIR/data.db"\n' } });
    server.addProject('blog', { port: 3001 });
    // The stand-in keeps full paths: move them under the new server's root, as a real server's would be the same.
    const from = join(target, 'project-shop');
    const inner = join(from, old.root);
    const to = join(from, server.root);
    mkdirSync(join(to, '..'), { recursive: true });
    server.git(server.base, '-c', `alias.mv2=!mv "${inner}" "${to}"`, 'mv2');
    const run = command('cbvps', ['restore', 'shop']);
    assert.equal(run.status, 0, run.output);
    assert.equal(server.read('var/lib/shop/data.db'), 'good');
    assert.equal(server.read('etc/shop/env'), 'SECRET=kept\n');
    assert.equal(server.read('etc/shop/deploy_key'), key);
    assert.equal(server.head('shop').length, 40);
    assert.equal(server.read('etc/cbvps/sites'), 'blog\nshop\n');
    assert.match(server.read('etc/cbvps/projects/shop.conf'), /^PORT=3002$/m);
  } finally {
    old.remove();
    rmSync(target, { recursive: true, force: true });
  }
});
