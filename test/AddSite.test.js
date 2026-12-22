// @ts-check
// add-site (host.md H19): it refuses bad arguments and a name or port already in use, before it makes anything; it
// adds a project from the fake GitHub; and a run that stopped carries on when the same command runs again. Linux
// only, like Engine.test.js. Stand-ins log any attempt to make an account or a key.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ADD_SITE, FAKE_GITHUB, FakeServer } from './support/FakeServer.js';

const LINUX_ONLY = process.platform === 'win32' && !process.env.CBVPS_TEST_ENGINE ? 'add-site runs on Linux' : false;
const URL = 'git@github.com:someone/gamma.git';

/** @type {FakeServer} */
let server;
beforeEach(() => {
  server = new FakeServer();
});
afterEach(() => {
  server.remove();
});

/** @param {string[]} args */
function addSite(...args) {
  return server.runScript(ADD_SITE, args);
}

/** Runs add-site with Enter pressed at each question. @param {string[]} args */
function addSiteAnswering(...args) {
  return server.runScript(ADD_SITE, args, { input: '\n\n\n' });
}

/** Asserts add-site stopped with a message matching the pattern, having made nothing. @param {RegExp} pattern */
function assertRefused(/** @type {import('./support/FakeServer.js').Run} */ run, pattern) {
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, pattern);
  assert.ok(!run.log.some((line) => /^(useradd|ssh-keygen|setpriv|sudo) /.test(line)), `nothing made:\n${run.log.join('\n')}`);
  assert.ok(!server.exists('etc/gamma'));
  assert.ok(!server.read('etc/cbvps/sites').includes('gamma'));
}

test('add-site needs a name, a port and a git SSH address, and takes a branch', { skip: LINUX_ONLY }, () => {
  assertRefused(addSite(), /^Usage: add-site <name> <port \| static> <git-ssh-url> \[branch\]/m);
  assertRefused(addSite('gamma', '3103'), /^Usage: add-site/m);
  assertRefused(addSite('gamma', '3103', URL, 'vps', 'extra'), /^Usage: add-site/m);
});

test('add-site refuses a name that isn\'t lowercase letters, digits and dashes, or is the server repo\'s', { skip: LINUX_ONLY }, () => {
  for (const name of ['Gamma', '3gamma', 'gamma_two', 'gamma.two', '-gamma', 'cbvps', 'cbvps-deploy']) {
    assertRefused(addSite(name, '3103', URL), new RegExp(`"${name.replace('.', '\\.')}" can't be a project name`));
  }
});

test('add-site refuses a port outside 1024–65535', { skip: LINUX_ONLY }, () => {
  for (const port of ['80', '1023', '65536', 'abc', '31o3']) {
    assertRefused(addSite('gamma', port, URL), new RegExp(`"${port}" can't be a port`));
  }
});

