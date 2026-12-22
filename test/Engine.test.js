// @ts-check
// How the engine deploys projects (host.md §3), through its command line, against a throwaway server (FakeServer.js).
// Linux only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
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
function cutOff({ command = 'systemctl', when = '[ "$1" = restart ]', switched = true, files = {} } = {}) {
  const first = server.addProject('alpha');
  const release = server.current('alpha');
  const second = server.commit('alpha', { 'deploy/app.conf': appConf('alpha', 'MEMORY=1G\nJOB_TICK=daily | node tick.js\n'), ...files });
  writeFileSync(join(server.bin, command), `#!/bin/sh
echo "${command} $*" >>"$CBVPS_TEST_LOG"
if ${when} && [ ! -e "$CBVPS_TEST_STATE/cut" ]; then touch "$CBVPS_TEST_STATE/cut"; kill -KILL $PPID; fi
if [ ${command} != systemctl ]; then exec /bin/${command} "$@"; fi
`, { mode: 0o755 });
  server.deploy('alpha');
  assert.equal(server.head('alpha'), switched ? second : first);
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

test('cut off before the units were turned on, they are turned on, and known to be the project\'s', { skip }, () => {
  cutOff({ when: '[ "$1" = daemon-reload ]' });
  const run = server.deploy('--auto');
  assert.equal(server.history('alpha').at(-1)?.result, 'ok', run.output);
  for (const line of ['systemctl enable --quiet alpha.service', 'systemctl enable --quiet alpha.job-tick.timer']) assert.ok(run.log.includes(line), line);
  assert.match(server.read('var/lib/cbvps/state/alpha/installed'), /alpha\.job-tick\.timer/);
});

test('cut off before the switch, everything goes back, whatever the migrate hook did', { skip }, () => {
  const { first } = cutOff({ command: 'ln', when: 'true', switched: false, files: LOG_MIGRATE });
  assert.match(server.read('etc/systemd/system/alpha.service'), /MemoryMax=1G/, 'the new unit was in place already');
  const run = server.deploy('--auto');
  assert.equal(server.head('alpha'), first, run.output);
  assert.match(server.read('etc/systemd/system/alpha.service'), /MemoryMax=512M/);
  assert.ok(!server.exists('etc/systemd/system/alpha.job-tick.timer'));
});

test('what a power cut leaves of git doesn\'t stop later deploys', { skip }, () => {
  mkdirSync(server.at('srv/alpha/repo'), { recursive: true });
  server.addProject('alpha');
  for (const lock of ['cbvps-index.lock', 'config.lock', 'packed-refs.lock']) server.write(`srv/alpha/repo/${lock}`, '');
  const second = server.commit('alpha', { a: '1\n' });
  const run = server.deploy('--auto');
  assert.equal(server.head('alpha'), second, run.output);
});

// ---- What a project could do to the engine -------------------------------------------------------------------------

test('hooks run in a unit of their own: ended with all they started, and away from the clone', { skip }, () => {
  server.addProject('alpha', { files: { 'deploy/hooks/install': 'true\n' }, deploy: false });
  const run = server.deploy('alpha');
  const line = run.log.find((entry) => entry.startsWith('systemd-run ')) ?? '';
  for (const part of ['--wait --pipe --collect --expand-environment=no', '-p User=alpha', '-p RuntimeMaxSec=600', '-p NoNewPrivileges=yes',
    '-p InaccessiblePaths=']) assert.ok(line.includes(part), `${part} in ${line}`);
});

test('files a hook swaps for a pipe or a link in the release fool nobody', { skip }, () => {
  server.write('etc/secret', 'TITLE=leaked\nLEAKED_NAME=x\n');
  server.addProject('alpha', { files: {
    '.env.example': 'GREETING=\n',
    'deploy/hooks/install': `rm deploy/app.conf .env.example\nmkfifo deploy/app.conf\nln -s "${server.at('etc/secret')}" .env.example\n`,
  } });
  server.addProject('beta', { port: 3102 });
  const second = server.commit('beta', { a: '1\n' });
  const run = server.deploy('--auto');
  assert.equal(server.head('beta'), second, run.output);
  assert.equal(server.read('var/lib/cbvps/status/alpha/settings'), 'GREETING\tset\n');
  assert.equal(server.snapshot('alpha').TITLE, 'The alpha');
  assert.equal(server.deploy('alpha', '--restart').status, 0);
});

test('an answer on the port doesn\'t count while the service itself isn\'t running', { skip }, () => {
  const first = server.addProject('alpha');
  server.commit('alpha', { a: '1\n' });
  writeFileSync(join(server.bin, 'systemctl'), `#!/bin/sh
if [ "$1" = is-active ] && ! readlink "$CBVPS_ROOT/srv/alpha/current" | grep -q ${first}; then exit 3; fi
`);
  assert.equal(server.deploy('alpha').status, 1);
  assert.equal(server.head('alpha'), first);
});

test('a site with a password is Caddy\'s to read, not everyone\'s', { skip }, () => {
  server.addProject('alpha', { settings: { PRIVATE_USER: 'me', PRIVATE_HASH: '$2a$14$some.hash' } });
  server.addProject('beta', { port: 3102 });
  assert.equal(statSync(server.at('etc/caddy/sites/alpha.caddy')).mode & 0o777, 0o640);
  assert.equal(statSync(server.at('etc/caddy/sites/beta.caddy')).mode & 0o777, 0o644);
});

test('only a project\'s own account may answer on its port, from its first deploy until it is removed', { skip }, () => {
  server.addServerRepo();
  server.write('etc/systemd/system/cbvps-ports.service', '');
  server.addAccount('alpha');
  server.addProject('alpha');
  const rule = /^\t\ttcp sport 3101 meta skuid != 999 drop$/m;
  assert.match(server.read('etc/cbvps/ports.nft'), rule);
  server.addProject('beta', { port: 3102, deploy: false });
  server.addAccount('beta');
  server.deploy('--auto');
  const run = server.deploy('--auto');
  assert.match(server.read('etc/cbvps/ports.nft'), /tcp sport 3102 /);
  assert.ok(!run.log.some((line) => line.includes('cbvps-ports')), 'loaded only when something changed');
  assert.ok(server.runScript(ENGINE, ['alpha', '--remove'], { input: 'alpha\n' }).log.includes('systemctl reload-or-restart cbvps-ports.service'));
  assert.doesNotMatch(server.read('etc/cbvps/ports.nft'), rule);
});
