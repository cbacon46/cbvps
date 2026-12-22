// @ts-check
// The engine's behaviour (host.md H13–H18), through its command line, against a throwaway server (FakeServer.js).
// Linux only: they are skipped on Windows, and run on the VPS during the server repo's own deploy, before installing.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE, FakeServer } from './support/FakeServer.js';

const LINUX_ONLY = process.platform === 'win32' && !process.env.CBVPS_TEST_ENGINE ? 'the engine runs on Linux' : false;

/** @type {FakeServer} */
let server;
beforeEach(() => {
  server = new FakeServer();
});
afterEach(() => {
  server.remove();
});

test('a project whose branch moved is fast-forwarded, tested, installed, restarted and checked', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha', { port: 3101 });
  const latest = server.commit('alpha', { 'README.md': 'v2\n' });

  const run = server.deploy('--auto');

  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('alpha'), latest);
  assert.equal(server.git(server.at('srv/alpha'), 'branch', '--show-current'), 'master', 'still on the branch');
  const hooks = run.log.filter((line) => line.startsWith('hook '));
  const from = first.slice(0, 7);
  const to = latest.slice(0, 7);
  assert.deepEqual(hooks, ['backup', 'install', 'test', 'migrate'].map(
    (hook) => `hook ${hook} in alpha from=${from} to=${to} keep=3 port=3101`,
  ));
  assert.ok(run.log.includes('setpriv alpha env'), 'hooks run as the project account');
  assert.ok(run.log.includes('setpriv alpha git'), 'git runs as the project account');
  // setpriv, not sudo, so switching accounts every minute leaves nothing in the journal.
  assert.ok(!run.log.some((line) => line.startsWith('sudo ')), 'no sudo');
  assert.equal(server.read('etc/systemd/system/alpha.service'), server.read('srv/alpha/deploy/files/etc/systemd/system/alpha.service'));
  assert.ok(server.exists('etc/caddy/sites/alpha.caddy'));
  assert.deepEqual(server.read('var/lib/alpha/deploy/installed').trim().split('\n'), [
    'etc/caddy/sites/alpha.caddy',
    'etc/systemd/system/alpha.service',
  ]);
  const order = ['systemctl daemon-reload', 'systemctl reload caddy', 'systemctl restart alpha.service', 'curl http://127.0.0.1:3101/healthz'];
  const positions = order.map((line) => run.log.indexOf(line));
  assert.ok(positions.every((position) => position >= 0), `${order.join(', ')} in:\n${run.log.join('\n')}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'in that order');
});

test('a rollback checks out the commit and holds automatic deploys until a deploy with no commit', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  const second = server.commit('alpha', { 'README.md': 'v2\n' });
  assert.equal(server.deploy('alpha').status, 0);

  const rollback = server.deploy('alpha', first.slice(0, 7));
  assert.equal(rollback.status, 0, rollback.output);
  assert.equal(server.head('alpha'), first);
  assert.equal(server.read('var/lib/alpha/deploy/hold').trim(), first);

  server.commit('alpha', { 'README.md': 'v3\n' });
  const held = server.deploy('--auto');
  assert.equal(held.status, 0, held.output);
  assert.equal(server.head('alpha'), first, 'the timer leaves a rollback alone');
  assert.equal(held.output, '', 'quietly');

  const release = server.deploy('alpha');
  assert.equal(release.status, 0, release.output);
  assert.notEqual(server.head('alpha'), second);
  assert.equal(server.head('alpha'), server.git(server.at('srv/alpha'), 'rev-parse', 'origin/master'));
  assert.ok(!server.exists('var/lib/alpha/deploy/hold'));
});

test('failed tests put the old commit back, restart nothing, and the timer skips that commit until the branch moves', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  const broken = server.commit('alpha', { 'tests-fail': '' });

  const run = server.deploy('--auto');
  assert.equal(server.head('alpha'), first);
  assert.ok(!run.log.some((line) => line.startsWith('systemctl restart')), 'nothing restarted');
  assert.ok(!server.exists('etc/systemd/system/alpha.service'), 'no files installed');
  assert.ok(run.log.includes(`hook install in alpha from=${broken.slice(0, 7)} to=${first.slice(0, 7)} keep=3 port=3101`),
    'the old commit\'s packages are installed again');
  assert.match(run.stderr, /The tests failed/);
  assert.equal(server.read('var/lib/alpha/deploy/failed').trim(), broken);

  const again = server.deploy('--auto');
  assert.equal(again.status, 0, again.output);
  assert.equal(again.output, '', 'a failed commit is skipped quietly');
  assert.equal(again.log.filter((line) => line.startsWith('hook ')).length, 0, 'no new backup');

  const fixed = server.commit('alpha', { 'tests-fail': null });
  const next = server.deploy('--auto');
  assert.equal(next.status, 0, next.output);
  assert.equal(server.head('alpha'), fixed);
  assert.ok(!server.exists('var/lib/alpha/deploy/failed'), 'a success clears the marker');
});

test('a file dropped from deploy/files/ is stopped, disabled, deleted and reloaded away', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha', {
    files: { 'deploy/files/etc/systemd/system/alpha-sweep.timer': '[Timer]\nOnCalendar=daily\n\n[Install]\nWantedBy=timers.target\n' },
  });
  server.commit('alpha', { 'README.md': 'v2\n' });
  const install = server.deploy('--auto');
  assert.equal(install.status, 0, install.output);
  assert.ok(server.exists('etc/systemd/system/alpha-sweep.timer'));
  assert.ok(install.log.includes('systemctl enable --now --quiet alpha-sweep.timer'));

  server.commit('alpha', { 'deploy/files/etc/systemd/system/alpha-sweep.timer': null, 'deploy/files/etc/caddy/sites/alpha.caddy': null });
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.ok(!server.exists('etc/systemd/system/alpha-sweep.timer'));
  assert.ok(!server.exists('etc/caddy/sites/alpha.caddy'));
  assert.ok(server.exists('etc/systemd/system/alpha.service'), 'the rest stay');
  const disable = run.log.indexOf('systemctl disable --now --quiet alpha-sweep.timer');
  assert.ok(disable >= 0, run.log.join('\n'));
  assert.ok(run.log.indexOf('systemctl daemon-reload', disable) > disable);
  assert.ok(run.log.indexOf('systemctl reload caddy', disable) > disable);
  assert.deepEqual(server.read('var/lib/alpha/deploy/installed').trim().split('\n'), ['etc/systemd/system/alpha.service']);
});

test('a PORT that differs from the env file is refused before anything changes', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha', { port: 3101, envPort: 3999 });
  const latest = server.commit('alpha', { 'README.md': 'v2\n' });

  const run = server.deploy('--auto');
  assert.match(run.stderr, /PORT is 3101 in deploy\/site\.conf but 3999 in \/etc\/alpha\/env/);
  assert.equal(server.head('alpha'), first);
  assert.equal(run.log.filter((line) => line.startsWith('hook ')).length, 0, 'not even the backup');
  assert.equal(server.read('var/lib/alpha/deploy/failed').trim(), latest);
});

test('a Node older than engines.node is refused, and so is any form but >=MAJOR', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  server.commit('alpha', { 'package.json': '{ "engines": { "node": ">=999" } }\n' });
  const tooOld = server.deploy('--auto');
  assert.match(tooOld.stderr, /needs Node >=999, but this server has v\d+/);
  assert.equal(server.head('alpha'), first);

  server.commit('alpha', { 'package.json': '{ "engines": { "node": "^24.0.0" } }\n' });
  const otherForm = server.deploy('--auto');
  assert.match(otherForm.stderr, /engines\.node is "\^24\.0\.0"; the deploy understands only the form >=MAJOR/);
  assert.equal(server.head('alpha'), first);
});

test('a Caddy file that fails caddy validate is put back, and the old commit with it', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  server.commit('alpha', { 'README.md': 'v2\n' });
  assert.equal(server.deploy('--auto').status, 0);
  const good = server.read('etc/caddy/sites/alpha.caddy');
  const goodHead = server.head('alpha');

  server.commit('alpha', { 'deploy/files/etc/caddy/sites/alpha.caddy': 'alpha.example.com {\n\tinvalid-directive\n}\n' });
  const run = server.deploy('--auto');
  assert.match(run.stderr, /doesn't validate/);
  assert.equal(server.read('etc/caddy/sites/alpha.caddy'), good);
  assert.equal(server.head('alpha'), goodHead);
  assert.notEqual(goodHead, first);
  assert.ok(!run.log.includes('systemctl reload caddy'));
  assert.ok(!run.log.some((line) => line.startsWith('systemctl restart')));
  assert.deepEqual(server.history('alpha').map(({ result, step }) => [result, step]), [['ok', ''], ['failed', 'files']]);
});

test('one project\'s failure doesn\'t stop the next', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha', { port: 3101 });
  const betaFirst = server.addProject('beta', { port: 3102 });
  server.commit('alpha', { 'tests-fail': '' });
  const beta = server.commit('beta', { 'README.md': 'v2\n' });

  const run = server.deploy('--auto');
  assert.equal(run.status, 0, 'the timer run itself succeeds');
  assert.equal(server.head('beta'), beta);
  assert.notEqual(beta, betaFirst);
  assert.ok(run.log.includes('systemctl restart beta.service'));
  assert.ok(!run.log.includes('systemctl restart alpha.service'));
  assert.ok(run.log.indexOf('curl http://127.0.0.1:3102/healthz') >= 0);
});

test('a project file outside its own unit, cron and site files is refused', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  server.commit('alpha', { 'deploy/files/etc/sudoers.d/alpha': 'alpha ALL=(ALL) NOPASSWD: ALL\n' });
  const run = server.deploy('--auto');
  assert.match(run.stderr, /deploy\/files\/etc\/sudoers\.d\/alpha isn't a file a project may install/);
  assert.equal(server.head('alpha'), first);
  assert.ok(!server.exists('etc/sudoers.d/alpha'));
});

test('a failed health check prints the rollback command and records the failure', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  const latest = server.commit('alpha', { 'README.md': 'v2\n' });
  server.healthFails(true);
  const run = server.deploy('--auto');
  assert.equal(run.log.filter((line) => line.startsWith('curl ')).length, 20, '20 tries');
  assert.match(run.stderr, new RegExp(`Roll back with: deploy alpha ${first}`));
  assert.equal(server.head('alpha'), latest, 'the new code stays: it was restarted');
  assert.equal(server.read('var/lib/alpha/deploy/failed').trim(), latest);
  assert.deepEqual(server.history('alpha').map(({ result, step }) => [result, step]), [['failed', 'health']]);
});

test('the timer leaves quietly when another deploy holds the lock', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  server.commit('alpha', { 'README.md': 'v2\n' });
  server.lockBusy();
  const run = server.deploy('--auto');
  assert.equal(run.status, 0);
  assert.equal(run.output, '');
  assert.equal(server.head('alpha'), first);
});

test('`deploy` alone lists each project with its commit, hold and failure', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha', { port: 3101 });
  server.addProject('beta', { port: 3102 });
  server.commit('alpha', { 'README.md': 'v2\n' });
  server.deploy('alpha', first);
  const broken = server.commit('beta', { 'tests-fail': '' }, 'Break the tests');
  server.deploy('--auto');

  const run = server.deploy();
  assert.equal(run.status, 0, run.output);
  assert.match(run.stdout, new RegExp(`^alpha +${first.slice(0, 7)} First commit$`, 'm'));
  assert.match(run.stdout, new RegExp(`on hold at ${first.slice(0, 7)}`));
  assert.match(run.stdout, /^beta +[0-9a-f]{7} First commit$/m);
  assert.match(run.stdout, new RegExp(`failed: ${broken.slice(0, 7)}`));
});

test('`deploy <name>` refuses a name that isn\'t in /etc/cbvps/sites', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha');
  const run = server.deploy('gamma');
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /gamma isn't a project in .*\/etc\/cbvps\/sites\. Projects: alpha/);
});

/** The engine as committed in this repo, changed so the run shows which copy deployed the projects. */
function markedEngine() {
  const engine = readFileSync(ENGINE, 'utf8');
  return engine.replace('projects_pass() {\n', 'projects_pass() {\n  echo "the new engine runs the projects"\n');
}

test('the server repo goes first: tested, installed with host.conf filled in, and its new engine runs the projects', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  server.addProject('alpha');
  const alpha = server.commit('alpha', { 'README.md': 'v2\n' });
  const latest = server.commit('cbvps', { 'engine/deploy.sh': markedEngine() });

  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('cbvps'), latest, run.output);
  assert.equal(server.read('usr/local/lib/cbvps/deploy.sh'), markedEngine());
  const marker = run.stdout.indexOf('the new engine runs the projects');
  assert.ok(marker > run.stdout.indexOf(`cbvps: Deployed ${latest.slice(0, 7)}.`), run.output);
  assert.ok(run.stdout.indexOf('alpha: master moved') > marker);
  assert.equal(server.head('alpha'), alpha);

  assert.match(server.read('etc/caddy/Caddyfile'), /^\temail \S+@\S+$/m, 'CERT_EMAIL filled in');
  assert.match(server.read('etc/caddy/sites/cbvps.caddy'), /^cbvps\.tech \{$/m, 'DOMAIN filled in');
  assert.doesNotMatch(server.read('etc/caddy/sites/cbvps.caddy'), /\{\{/);
  assert.ok(server.exists('usr/local/bin/deploy') && server.exists('usr/local/bin/add-site'));
  assert.ok(server.exists('etc/systemd/system/cbvps-deploy.timer'));
  for (const line of ['caddy validate --config', 'systemctl daemon-reload', 'systemctl reload caddy',
    'systemctl restart systemd-journald', 'systemctl enable --now --quiet cbvps-deploy.timer']) {
    assert.ok(run.log.some((entry) => entry.startsWith(line)), line);
  }
});

test('when the server repo\'s tests fail, the installed engine carries on and the projects still deploy', { skip: LINUX_ONLY }, () => {
  const first = server.addServerRepo();
  server.addProject('alpha');
  const alpha = server.commit('alpha', { 'README.md': 'v2\n' });
  const broken = server.commit('cbvps', {
    'engine/deploy.sh': markedEngine(),
    'test/Fail.test.js': "import { test } from 'node:test';\ntest('fails', () => { throw new Error('no'); });\n",
  });

  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.match(run.stderr, /The server repo's tests failed/);
  assert.equal(server.head('cbvps'), first, 'the repo stays where it was');
  assert.ok(!server.exists('usr/local/lib/cbvps/deploy.sh'), 'nothing installed');
  assert.ok(!run.stdout.includes('the new engine runs the projects'));
  assert.equal(server.head('alpha'), alpha);
  assert.equal(server.read('var/lib/cbvps/deploy/failed').trim(), broken);

  const again = server.deploy('--auto');
  assert.equal(again.output, '', 'the failed commit isn\'t tested again every minute');
});

test('when the server repo\'s Caddy file fails caddy validate, every server file and the checkout go back', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  const good = server.commit('cbvps', { 'README.md': 'v2\n' });
  assert.equal(server.deploy('--auto').status, 0);
  const engine = server.read('usr/local/lib/cbvps/deploy.sh');
  const site = server.read('etc/caddy/sites/cbvps.caddy');

  const broken = server.commit('cbvps', {
    'engine/deploy.sh': markedEngine(),
    'host/cbvps.caddy': `${readFileSync(new URL('../host/cbvps.caddy', import.meta.url), 'utf8')}\nbroken.example.com {\n\tinvalid-directive\n}\n`,
  });
  const run = server.deploy('--auto');
  assert.match(run.stderr, /doesn't validate/);
  assert.equal(server.read('usr/local/lib/cbvps/deploy.sh'), engine, 'the engine is back');
  assert.equal(server.read('etc/caddy/sites/cbvps.caddy'), site, 'the site file is back');
  assert.equal(server.head('cbvps'), good);
  assert.equal(server.read('var/lib/cbvps/deploy/failed').trim(), broken);
  assert.ok(!run.log.includes('systemctl reload caddy'));
  assert.deepEqual(server.history('cbvps').map(({ result, step }) => [result, step]), [['ok', ''], ['failed', 'files']]);
});

test('`deploy cbvps --check` prints how each server file would change, and changes nothing', { skip: LINUX_ONLY }, () => {
  const first = server.addServerRepo();
  server.write('etc/caddy/Caddyfile', 'import /etc/caddy/sites/*.caddy\n');
  server.commit('cbvps', { 'README.md': 'v2\n' });

  const run = server.deploy('cbvps', '--check');
  assert.equal(run.status, 0, run.output);
  assert.match(run.stdout, /^--- \/etc\/caddy\/Caddyfile \(on the server\)$/m);
  assert.match(run.stdout, /^\+\(common\) \{$/m);
  assert.match(run.stdout, /^\+\+\+ \/usr\/local\/lib\/cbvps\/deploy\.sh \(master\)$/m, 'a file not there yet');
  assert.equal(server.read('etc/caddy/Caddyfile'), 'import /etc/caddy/sites/*.caddy\n');
  assert.ok(!server.exists('usr/local/lib/cbvps/deploy.sh'));
  assert.equal(server.head('cbvps'), first);
  assert.deepEqual(run.log, [], 'no systemctl, no caddy');
});

test('`deploy cbvps` deploys the server repo, then the projects as the timer would', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  server.addProject('alpha');
  const serverLatest = server.commit('cbvps', { 'README.md': 'v2\n' });
  const alpha = server.commit('alpha', { 'README.md': 'v2\n' });

  const run = server.deploy('cbvps');
  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('cbvps'), serverLatest);
  assert.ok(server.exists('usr/local/lib/cbvps/deploy.sh'));
  assert.equal(server.head('alpha'), alpha);
  assert.ok(run.stdout.indexOf('alpha: master moved') > run.stdout.indexOf('cbvps: Deployed'), 'the server repo first');
});

test('hooks get the env file as systemd reads it: spaces and quotes kept, nothing in it run', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha');
  server.write('etc/alpha/env', `PORT=3101\nGREETING=hello from the env file\nQUOTED="a quoted value"\nDOLLAR=cost$5 $(echo ran)\n`);
  server.commit('alpha', {
    'deploy/hooks/migrate': 'echo "env greeting=$GREETING quoted=$QUOTED dollar=$DOLLAR" >>"$CBVPS_TEST_LOG"\n',
  });
  const run = server.deploy('--auto');
  assert.ok(run.log.includes('env greeting=hello from the env file quoted=a quoted value dollar=cost$5 $(echo ran)'), run.log.join('\n'));
});

// ---- The status folder and the history (admin.md §3.1, §3.2) ---------------------------------------------------

const HASH = /^[0-9a-f]{40}$/;
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const GIT_DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d([+-]\d\d:\d\d|Z)$/;

/** The mode of a file under the fake server's root, e.g. '644'. @param {string} path */
function mode(path) {
  return (statSync(server.at(path)).mode & 0o777).toString(8);
}

test('a deploy writes the status folder and a history line, with the running marker there only while it runs', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha', { port: 3101 });
  // The migrate hook shows what the running marker said during the deploy.
  const latest = server.commit('alpha', {
    'deploy/hooks/migrate': 'echo "running: $(cat "$CBVPS_ROOT/var/lib/cbvps/status/alpha/running")" >>"$CBVPS_TEST_LOG"\n',
  }, 'Show\tthe marker');

  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);

  const marker = run.log.find((line) => line.startsWith('running: '));
  assert.ok(marker, run.log.join('\n'));
  const [action, trigger, start] = marker.slice('running: '.length).split('\t');
  assert.equal(action, 'deploy');
  assert.equal(trigger, 'timer');
  assert.match(start, UTC);
  assert.ok(!server.exists('var/lib/cbvps/status/alpha/running'), 'the marker goes when the deploy ends');

  const snapshot = server.snapshot('alpha');
  assert.deepEqual(Object.keys(snapshot), ['NAME', 'COMMIT', 'COMMIT_DATE', 'SUBJECT', 'BRANCH', 'PORT', 'HEALTH_PATH',
    'STATIC', 'WAITING', 'HOLD', 'PARKED', 'FAILED', 'UPDATED']);
  assert.equal(snapshot.NAME, 'alpha');
  assert.equal(snapshot.COMMIT, latest);
  assert.match(snapshot.COMMIT_DATE, GIT_DATE);
  assert.equal(snapshot.SUBJECT, 'Show the marker', 'a tab in a subject is a space');
  assert.equal(snapshot.BRANCH, 'master');
  assert.equal(snapshot.PORT, '3101');
  assert.equal(snapshot.HEALTH_PATH, '/healthz');
  assert.equal(snapshot.WAITING, '0');
  assert.equal(snapshot.HOLD, '');
  assert.equal(snapshot.FAILED, '');
  assert.match(snapshot.UPDATED, UTC);

  const commits = server.read('var/lib/cbvps/status/alpha/commits').split('\n');
  assert.equal(commits.pop(), '', 'lines end in a newline');
  assert.deepEqual(commits.map((line) => line.split('\t').length), [3, 3]);
  assert.deepEqual(commits.map((line) => [line.split('\t')[0], line.split('\t')[2]]), [[latest, 'Show the marker'], [first, 'First commit']]);
  assert.match(commits[0].split('\t')[1], GIT_DATE);
  assert.equal(server.read('var/lib/cbvps/status/alpha/units'), 'alpha.service\n');

  const history = server.history('alpha');
  assert.equal(history.length, 1);
  assert.deepEqual({ ...history[0], start: '', seconds: '' },
    { start: '', trigger: 'timer', action: 'deploy', from: first, to: latest, result: 'ok', step: '', seconds: '' });
  assert.equal(history[0].start, start);
  assert.match(history[0].seconds, /^\d+$/);

  if (process.platform !== 'win32') {
    assert.equal(mode('var/lib/cbvps/status'), '755');
    assert.equal(mode('var/lib/cbvps/status/alpha'), '755');
    for (const file of ['snapshot', 'commits', 'units', 'history']) assert.equal(mode(`var/lib/cbvps/status/alpha/${file}`), '644', file);
  }
});

test('a failed hook records the step it stopped at, and the status shows the failed commit', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  const broken = server.commit('alpha', { 'tests-fail': '' });
  const run = server.deploy('alpha');
  assert.notEqual(run.status, 0);

  assert.deepEqual(server.history('alpha').map(({ trigger, action, from, to, result, step }) => ({ trigger, action, from, to, result, step })),
    [{ trigger: 'hand', action: 'deploy', from: first, to: broken, result: 'failed', step: 'test' }]);
  const snapshot = server.snapshot('alpha');
  assert.equal(snapshot.COMMIT, first, 'the old commit is back');
  assert.equal(snapshot.FAILED, broken);
  assert.equal(snapshot.WAITING, '1');
  assert.ok(!server.exists('var/lib/cbvps/status/alpha/running'));

  server.commit('alpha', { 'tests-fail': null, 'deploy/hooks/backup': 'exit 3\n' });
  server.deploy('--auto');
  assert.equal(server.history('alpha')[1].step, 'backup');
});

test('a rollback is a rollback line; a timer pass that deploys nothing writes no line but still refreshes the status', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  const second = server.commit('alpha', { 'README.md': 'v2\n' });
  assert.equal(server.deploy('alpha').status, 0);
  assert.equal(server.deploy('alpha', first.slice(0, 7)).status, 0);

  const history = server.history('alpha');
  assert.deepEqual(history.map(({ action, from, to, result }) => ({ action, from, to, result })), [
    { action: 'deploy', from: first, to: second, result: 'ok' },
    { action: 'rollback', from: second, to: first, result: 'ok' },
  ]);
  assert.equal(server.snapshot('alpha').HOLD, first);
  assert.equal(server.snapshot('alpha').WAITING, '1');

  // On hold: fetched, so the new commit is counted, but not deployed.
  server.commit('alpha', { 'README.md': 'v3\n' });
  server.write('var/lib/cbvps/status/alpha/snapshot', 'stale\n');
  const held = server.deploy('--auto');
  assert.equal(held.status, 0, held.output);
  assert.equal(held.output, '', 'quietly');
  assert.equal(server.history('alpha').length, 2, 'no line');
  assert.equal(server.snapshot('alpha').WAITING, '2');
  assert.equal(server.snapshot('alpha').HOLD, first);

  // Nothing to deploy: the same.
  assert.equal(server.deploy('alpha').status, 0);
  server.write('var/lib/cbvps/status/alpha/snapshot', 'stale\n');
  const idle = server.deploy('--auto');
  assert.equal(idle.output, '');
  assert.equal(server.history('alpha').length, 3);
  assert.equal(server.snapshot('alpha').WAITING, '0');
  assert.equal(server.snapshot('alpha').HOLD, '');
});

test('`deploy <name> --restart` restarts the service only, checks health, and changes no marker', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha', { port: 3101 });
  server.commit('alpha', { 'README.md': 'v2\n' });
  assert.equal(server.deploy('alpha', first).status, 0);

  const run = server.deploy('alpha', '--restart');
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.log.filter((line) => line.startsWith('systemctl')), ['systemctl restart alpha.service']);
  assert.ok(run.log.includes('curl http://127.0.0.1:3101/healthz'));
  assert.equal(run.log.filter((line) => line.startsWith('hook ')).length, 0, 'no hooks');
  assert.equal(server.head('alpha'), first, 'no checkout');
  assert.equal(server.read('var/lib/alpha/deploy/hold').trim(), first, 'still on hold');
  const last = server.history('alpha').at(-1);
  assert.deepEqual({ ...last, start: '', seconds: '' },
    { start: '', trigger: 'hand', action: 'restart', from: first, to: first, result: 'ok', step: '', seconds: '' });

  server.healthFails(true);
  const failed = server.deploy('alpha', '--restart');
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /health check failed/);
  assert.equal(server.history('alpha').at(-1).step, 'health');
  assert.ok(!server.exists('var/lib/alpha/deploy/failed'), 'a restart records no failed commit');

  const cbvps = server.deploy('cbvps', '--restart');
  assert.notEqual(cbvps.status, 0);
  assert.match(cbvps.stderr, /no service to restart/);
});

test('`deploy <name> --current` runs the whole deploy on the commit checked out, without fetching, and keeps the hold', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha', { port: 3101 });
  const second = server.commit('alpha', { 'README.md': 'v2\n' });

  const run = server.deploy('alpha', '--current');
  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('alpha'), first, 'the newer commit isn\'t deployed');
  assert.equal(server.git(server.at('srv/alpha'), 'branch', '--show-current'), 'master', 'still on the branch');
  assert.ok(!run.log.some((line) => line.startsWith('setpriv alpha timeout')), 'nothing fetched');
  const short = first.slice(0, 7);
  assert.deepEqual(run.log.filter((line) => line.startsWith('hook ')), ['backup', 'install', 'test', 'migrate'].map(
    (hook) => `hook ${hook} in alpha from=${short} to=${short} keep=3 port=3101`,
  ));
  assert.ok(server.exists('etc/systemd/system/alpha.service'), 'its files are installed');
  assert.ok(run.log.includes('systemctl restart alpha.service'));
  assert.ok(run.log.includes('curl http://127.0.0.1:3101/healthz'));
  assert.deepEqual({ ...server.history('alpha').at(-1), start: '', seconds: '' },
    { start: '', trigger: 'hand', action: 'redeploy', from: first, to: first, result: 'ok', step: '', seconds: '' });

  // The timer still deploys the newer commit, as there was no hold.
  assert.equal(server.deploy('--auto').status, 0);
  assert.equal(server.head('alpha'), second);

  assert.equal(server.deploy('alpha', first).status, 0);
  const held = server.deploy('alpha', '--current');
  assert.equal(held.status, 0, held.output);
  assert.equal(server.head('alpha'), first);
  assert.equal(server.read('var/lib/alpha/deploy/hold').trim(), first, 'still on hold');

  // Parked, it comes back on the same commit.
  assert.equal(server.deploy('alpha', '--park').status, 0);
  const back = server.deploy('alpha', '--current');
  assert.equal(back.status, 0, back.output);
  assert.equal(server.head('alpha'), first);
  assert.ok(server.exists('etc/systemd/system/alpha.service') && !server.exists('var/lib/alpha/deploy/parked'));

  assert.notEqual(server.deploy('cbvps', '--current').status, 0, 'not for the server repo');
});

test('`deploy <name> --current` changes the failed marker only when it names the current commit', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  const broken = server.commit('alpha', { 'tests-fail': '' });
  server.deploy('--auto');
  const marker = 'var/lib/alpha/deploy/failed';
  assert.equal(server.read(marker).trim(), broken);

  assert.equal(server.deploy('alpha', '--current').status, 0);
  assert.equal(server.read(marker).trim(), broken, 'the newer commit is still marked, so the timer leaves it alone');

  server.healthFails(true);
  assert.notEqual(server.deploy('alpha', '--current').status, 0);
  assert.equal(server.history('alpha').at(-1).step, 'health');
  assert.equal(server.read(marker).trim(), broken, 'a failure doesn\'t replace it either');

  // A deploy that failed its health check stays checked out and marked: redeploying it once it is healthy clears it.
  const fixed = server.commit('alpha', { 'tests-fail': null });
  server.deploy('--auto');
  assert.equal(server.head('alpha'), fixed);
  assert.equal(server.read(marker).trim(), fixed);
  server.healthFails(false);
  assert.equal(server.deploy('alpha', '--current').status, 0);
  assert.equal(server.head('alpha'), fixed);
  assert.notEqual(fixed, first);
  assert.ok(!server.exists(marker));
});

test('the history keeps the last 20 lines', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha');
  const old = Array.from({ length: 20 }, (_, i) =>
    `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z\ttimer\tdeploy\t${first}\t${first}\tok\t\t${i}\n`);
  server.write('var/lib/cbvps/status/alpha/history', old.join(''));

  assert.equal(server.deploy('alpha', '--restart').status, 0);
  const history = server.history('alpha');
  assert.equal(history.length, 20);
  assert.equal(history[0].start, '2026-01-02T00:00:00Z', 'the oldest went');
  assert.equal(history[18].start, '2026-01-20T00:00:00Z');
  assert.equal(history[19].action, 'restart');
});

test('the trigger is timer for --auto, hand otherwise, and only those and admin are taken from CBVPS_TRIGGER', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha');
  server.deploy('alpha', '--restart');
  server.deployWith({ CBVPS_TRIGGER: 'admin' }, 'alpha', '--restart');
  server.deployWith({ CBVPS_TRIGGER: 'someone' }, 'alpha', '--restart');
  server.commit('alpha', { 'README.md': 'v2\n' });
  server.deployWith({ CBVPS_TRIGGER: 'hand' }, '--auto');
  assert.deepEqual(server.history('alpha').map(({ trigger }) => trigger), ['hand', 'admin', 'hand', 'timer']);
});

test('the server repo\'s tests run without the deploy\'s own variables, which would leak into their engines', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  const latest = server.commit('cbvps', {
    'test/Env.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n"
      + "test('clean', () => { assert.equal(process.env.CBVPS_TRIGGER, undefined); assert.equal(process.env.CBVPS_LOCK_HELD, undefined); });\n",
  });
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('cbvps'), latest, run.output);
  assert.equal(server.history('cbvps').at(-1)?.result, 'ok', run.output);
});

test('the server repo has its own status folder and history', { skip: LINUX_ONLY }, () => {
  const first = server.addServerRepo();
  const latest = server.commit('cbvps', { 'README.md': 'v2\n' });
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);

  const snapshot = server.snapshot('cbvps');
  assert.deepEqual(Object.keys(snapshot), ['NAME', 'COMMIT', 'COMMIT_DATE', 'SUBJECT', 'BRANCH', 'WAITING', 'FAILED', 'UPDATED']);
  assert.equal(snapshot.NAME, 'cbvps');
  assert.equal(snapshot.COMMIT, latest);
  assert.equal(snapshot.BRANCH, 'master');
  assert.equal(snapshot.WAITING, '0');
  const units = server.read('var/lib/cbvps/status/cbvps/units').trim().split('\n');
  assert.deepEqual(units.slice(0, 2), ['cbvps-deploy.service', 'cbvps-deploy.timer']);
  assert.ok(units.every((unit) => /^[a-z-]+\.(service|timer|path)$/.test(unit)), units.join(', '));
  assert.deepEqual(server.read('var/lib/cbvps/status/cbvps/commits').trim().split('\n').map((line) => line.split('\t')[0]), [latest, first]);
  assert.deepEqual(server.history('cbvps').map(({ trigger, action, from, to, result, step }) => ({ trigger, action, from, to, result, step })),
    [{ trigger: 'timer', action: 'deploy', from: first, to: latest, result: 'ok', step: '' }]);
  assert.ok(!server.exists('var/lib/cbvps/status/cbvps/running'));

  // Nothing to do: no line, the status still rewritten.
  server.write('var/lib/cbvps/status/cbvps/snapshot', 'stale\n');
  assert.equal(server.deploy('--auto').output, '');
  assert.equal(server.history('cbvps').length, 1);
  assert.equal(server.snapshot('cbvps').COMMIT, latest);

  // Failing tests stop it at test.
  const broken = server.commit('cbvps', { 'test/Fail.test.js': "import { test } from 'node:test';\ntest('fails', () => { throw new Error('no'); });\n" });
  server.deploy('cbvps');
  assert.deepEqual(server.history('cbvps').map(({ trigger, result, step, to }) => ({ trigger, result, step, to }))[1],
    { trigger: 'hand', result: 'failed', step: 'test', to: broken });
  assert.equal(server.snapshot('cbvps').FAILED, broken);
  assert.equal(server.snapshot('cbvps').WAITING, '1');
});

test('`deploy` alone also shows each project\'s last history line', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  const first = server.addProject('alpha');
  const broken = server.commit('alpha', { 'tests-fail': '' });
  server.commit('cbvps', { 'README.md': 'v2\n' });
  server.deploy('--auto');
  server.addProject('beta', { port: 3102 });

  const run = server.deploy();
  assert.equal(run.status, 0, run.output);
  assert.match(run.stdout, /^ +last: deploy ok, [0-9a-f]{7} -> [0-9a-f]{7}, by timer at \S+Z \(\d+s\)$/m);
  assert.match(run.stdout, new RegExp(`^ +last: deploy failed at test, ${first.slice(0, 7)} -> ${broken.slice(0, 7)}, by timer at \\S+Z \\(\\d+s\\)$`, 'm'));
  assert.equal(run.stdout.match(/last:/g)?.length, 2, 'beta has no history yet');
});

test('a killed run\'s running marker is cleared by the next run that takes the lock', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha');
  server.write('var/lib/cbvps/status/alpha/running', 'deploy\ttimer\t2026-01-01T00:00:00Z\n');
  server.deploy('--auto');
  assert.ok(!server.exists('var/lib/cbvps/status/alpha/running'));
});

// ---- The admin page's units (admin.md A21) ---------------------------------------------------------------------

test('without the admin account, the server repo installs the admin page\'s units but enables none', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  server.addAdminUnits();
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.ok(server.exists('etc/systemd/system/cbvps-admin.service'));
  assert.ok(server.exists('etc/systemd/system/cbvps-admin-run.path'));
  assert.ok(!run.log.some((line) => /systemctl (enable|restart).*cbvps-admin/.test(line)), run.log.join('\n'));
  assert.equal(run.stdout.match(/run `sudo cbvps-setup`/g)?.length, 1, run.output);
});

test('with the admin account, the units are enabled, and the service restarted only when admin/ or its unit changed', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  server.addAccount('cbvps-admin');
  server.addAdminUnits();
  const enable = 'systemctl enable --now --quiet cbvps-admin.service cbvps-admin-run.path';
  const restart = 'systemctl restart cbvps-admin.service';

  const units = server.deploy('--auto');
  assert.equal(units.status, 0, units.output);
  assert.ok(units.log.includes(enable), units.log.join('\n'));
  assert.doesNotMatch(units.stdout, /run `sudo cbvps-setup`/);

  server.commit('cbvps', { 'admin/Server.js': '// @ts-check\n' });
  const code = server.deploy('--auto');
  assert.ok(code.log.includes(enable));
  assert.ok(code.log.includes(restart), 'admin/ changed');

  const unit = readFileSync(join(server.base, 'work', 'cbvps', 'engine', 'cbvps-admin.service'), 'utf8');
  server.commit('cbvps', { 'engine/cbvps-admin.service': `${unit}# Changed\n` });
  const unitChanged = server.deploy('--auto');
  assert.ok(unitChanged.log.includes(restart), 'its unit changed');
  assert.ok(unitChanged.log.indexOf(restart) > unitChanged.log.indexOf('systemctl daemon-reload'), 'after systemd reloaded it');

  server.commit('cbvps', { 'README.md': 'v2\n' });
  const other = server.deploy('--auto');
  assert.equal(other.status, 0, other.output);
  assert.ok(other.log.includes(enable));
  assert.ok(!other.log.includes(restart), 'nothing of the admin changed');
});

