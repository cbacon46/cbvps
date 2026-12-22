// @ts-check
// How the engine deploys projects (host.md §3), through its command line, against a throwaway server (FakeServer.js).
// Linux only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeServer } from './support/FakeServer.js';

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
const LOG_MIGRATE = { 'deploy/hooks/migrate': 'echo "hook migrate" >>"$CBVPS_TEST_LOG"\n' };
/** The default app.conf with more lines. @param {string} name @param {string} lines */
const appConf = (name, lines) => `NAME=${name}\nSTART=node server.js\n${lines}`;

// ---- A deploy ------------------------------------------------------------------------------------------------------

test('a commit on the branch is built in a folder of its own, tested, switched to, restarted and checked', { skip }, () => {
  const first = server.addProject('alpha', { files: LOG_MIGRATE });
  const before = server.current('alpha');
  const latest = server.commit('alpha', { 'README.md': 'v2\n' });

  const run = server.deploy('--auto');

  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('alpha'), latest);
  assert.ok(server.exists(`srv/alpha/releases/${before}/server.js`), 'the old release is still there');
  assert.equal(server.read('srv/alpha/current/README.md'), 'v2\n');
  assert.deepEqual(hooks(run), ['install', 'test', 'backup', 'migrate']);
  assert.ok(run.log.includes(`hook install in ${short(latest)} from=${short(first)} to=${short(latest)} keep=3 port=3101`), run.log.join('\n'));
  assert.ok(run.log.includes('setpriv alpha env'), 'hooks and git run as the project account');
  // setpriv, not sudo, so switching accounts every minute leaves nothing in the journal.
  assert.ok(!run.log.some((line) => line.startsWith('sudo ')), 'no sudo');
  const order = ['hook migrate', 'systemctl restart alpha.service', 'curl http://127.0.0.1:3101/healthz'].map((line) => run.log.indexOf(line));
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], run.log.join('\n'));
});

test('the first deploy writes the unit and the site, and turns the service on', { skip }, () => {
  server.addProject('alpha', { deploy: false });
  const run = server.deploy('alpha');
  assert.equal(run.status, 0, run.output);
  assert.match(server.read('etc/caddy/sites/alpha.caddy'), /^alpha\.example\.org \{\n\timport common\n\treverse_proxy 127\.0\.0\.1:3101\n\}$/m);
  const unit = server.read('etc/systemd/system/alpha.service');
  assert.match(unit, /^User=alpha$/m);
  assert.match(unit, /^WorkingDirectory=\/srv\/alpha\/current$/m);
  assert.match(unit, /^ExecStart=\/usr\/bin\/env -- node server\.js$/m);
  assert.match(unit, /^ProtectSystem=strict\nReadWritePaths=\/var\/lib\/alpha$/m);
  for (const line of ['systemctl daemon-reload', 'systemctl reload-or-restart caddy', 'systemctl enable --quiet alpha.service']) {
    assert.ok(run.log.includes(line), line);
  }
});

test('files .gitattributes keeps out of archives are in a release too', { skip }, () => {
  server.addProject('alpha', { files: { '.gitattributes': 'test/ export-ignore\n', 'test/A.js': '1\n' } });
  assert.ok(server.exists('srv/alpha/current/test/A.js'));
});

test('hooks get the env file as systemd reads it, with nothing in it run, and the server\'s own values', { skip }, () => {
  server.addProject('alpha', {
    env: '# a comment\nSPACES=two  words\nQUOTED="in quotes"\nCODE=$(id)`id`\n',
    files: { 'deploy/hooks/install': 'echo "got [$SPACES] [$QUOTED] [$CODE] $HOST $DATA_DIR $HOME" >>"$CBVPS_TEST_LOG"\n' },
    deploy: false,
  });
  const run = server.deploy('alpha');
  const wanted = `got [two  words] [in quotes] [$(id)\`id\`] 127.0.0.1 ${server.at('var/lib/alpha')} ${server.at('var/cache/cbvps/alpha')}`;
  assert.ok(run.log.includes(wanted), run.log.join('\n'));
});

test('one project\'s failure doesn\'t stop the next', { skip }, () => {
  server.addProject('alpha');
  server.addProject('beta', { port: 3102 });
  server.commit('alpha', { 'tests-fail': '' });
  const latest = server.commit('beta', { 'README.md': 'v2\n' });
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('beta'), latest);
});

test('the last five releases are kept', { skip }, () => {
  server.addProject('alpha');
  for (let count = 0; count < 6; count++) {
    server.commit('alpha', { 'README.md': `${count}\n` });
    assert.equal(server.deploy('alpha').status, 0);
  }
  assert.equal(server.releases('alpha').length, 5);
  assert.ok(server.releases('alpha').includes(server.current('alpha')));
});

// ---- Failures ------------------------------------------------------------------------------------------------------

test('failed tests change nothing that runs, and the timer skips the commit until the branch moves', { skip }, () => {
  const first = server.addProject('alpha', { files: LOG_MIGRATE });
  const failing = server.commit('alpha', { 'tests-fail': '' });
  const run = server.deploy('--auto');
  assert.equal(server.head('alpha'), first);
  assert.deepEqual(server.releases('alpha').length, 1, 'the release that failed is deleted');
  assert.deepEqual(hooks(run), ['install', 'test'], 'nothing touched the data');
  assert.ok(!run.log.some((line) => line.includes('restart alpha')));
  assert.match(run.output, new RegExp(`Nothing changed: ${short(first)} is still running`));
  assert.equal(server.snapshot('alpha').FAILED, failing);
  assert.equal(server.history('alpha').at(-1)?.step, 'test');

  assert.deepEqual(hooks(server.deploy('--auto')), [], 'not tried again');
  const fixed = server.commit('alpha', { 'tests-fail': null });
  server.deploy('--auto');
  assert.equal(server.head('alpha'), fixed);
  assert.equal(server.snapshot('alpha').FAILED, '');
});

