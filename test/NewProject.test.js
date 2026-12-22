// @ts-check
// `npm run new-project` and template/ (host.md H27): it writes a deploy/ the engine accepts, for an app and for a
// static project, and never overwrites. The last test deploys what it wrote, on Linux only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newProject, nextSteps } from '../scripts/NewProject.js';
import { FakeServer } from './support/FakeServer.js';

const skip = process.platform === 'win32' ? 'the engine runs on Linux' : false;

/** @type {string} */
let folder;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'cbvps-new-'));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const read = (/** @type {string} */ path) => readFileSync(join(folder, path), 'utf8');

test('an app gets an app.conf and a test hook, a static project an app.conf without START', () => {
  assert.deepEqual(newProject({ name: 'my-shop', folder }), ['deploy/app.conf', 'deploy/hooks/test']);
  assert.match(read('deploy/app.conf'), /^NAME=my-shop\nTITLE=My shop$/m);
  assert.match(read('deploy/app.conf'), /^START=/m);
  assert.doesNotMatch(read('deploy/app.conf'), /\{\{|\r/);
  assert.ok(nextSteps('my-shop', false).some((line) => line.includes('sudo add-site my-shop git@github.com:')));
  mkdirSync(join(folder, 'page'));
  assert.deepEqual(newProject({ name: 'page', folder: join(folder, 'page'), isStatic: true }), ['deploy/app.conf']);
  assert.doesNotMatch(read('page/deploy/app.conf'), /^START=/m);
});

test('it refuses a name the server won\'t take, and a folder that already has deploy/', () => {
  for (const name of ['Shop', 'cbvps', 'cbvps-x', 'admin', 'www', 'server', '1a', 'a'.repeat(32), '../a']) {
    assert.throws(() => newProject({ name, folder }), /can't be a project name/, name);
  }
  mkdirSync(join(folder, 'deploy'));
  assert.throws(() => newProject({ name: 'shop', folder }), /already exists; nothing was written/);
});

test('the engine deploys what it wrote', { skip }, () => {
  const server = new FakeServer();
  try {
    for (const [name, isStatic, port] of /** @type {[string, boolean, number][]} */ ([['alpha', false, 3101], ['page', true, 3102]])) {
      const into = join(folder, name);
      mkdirSync(into);
      const files = Object.fromEntries(newProject({ name, folder: into, isStatic }).map((file) => [file, read(`${name}/${file}`)]));
      server.addProject(name, { port, static: isStatic, files: { ...files, 'deploy/hooks/test': 'true\n' }, deploy: false });
      const run = server.deploy(name);
      assert.equal(run.status, 0, run.output);
    }
    assert.match(server.read('etc/systemd/system/alpha.service'), /^ExecStart=\/usr\/bin\/env -- node server\/Server\.js$/m);
    assert.equal(server.snapshot('page').STATIC, '1');
  } finally {
    server.remove();
  }
});