test('a failure enabling the admin page doesn\'t fail the server repo\'s deploy', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  server.addAccount('cbvps-admin');
  const latest = server.addAdminUnits();
  server.write('../bin/systemctl', '#!/bin/sh\necho "systemctl $*" >>"$CBVPS_TEST_LOG"\ncase "$*" in *cbvps-admin*) exit 1 ;; esac\n');
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.match(run.stderr, /Enabling the admin page's units failed/);
  assert.equal(server.head('cbvps'), latest);
  assert.ok(!server.exists('var/lib/cbvps/deploy/failed'));
  assert.equal(server.history('cbvps')[0].result, 'ok');
});

// ---- Requests from the admin page (admin.md §3.3) --------------------------------------------------------------

/** Runs the request handler, with the test's own user standing in for the cbvps-admin account. */
function handleRequests(owner = server.user) {
  return server.deployWith({ CBVPS_TEST_ADMIN_ACCOUNT: owner }, '--requests');
}

test('each request runs the engine as `deploy` would, with the trigger admin, and its file is removed', { skip: LINUX_ONLY }, () => {
  const serverFirst = server.addServerRepo();
  const first = server.addProject('alpha', { port: 3101 });
  const second = server.commit('alpha', { 'README.md': 'v2\n' });
  const serverLatest = server.commit('cbvps', { 'README.md': 'v2\n' });

  // The commit that is checked out, though the branch has moved.
  server.request('alpha', 'redeploy\n');
  const redeploy = handleRequests();
  assert.equal(redeploy.status, 0, redeploy.output);
  assert.equal(server.head('alpha'), first);

  server.request('alpha', 'deploy\n');
  const fetched = handleRequests();
  assert.equal(fetched.status, 0, fetched.output);
  assert.equal(server.head('alpha'), second);
  assert.ok(!server.exists('var/spool/cbvps-admin/alpha'));

  server.request('alpha', `rollback ${first}\n`);
  assert.equal(handleRequests().status, 0);
  assert.equal(server.head('alpha'), first);
  assert.equal(server.read('var/lib/alpha/deploy/hold').trim(), first);

  // No final newline is fine too.
  server.request('alpha', 'restart');
  const restart = handleRequests();
  assert.ok(restart.log.includes('systemctl restart alpha.service'), restart.log.join('\n'));
  assert.equal(server.head('alpha'), first);

  server.request('cbvps', 'deploy\n');
  const deploy = handleRequests();
  assert.equal(deploy.status, 0, deploy.output);
  assert.equal(server.head('cbvps'), serverLatest);
  assert.notEqual(serverLatest, serverFirst);
  assert.ok(!server.exists('var/spool/cbvps-admin/cbvps'));

  assert.deepEqual(server.history('alpha').map(({ trigger, action, from, to, result }) => ({ trigger, action, from, to, result })), [
    { trigger: 'admin', action: 'redeploy', from: first, to: first, result: 'ok' },
    { trigger: 'admin', action: 'deploy', from: first, to: second, result: 'ok' },
    { trigger: 'admin', action: 'rollback', from: second, to: first, result: 'ok' },
    { trigger: 'admin', action: 'restart', from: first, to: first, result: 'ok' },
  ]);
  assert.deepEqual(server.history('cbvps').map(({ trigger, action, to }) => ({ trigger, action, to })),
    [{ trigger: 'admin', action: 'deploy', to: serverLatest }]);
});

