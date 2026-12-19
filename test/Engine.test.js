// @ts-check
// The engine's behaviour (host.md H13–H18), through its command line, against a throwaway server (FakeServer.js).
// Linux only: they are skipped on Windows, and run on the VPS during the server repo's own deploy, before installing.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
});

test('`deploy cbvps --check` prints how each server file would change, and changes nothing', { skip: LINUX_ONLY }, () => {
  const first = server.addServerRepo();
  server.write('etc/caddy/Caddyfile', 'import /etc/caddy/sites/*.caddy\n');
  server.write('etc/systemd/system/dndsheets-deploy.timer', '[Timer]\n');
  server.commit('cbvps', { 'README.md': 'v2\n' });

  const run = server.deploy('cbvps', '--check');
  assert.equal(run.status, 0, run.output);
  assert.match(run.stdout, /^--- \/etc\/caddy\/Caddyfile \(on the server\)$/m);
  assert.match(run.stdout, /^\+\(common\) \{$/m);
  assert.match(run.stdout, /^\+\+\+ \/usr\/local\/lib\/cbvps\/deploy\.sh \(master\)$/m, 'a file not there yet');
  assert.match(run.stdout, /One-off: would remove dndsheets-deploy\.timer/);
  assert.equal(server.read('etc/caddy/Caddyfile'), 'import /etc/caddy/sites/*.caddy\n');
  assert.ok(!server.exists('usr/local/lib/cbvps/deploy.sh'));
  assert.ok(server.exists('etc/systemd/system/dndsheets-deploy.timer'));
  assert.equal(server.head('cbvps'), first);
  assert.deepEqual(run.log, [], 'no systemctl, no caddy');
});

test('the first deploy of the server repo retires dndsheets\' own timer and lists dndsheets (one-off)', { skip: LINUX_ONLY }, () => {
  server.addServerRepo();
  server.addProject('dndsheets', { port: 3001 });
  server.write('etc/cbvps/sites', '');
  server.write('etc/systemd/system/dndsheets-deploy.timer', '[Timer]\n');
  server.write('etc/systemd/system/dndsheets-deploy.service', '[Service]\n');
  server.write('etc/systemd/journald.conf.d/dndsheets.conf', '[Journal]\n');
  server.write('usr/local/bin/deploy', '#!/bin/sh\nexec sudo /srv/dndsheets/deploy.sh "$@"\n');
  const latest = server.commit('dndsheets', { 'README.md': 'v2\n' });

  const run = server.deploy('cbvps');
  assert.equal(run.status, 0, run.output);
  assert.ok(!server.exists('etc/systemd/system/dndsheets-deploy.timer'));
  assert.ok(!server.exists('etc/systemd/system/dndsheets-deploy.service'));
  assert.ok(!server.exists('etc/systemd/journald.conf.d/dndsheets.conf'));
  assert.ok(run.log.includes('systemctl disable --now --quiet dndsheets-deploy.timer'));
  assert.match(server.read('usr/local/bin/deploy'), /\/usr\/local\/lib\/cbvps\/deploy\.sh/);
  assert.equal(server.read('etc/cbvps/sites'), 'dndsheets\n');
  assert.equal(server.head('dndsheets'), latest, 'then a first pass deploys dndsheets through the engine');

  const again = server.deploy('cbvps');
  assert.equal(again.status, 0, again.output);
  assert.equal(server.read('etc/cbvps/sites'), 'dndsheets\n', 'once');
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