test('add-site refuses an address that isn\'t a git SSH address', { skip: LINUX_ONLY }, () => {
  for (const url of ['https://github.com/someone/gamma.git', 'github.com/someone/gamma', 'gamma']) {
    assertRefused(addSite('gamma', '3103', url), /isn't a git SSH address/);
  }
});

test('add-site refuses a branch that isn\'t a valid branch name', { skip: LINUX_ONLY }, () => {
  for (const branch of ['-vps', 'two words', 'a..b', 'ends/', 'with~tilde']) {
    assertRefused(addSite('gamma', '3103', URL, branch), new RegExp(`"${branch}" can't be a branch name`));
  }
});

test('add-site checks a valid branch name no differently from no branch', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha', { port: 3101 });
  assertRefused(addSite('gamma', '3101', URL, 'feature/vps'), /Port 3101 is already alpha's/);
});

test('add-site refuses a name or a port another project uses', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha', { port: 3101 });
  assertRefused(addSite('alpha', '3103', URL), /alpha is already a project \(\/srv\/alpha\)/);
  assertRefused(addSite('gamma', '3101', URL), /Port 3101 is already alpha's \(\/srv\/alpha\/deploy\/site\.conf\)/);
});

test('add-site refuses a name whose folders already exist', { skip: LINUX_ONLY }, () => {
  server.write('var/lib/gamma/app.db', '');
  assertRefused(addSite('gamma', '3103', URL), /\/var\/lib\/gamma already exists/);
});

test('add-site refuses a name whose service is already on the server', { skip: LINUX_ONLY }, () => {
  server.write('etc/systemd/system/gamma.service', '[Service]\n');
  assertRefused(addSite('gamma', '3103', URL), /\/etc\/systemd\/system\/gamma\.service already exists/);
});

test('add-site makes the project, clones it, lists it and deploys it', { skip: LINUX_ONLY }, () => {
  server.installEngine();
  server.addOrigin('gamma', { port: 3103, files: { '.env.example': '# Settings\nPORT=\nHOST=\nSECRET_KEY=\n' } });

  const run = addSiteAnswering('gamma', '3103', `${FAKE_GITHUB}gamma.git`);

  assert.equal(run.status, 0, run.output);
  assert.equal(server.read('etc/gamma/env'), 'PORT=3103\nHOST=127.0.0.1\n');
  assert.ok(server.exists('srv/gamma/deploy/site.conf'), 'cloned');
  assert.equal(server.read('etc/cbvps/sites'), 'gamma\n');
  assert.ok(!server.exists('etc/gamma/add-site'), 'nothing left to carry on');
  assert.match(run.stdout, /\.env\.example also names: SECRET_KEY\n/, 'only the settings the env file lacks');
  assert.ok(run.log.includes('systemctl restart gamma.service'), 'the first deploy ran');
  assert.match(run.stdout, /Add this DNS record \(host\.md H8\): gamma\./);
});

test('add-site that stops before the key is on GitHub carries on when run again', { skip: LINUX_ONLY }, () => {
  server.installEngine();
  const url = `${FAKE_GITHUB}gamma.git`;

  // No repo answers yet, as when the deploy key hasn't been added, and nobody is there to press Enter.
  const stopped = addSite('gamma', '3103', url);
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /run the same command again: it carries on from here/);
  assert.equal(server.read('etc/gamma/add-site'), `3103 ${url} \n`);
  assert.equal(server.read('etc/cbvps/sites'), '', 'not a project yet');

  const other = addSite('gamma', '3104', url);
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /gamma was started with other arguments: add-site gamma 3103 /);
  const taken = addSite('delta', '3103', `${FAKE_GITHUB}delta.git`);
  assert.match(taken.stderr, /Port 3103 is already gamma's, which add-site hasn't finished/);
  assert.ok(!server.exists('etc/delta'));

  server.addOrigin('gamma', { port: 3103 });
  const again = addSiteAnswering('gamma', '3103', url);
  assert.equal(again.status, 0, again.output);
  assert.match(again.stdout, /^Carrying on with gamma from where add-site stopped\./m);
  assert.ok(!again.log.some((line) => line.startsWith('ssh-keygen -q -t')), 'the key it made the first time is kept');
  assert.equal(server.read('etc/cbvps/sites'), 'gamma\n');
  assert.ok(!server.exists('etc/gamma/add-site'));
  assert.ok(again.log.includes('systemctl restart gamma.service'));
});

test('add-site adds a static project with no port', { skip: LINUX_ONLY }, () => {
  server.installEngine();
  server.addOrigin('gamma', { static: true });

  const run = addSiteAnswering('gamma', 'static', `${FAKE_GITHUB}gamma.git`);

  assert.equal(run.status, 0, run.output);
  assert.equal(server.read('etc/gamma/env'), '');
  assert.equal(server.read('etc/cbvps/sites'), 'gamma\n');
  assert.ok(server.exists('etc/caddy/sites/gamma.caddy'), 'its Caddy site is installed');
  assert.ok(!run.log.some((line) => line.startsWith('systemctl restart')), 'no service to start');
});