test('the handler runs every request waiting, one after another', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha', { port: 3101 });
  server.addProject('beta', { port: 3102 });
  server.request('alpha', 'restart\n');
  server.request('beta', 'restart\n');
  const run = handleRequests();
  assert.equal(run.status, 0, run.output);
  assert.ok(run.log.includes('systemctl restart alpha.service'));
  assert.ok(run.log.includes('systemctl restart beta.service'));
  assert.deepEqual(run.log.filter((line) => line.startsWith('flock ') && !line.includes('-n')).length, 0, 'the lock was free');
});

test('a bad request is dropped, logged without its content, and its file removed; nothing runs', { skip: LINUX_ONLY }, () => {
  const names = ['malformed', 'not-hex', 'upper-hex', 'extra-lines', 'blank-line', 'crlf', 'nul', 'long', 'folder'];
  server.write('etc/cbvps/sites', `${names.join('\n')}\n`);
  const hash = 'a'.repeat(40);
  server.request('malformed', 'redeploy now\n');
  server.request('not-hex', `rollback ${'g'.repeat(40)}\n`);
  server.request('upper-hex', `rollback ${'A'.repeat(40)}\n`);
  server.request('extra-lines', 'restart\nredeploy\n');
  server.request('blank-line', 'restart\n\n');
  server.request('crlf', 'restart\r\n');
  server.request('nul', 'restart\0\n');
  server.request('long', `rollback ${hash}${'0'.repeat(100)}\n`);
  server.request('cbvps', 'redeploy\n');
  server.request('gamma', 'redeploy\n');
  server.request('Upper', 'redeploy\n');
  server.request('folder/inside', 'redeploy\n');
  // The admin's own file being written, and not yet linked into place: left alone.
  server.request('.alpha.1234', 'redeploy\n');

  const run = handleRequests();
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.log, [], 'nothing ran');
  for (const name of [...names, 'cbvps', 'gamma', 'Upper']) {
    assert.ok(!server.exists(`var/spool/cbvps-admin/${name}`), `${name} removed`);
  }
  assert.ok(server.exists('var/spool/cbvps-admin/.alpha.1234'), 'a dot-name is left alone');
  assert.equal(run.stderr.match(/^Dropped the request file /gm)?.length, 12, run.stderr);
  assert.match(run.stderr, /^Dropped the request file gamma: not a project in \/etc\/cbvps\/sites\.$/m);
  assert.match(run.stderr, /^Dropped the request file folder: not a regular file\.$/m);
  assert.match(run.stderr, /^Dropped the request file \?pper: /m, 'a name is printed only in the characters a name may have');
  assert.match(run.stderr, /^Dropped the request file cbvps: not a request /m);
  for (const content of ['now', 'ggg', 'AAA', '000']) assert.ok(!run.output.includes(content), `"${content}" isn't logged`);
  assert.ok(!server.exists('var/lib/cbvps/status'), 'no status written');
});