test('a failed health check goes back to the release before, by itself', { skip }, () => {
  const first = server.addProject('alpha');
  server.healthFailsFor(server.commit('alpha', { 'deploy/app.conf': appConf('alpha', 'MEMORY=1G\n') }));
  const run = server.deploy('alpha');
  assert.equal(run.status, 1);
  assert.equal(server.head('alpha'), first);
  assert.match(server.read('etc/systemd/system/alpha.service'), /MemoryMax=512M/, 'with its own unit');
  assert.equal(run.log.filter((line) => line === 'systemctl restart alpha.service').length, 2);
  assert.match(run.output, /Back on the release before; its health check passed\./);
  const last = server.history('alpha').at(-1);
  assert.deepEqual([last?.result, last?.step, last?.note], ['failed', 'health', 'rolled-back']);
  assert.equal(server.releases('alpha').length, 1);
  assert.ok(!server.exists('var/lib/cbvps/state/alpha/pending'));
});

test('after a migrate hook the engine stays on the unhealthy release, unless the project says going back is safe', { skip }, () => {
  const first = server.addProject('alpha', { files: LOG_MIGRATE });
  const second = server.commit('alpha', { 'README.md': '2\n' });
  server.healthFailsFor(second);
  const run = server.deploy('alpha');
  assert.equal(server.head('alpha'), second);
  assert.equal(server.history('alpha').at(-1)?.note, 'kept');
  assert.match(run.output, new RegExp(`To go back anyway: deploy alpha ${first}`));
  assert.equal(server.deploy('alpha', first).status, 0);
  assert.equal(server.head('alpha'), first);

  const third = server.commit('alpha', { 'deploy/app.conf': appConf('alpha', 'ROLLBACK_AFTER_MIGRATE=yes\n') });
  server.healthFailsFor(third);
  server.deploy('alpha');
  assert.equal(server.head('alpha'), first);
  assert.equal(server.history('alpha').at(-1)?.note, 'rolled-back');
});

test('a first deploy that isn\'t healthy is stopped and leaves nothing installed', { skip }, () => {
  server.addProject('alpha', { deploy: false });
  server.healthFails(true);
  const run = server.deploy('alpha');
  assert.equal(run.status, 1);
  assert.equal(server.head('alpha'), '');
  assert.ok(!server.exists('etc/systemd/system/alpha.service'));
  assert.ok(!server.exists('etc/caddy/sites/alpha.caddy'));
  assert.ok(run.log.includes('systemctl stop alpha.service'));
});

test('a Caddy config that doesn\'t validate puts every file back, and restarts nothing', { skip }, () => {
  const first = server.addProject('alpha');
  const unit = server.read('etc/systemd/system/alpha.service');
  server.commit('alpha', { 'deploy/app.conf': appConf('alpha', 'MEMORY=1G\n') });
  server.write('etc/cbvps/projects/alpha.conf', `${server.read('etc/cbvps/projects/alpha.conf')}HOSTS=invalid-directive.org\n`);
  server.deploy('--auto');
  assert.equal(server.head('alpha'), first);
  assert.equal(server.read('etc/systemd/system/alpha.service'), unit);
  assert.doesNotMatch(server.read('etc/caddy/sites/alpha.caddy'), /invalid/);
  assert.equal(server.history('alpha').at(-1)?.step, 'files');
});

/**
 * Leaves things as a power cut between the switch and the health check would: the engine is gone at once, with no
 * chance to tidy up. (The stand-in ends its own parent, the engine under test.)
 */
function cutOff() {
  const first = server.addProject('alpha');
  const release = server.current('alpha');
  const second = server.commit('alpha', { 'deploy/app.conf': appConf('alpha', 'MEMORY=1G\n') });
  writeFileSync(join(server.bin, 'systemctl'), `#!/bin/sh
echo "systemctl $*" >>"$CBVPS_TEST_LOG"
if [ "$1" = restart ] && [ ! -e "$CBVPS_TEST_STATE/cut" ]; then touch "$CBVPS_TEST_STATE/cut"; kill -KILL $PPID; fi
`);
  server.deploy('alpha');
  assert.equal(server.head('alpha'), second);
  assert.ok(server.exists('var/lib/cbvps/state/alpha/pending'));
  return { first, second, release };
}

test('a deploy cut off while switching is settled by the next pass: a healthy release stays', { skip }, () => {
  const { second } = cutOff();
  const run = server.deploy('--auto');
  assert.equal(server.head('alpha'), second);
  assert.ok(!server.exists('var/lib/cbvps/state/alpha/pending'), run.output);
  assert.equal(server.history('alpha').at(-1)?.result, 'ok');
  assert.equal(server.snapshot('alpha').FAILED, '');
});

test('a deploy cut off while switching is settled by the next pass: anything else goes back', { skip }, () => {
  const { first, second, release } = cutOff();
  server.healthFailsFor(second);
  const run = server.deploy('--auto');
  assert.equal(server.current('alpha'), release, run.output);
  assert.equal(server.head('alpha'), first);
  assert.match(server.read('etc/systemd/system/alpha.service'), /MemoryMax=512M/);
  assert.equal(server.snapshot('alpha').FAILED, second);
});

