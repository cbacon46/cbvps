// @ts-check
// The deploy/ template and `npm run new-project` (host.md H27): what it writes meets the project contract (host.md
// §3), for an app and for a static project, and it never overwrites. The last test deploys what it wrote with the
// engine, on the throwaway server; that one is Linux only, like Engine.test.js.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newProject, nextPort, nextSteps, usedPorts } from '../scripts/NewProject.js';
import { FakeServer, REPO } from './support/FakeServer.js';

const LINUX_ONLY = process.platform === 'win32' && !process.env.CBVPS_TEST_ENGINE ? 'the engine runs on Linux' : false;
const HOST_DOC = readFileSync(join(REPO, 'docs', 'host.md'), 'utf8');

/** @type {string} */
let folder;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'cbvps-new-'));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** @param {string} path */
const read = (path) => readFileSync(join(folder, path), 'utf8');

test('the next port is one past the highest in host.md §2', () => {
  const used = usedPorts(HOST_DOC);
  assert.ok(used.includes(3001) && used.includes(3002), `${used}`);
  assert.equal(nextPort(HOST_DOC), Math.max(...used) + 1);
  assert.equal(nextPort('## 2. Projects and Ports\nnone yet\n'), 3001);
});

test('an app gets site.conf, a test hook, a unit and a Caddy site, named for it and filled in', () => {
  const made = newProject({ name: 'gamma', folder, port: 3150 });

  assert.deepEqual(made.written, [
    'deploy/files/etc/caddy/sites/gamma.caddy',
    'deploy/files/etc/systemd/system/gamma.service',
    'deploy/hooks/test',
    'deploy/site.conf',
  ]);
  const conf = read('deploy/site.conf');
  for (const line of ['NAME=gamma', 'BRANCH=master', 'PORT=3150', 'HEALTH_PATH=/healthz', 'KEEP_BACKUPS=10']) {
    assert.match(conf, new RegExp(`^${line}$`, 'm'));
  }
  const unit = read('deploy/files/etc/systemd/system/gamma.service');
  for (const line of ['User=gamma', 'EnvironmentFile=/etc/gamma/env', 'ReadWritePaths=/var/lib/gamma', 'MemoryMax=512M',
    'NoNewPrivileges=true', 'ProtectSystem=strict']) {
    assert.match(unit, new RegExp(`^${line}$`, 'm'));
  }
  const site = read('deploy/files/etc/caddy/sites/gamma.caddy');
  assert.match(site, /^gamma\.cbvps\.tech \{\n\timport common\n\treverse_proxy 127\.0\.0\.1:3150\n\}$/m);
  for (const file of made.written) {
    assert.doesNotMatch(read(file), /\{\{|__NAME__|\r/, `${file} is filled in, with LF line endings`);
  }
  assert.ok(nextSteps(made).some((line) => line.includes('sudo add-site gamma 3150 git@github.com:')));
});

test('a static project gets a site.conf with no port and a Caddy site that serves public/', () => {
  const made = newProject({ name: 'gamma', folder, isStatic: true, branch: 'live' });

  assert.deepEqual(made.written, ['deploy/files/etc/caddy/sites/gamma.caddy', 'deploy/site.conf']);
  const conf = read('deploy/site.conf');
  assert.match(conf, /^NAME=gamma$/m);
  assert.match(conf, /^BRANCH=live$/m);
  assert.doesNotMatch(conf, /^(PORT|HEALTH_PATH)=/m);
  const site = read('deploy/files/etc/caddy/sites/gamma.caddy');
  assert.match(site, /^\timport common$/m);
  assert.match(site, /^\troot \* \/srv\/gamma\/public$/m, 'only public/, never the clone');
  assert.ok(nextSteps(made).some((line) => line.includes('sudo add-site gamma static git@github.com:<owner>/<repo>.git live')));
});

test('new-project refuses a bad name, a taken port, and a folder that already has deploy/', () => {
  assert.throws(() => newProject({ name: 'Gamma', folder }), /can't be a project name/);
  assert.throws(() => newProject({ name: 'cbvps', folder }), /can't be a project name/);
  assert.throws(() => newProject({ name: 'gamma', folder, port: 3001 }), /Port 3001 is already taken/);
  assert.throws(() => newProject({ name: 'gamma', folder, port: 80 }), /can't be a port/);
  mkdirSync(join(folder, 'deploy'));
  assert.throws(() => newProject({ name: 'gamma', folder }), /already exists; nothing was written/);
});

test('the engine deploys what new-project wrote, for an app and for a static project', { skip: LINUX_ONLY }, () => {
  const server = new FakeServer();
  try {
    /** @param {string} name @param {boolean} isStatic @param {number} port */
    const files = (name, isStatic, port) => {
      const into = mkdtempSync(join(folder, 'made-'));
      const made = newProject({ name, folder: into, isStatic, port });
      return Object.fromEntries(made.written.map((file) => [file, readFileSync(join(into, file), 'utf8')]));
    };
    // The fake projects' own deploy/ files are replaced by the generated ones.
    const app = files('alpha', false, 3150);
    server.addProject('alpha', {
      port: 3150,
      files: { 'deploy/hooks/backup': null, 'deploy/hooks/install': null, 'deploy/hooks/migrate': null, ...app, 'deploy/hooks/test': 'true\n' },
    });
    server.addProject('beta', { static: true, files: files('beta', true, 3151) });

    for (const name of ['alpha', 'beta']) {
      const run = server.deploy(name);
      assert.equal(run.status, 0, run.output);
      assert.equal(server.read(`etc/caddy/sites/${name}.caddy`), server.read(`srv/${name}/deploy/files/etc/caddy/sites/${name}.caddy`));
    }
    assert.ok(server.exists('etc/systemd/system/alpha.service'));
    assert.equal(server.snapshot('beta').STATIC, '1');
  } finally {
    server.remove();
  }
});