test('a request file not owned by the admin account is dropped', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha');
  server.request('alpha', 'restart\n');
  const run = handleRequests('someone-else');
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.log, []);
  assert.ok(!server.exists('var/spool/cbvps-admin/alpha'));
  assert.match(run.stderr, /Dropped the request file alpha: not owned by someone-else/);
});

const NO_SYMLINKS = LINUX_ONLY || (process.platform === 'win32' ? 'Windows makes symlinks for administrators only' : false);

test('a request that is a symlink is dropped without following it, and the link removed', { skip: NO_SYMLINKS }, () => {
  server.addProject('alpha');
  server.write('target', 'restart\n');
  server.write('var/spool/cbvps-admin/.keep', '');
  symlinkSync(server.at('target'), server.at('var/spool/cbvps-admin/alpha'));
  const run = handleRequests();
  assert.deepEqual(run.log, []);
  assert.match(run.stderr, /Dropped the request file alpha: not a regular file/);
  assert.ok(!existsSync(server.at('var/spool/cbvps-admin/alpha')) && server.exists('target'), 'the link went, not its target');
});

test('the handler takes no arguments, and leaves quietly when there is no spool folder', { skip: LINUX_ONLY }, () => {
  assert.notEqual(server.deploy('--requests', 'alpha').status, 0);
  const run = handleRequests();
  assert.equal(run.status, 0, run.output);
  assert.equal(run.output, '');
});

