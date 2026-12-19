// @ts-check
// add-site's checks (host.md H19): it refuses bad arguments and a name or port already in use, before it makes
// anything. Linux only, like Engine.test.js. A useradd stand-in logs any attempt to make an account.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ADD_SITE, FakeServer } from './support/FakeServer.js';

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

/** Asserts add-site stopped with a message matching the pattern, having made nothing. @param {RegExp} pattern */
function assertRefused(/** @type {import('./support/FakeServer.js').Run} */ run, pattern) {
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, pattern);
  assert.ok(!run.log.some((line) => /^(useradd|ssh-keygen|setpriv|sudo) /.test(line)), `nothing made:\n${run.log.join('\n')}`);
  assert.ok(!server.exists('etc/gamma'));
  assert.ok(!server.read('etc/cbvps/sites').includes('gamma'));
}

test('add-site needs a name, a port and a git SSH address, and takes a branch', { skip: LINUX_ONLY }, () => {
  assertRefused(addSite(), /^Usage: add-site <name> <port> <git-ssh-url> \[branch\]/m);
  assertRefused(addSite('gamma', '3103'), /^Usage: add-site/m);
  assertRefused(addSite('gamma', '3103', URL, 'vps', 'extra'), /^Usage: add-site/m);
});

test('add-site refuses a name that isn\'t lowercase letters, digits and dashes, or is the server repo\'s', { skip: LINUX_ONLY }, () => {
  for (const name of ['Gamma', '3gamma', 'gamma_two', 'gamma.two', '-gamma', 'cbvps']) {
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