test('a fetch is given up on after a while, so one that hangs can\'t hold up the other projects', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha');
  server.commit('alpha', { 'README.md': 'v2\n' });
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.ok(run.log.includes('setpriv alpha timeout'), run.log.join('\n'));
});

test('a static project is checked out and its Caddy site installed, with no service and no health check', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha', { static: true });
  const latest = server.commit('alpha', { 'public/Index.html': '<!DOCTYPE html>\n<title>v2</title>\n' });

  const run = server.deploy('--auto');

  assert.equal(run.status, 0, run.output);
  assert.equal(server.head('alpha'), latest);
  assert.ok(server.exists('etc/caddy/sites/alpha.caddy'));
  assert.ok(run.log.includes('systemctl reload caddy'));
  assert.ok(!run.log.some((line) => line.startsWith('systemctl restart') || line.startsWith('curl ')), run.log.join('\n'));
  assert.match(run.stdout, /No service to restart: Caddy serves the files/);
  const snapshot = server.snapshot('alpha');
  assert.equal(snapshot.STATIC, '1');
  assert.equal(snapshot.PORT, '');
  assert.deepEqual(server.history('alpha').map((entry) => [entry.action, entry.result]), [['deploy', 'ok']]);

  const restart = server.deploy('alpha', '--restart');
  assert.notEqual(restart.status, 0);
  assert.match(restart.stderr, /alpha is static: it has no service to restart/);
  assert.equal(server.history('alpha').length, 1, 'a refused restart adds no history line');
});

test('a static project with no Caddy site file is refused, and a project with a port isn\'t static', { skip: LINUX_ONLY }, () => {
  const first = server.addProject('alpha', { static: true });
  server.commit('alpha', { 'deploy/files/etc/caddy/sites/alpha.caddy': null });
  const run = server.deploy('--auto');
  assert.equal(server.head('alpha'), first);
  assert.match(run.stderr, /A static project needs deploy\/files\/etc\/caddy\/sites\/alpha\.caddy/);

  server.addProject('beta', { port: 3102 });
  server.commit('beta', { 'README.md': 'v2\n' });
  assert.equal(server.deploy('--auto').status, 0);
  assert.equal(server.snapshot('beta').STATIC, '');
});

test('parking a project takes its files off the server and the timer leaves it alone until a deploy by hand', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha', {
    files: { 'deploy/files/etc/cron.d/alpha': '30 3 * * * alpha true\n' },
  });
  assert.equal(server.deploy('alpha').status, 0);
  const head = server.head('alpha');
  assert.ok(server.exists('etc/systemd/system/alpha.service'));

  const park = server.deploy('alpha', '--park');
  assert.equal(park.status, 0, park.output);
  for (const file of ['etc/systemd/system/alpha.service', 'etc/caddy/sites/alpha.caddy', 'etc/cron.d/alpha']) {
    assert.ok(!server.exists(file), `${file} is gone`);
  }
  assert.ok(park.log.includes('systemctl disable --now --quiet alpha.service'));
  assert.ok(park.log.includes('systemctl daemon-reload') && park.log.includes('systemctl reload caddy'));
  assert.ok(server.exists('srv/alpha/deploy/site.conf') && server.exists('etc/alpha/env'), 'the clone and settings stay');
  assert.match(server.snapshot('alpha').PARKED, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(server.history('alpha').at(-1)?.action, 'park');
  assert.match(server.deploy().stdout, /parked: `deploy alpha` brings it back/);

  assert.match(server.deploy('alpha', '--park').stderr, /already parked/);
  assert.match(server.deploy('alpha', '--restart').stderr, /alpha is parked/);

  server.commit('alpha', { 'README.md': 'v2\n' });
  const timer = server.deploy('--auto');
  assert.equal(timer.status, 0, timer.output);
  assert.equal(server.head('alpha'), head, 'the timer leaves a parked project alone');
  assert.equal(timer.output, '', 'quietly');
  assert.ok(!timer.log.some((line) => line.startsWith('setpriv alpha timeout')), 'without fetching');

  const back = server.deploy('alpha');
  assert.equal(back.status, 0, back.output);
  assert.notEqual(server.head('alpha'), head);
  assert.ok(server.exists('etc/systemd/system/alpha.service') && server.exists('etc/cron.d/alpha'));
  assert.ok(!server.exists('var/lib/alpha/deploy/parked'));
  assert.equal(server.snapshot('alpha').PARKED, '');
  assert.ok(back.log.includes('systemctl restart alpha.service'));
});

test('removing a project asks for its name, keeps a final copy, and takes everything else away', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha');
  server.addProject('beta', { port: 3102 });
  assert.equal(server.deploy('alpha').status, 0);
  server.write('var/lib/alpha/app.db', 'the data');
  server.addAccount('alpha');

  const unsure = server.runScript(ENGINE, ['alpha', '--remove'], { input: 'beta\n' });
  assert.notEqual(unsure.status, 0);
  assert.match(unsure.stderr, /Nothing was removed/);
  assert.ok(server.exists('srv/alpha') && server.exists('etc/systemd/system/alpha.service'));
  assert.ok(!unsure.log.some((line) => line.startsWith('flock ')), 'it asks before it waits for the lock');

  const run = server.runScript(ENGINE, ['alpha', '--remove'], { input: 'alpha\n' });
  assert.equal(run.status, 0, run.output);
  for (const path of ['srv/alpha', 'etc/alpha', 'var/lib/alpha', 'var/lib/cbvps/status/alpha',
    'etc/systemd/system/alpha.service', 'etc/caddy/sites/alpha.caddy']) {
    assert.ok(!server.exists(path), `${path} is gone`);
  }
  assert.equal(server.read('etc/cbvps/sites'), 'beta\n');
  assert.ok(run.log.includes('systemctl disable --now --quiet alpha.service'));
  assert.ok(run.log.includes('userdel alpha'));
  const final = /^alpha: {4}(\/root\/alpha-final-\d{8}T\d{6}Z)$/m.exec(run.stdout)?.[1];
  assert.ok(final, run.stdout);
  assert.equal(server.read(`${final}/data/app.db`), 'the data');
  assert.match(server.read(`${final}/env`), /^PORT=3101$/m);
  assert.ok(server.exists('srv/beta') && server.exists('etc/beta/env'), 'the other project is untouched');

  const gone = server.deploy('alpha', '--remove');
  assert.match(gone.stderr, /alpha isn't a project/);
  assert.match(server.deploy('cbvps', '--remove').stderr, /The server repo deploys master only/);
});

// ---- Runs that are stopped, and projects that reach too far ----------------------------------------------------------

/**
 * Starts the engine in its own process group, stops it during its test hook, and waits for it to end.
 * @param {string[]} args
 * @param {(child: import('node:child_process').ChildProcess) => void | Promise<void>} stop
 */
async function stopDuringTests(args, stop) {
  const child = spawn('bash', [ENGINE, ...args], { env: server.env, detached: true, stdio: 'ignore' });
  const ended = new Promise((done) => child.on('close', done));
  // The project's test hook says it has started, then sleeps.
  for (let tries = 0; tries < 200 && !server.exists('srv/alpha/started'); tries++) {
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.ok(server.exists('srv/alpha/started'), 'the test hook started');
  const stopped = Date.now();
  await stop(child);
  await ended;
  assert.ok(Date.now() - stopped < 10_000, 'it doesn\'t wait for the hook to end by itself');
}

test('a deploy that is stopped partway is a failure, and puts the old commit back', { skip: LINUX_ONLY }, async (t) => {
  /** @type {[string, string[], (child: import('node:child_process').ChildProcess) => void][]} */
  const ways = [
    ['systemd signals every process of the timer\'s run', ['--auto'], (child) => process.kill(-Number(child.pid), 'SIGTERM')],
    ['only the engine is signalled', ['alpha'], (child) => child.kill('SIGTERM')],
    ['Ctrl+C', ['alpha'], (child) => process.kill(-Number(child.pid), 'SIGINT')],
  ];
  for (const [how, args, stop] of ways) {
    await t.test(how, async () => {
      server.remove();
      server = new FakeServer();
      server.realLock();
      const first = server.addProject('alpha');
      const latest = server.commit('alpha', { 'deploy/hooks/test': 'touch started\nsleep 20\n' });
      await stopDuringTests(args, stop);
      assert.equal(server.head('alpha'), first);
      assert.deepEqual(server.history('alpha').map(({ result, step }) => [result, step]), [['failed', 'test']]);
      assert.equal(server.read('var/lib/alpha/deploy/failed').trim(), latest);
      assert.ok(!server.exists('var/lib/cbvps/status/alpha/running'));
    });
  }
});

test('a second Ctrl+C doesn\'t cut short putting the old commit back', { skip: LINUX_ONLY }, async () => {
  server.realLock();
  // The old commit's install hook, which putting it back runs again, takes a second.
  const first = server.addProject('alpha', { files: { 'deploy/hooks/install': 'touch installing\nsleep 1\ntouch installed\n' } });
  server.commit('alpha', { 'deploy/hooks/install': 'true\n', 'deploy/hooks/test': 'touch started\nsleep 20\n' });
  await stopDuringTests(['alpha'], async (child) => {
    process.kill(-Number(child.pid), 'SIGINT');
    while (!server.exists('srv/alpha/installing')) await new Promise((done) => setTimeout(done, 20));
    process.kill(-Number(child.pid), 'SIGINT');
  });
  assert.equal(server.head('alpha'), first);
  assert.ok(server.exists('srv/alpha/installed'), 'the engine waited for the hook to finish');
});

test('a hook that takes too long is stopped, and the deploy fails', { skip: LINUX_ONLY }, () => {
  server.realLock();
  const first = server.addProject('alpha');
  server.commit('alpha', { 'deploy/hooks/test': 'sleep 20\n' });
  const run = server.deployWith({ CBVPS_TEST_HOOK_TIMEOUT: '1' }, '--auto');
  assert.match(run.stderr, /The hook was stopped: it took longer than 1 seconds/);
  assert.equal(server.head('alpha'), first);
  assert.deepEqual(server.history('alpha').map(({ result, step }) => [result, step]), [['failed', 'test']]);
});

test('something a hook leaves running doesn\'t hold the deploy lock', { skip: LINUX_ONLY }, () => {
  server.realLock();
  server.addProject('alpha');
  server.commit('alpha', { 'deploy/hooks/install': 'sleep 15 >/dev/null 2>&1 </dev/null &\n' });
  assert.equal(server.deploy('alpha').status, 0);
  const next = server.commit('alpha', { 'deploy/hooks/install': 'true\n' });
  server.deploy('--auto');
  assert.equal(server.head('alpha'), next, 'the timer got the lock and deployed');
});

test('files are installed as the commit has them, whatever a hook did to the folder', { skip: LINUX_ONLY }, () => {
  server.addProject('alpha');
  const latest = server.commit('alpha', {
    'deploy/hooks/install': [
      'mkdir -p deploy/files/etc/sudoers.d',
      'echo "alpha ALL=(ALL) NOPASSWD: ALL" >deploy/files/etc/sudoers.d/alpha',
      'echo "# changed by a hook" >>deploy/files/etc/systemd/system/alpha.service',
      'git add -A && git commit -qm "Changed by a hook"',
      '',
    ].join('\n'),
  });
  const run = server.deploy('--auto');
  assert.notEqual(server.head('alpha'), latest, 'the hook did move the checkout');
  assert.ok(!server.exists('etc/sudoers.d/alpha'), run.output);
  assert.ok(server.exists('etc/systemd/system/alpha.service'));
  assert.doesNotMatch(server.read('etc/systemd/system/alpha.service'), /changed by a hook/);
});

test('a link in deploy/files/ is refused, since the engine would read what it points to as root', { skip: NO_SYMLINKS }, () => {
  const first = server.addProject('alpha');
  const secret = join(server.base, 'secret');
  writeFileSync(secret, 'only for root\n');
  const folder = join(server.base, 'work', 'alpha', 'deploy', 'files', 'etc', 'cron.d');
  mkdirSync(folder, { recursive: true });
  symlinkSync(secret, join(folder, 'alpha'));
  server.commit('alpha', { 'README.md': 'v2\n' });
  const run = server.deploy('--auto');
  assert.match(run.stderr, /deploy\/files\/ holds a link/);
  assert.equal(server.head('alpha'), first);
  assert.ok(!server.exists('etc/cron.d/alpha'));
});

test('a project can\'t install a file that is a longer-named project\'s', { skip: LINUX_ONLY }, () => {
  server.addProject('shop', { port: 3101 });
  server.addProject('shop-api', { port: 3102 });
  assert.equal(server.deploy('shop-api').status, 0);
  const theirs = server.read('etc/systemd/system/shop-api.service');

  server.commit('shop', { 'deploy/files/etc/systemd/system/shop-api.service': '[Service]\nExecStart=/bin/false\n' });
  assert.match(server.deploy('--auto').stderr, /shop-api\.service isn't a file a project may install/);
  assert.equal(server.read('etc/systemd/system/shop-api.service'), theirs);

  // Its own second unit is still its own.
  server.commit('shop', {
    'deploy/files/etc/systemd/system/shop-api.service': null,
    'deploy/files/etc/systemd/system/shop-backup.service': '[Service]\nExecStart=/bin/true\n',
  });
  const run = server.deploy('--auto');
  assert.ok(server.exists('etc/systemd/system/shop-backup.service'), run.output);
});
