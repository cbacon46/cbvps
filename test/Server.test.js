// @ts-check
// cbvps itself: its config, its own versions, and moving a v1 server over (host.md §2, H12, H31, H39), against a
// throwaway server (FakeServer.js). Linux only.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ENGINE, FakeServer, REPO } from './support/FakeServer.js';

const skip = process.platform === 'win32' ? 'the engine runs on Linux' : false;

const signing = skip || (spawnSync('ssh-keygen', ['-?']).error ? 'there is no ssh-keygen here' : false);

/** @type {FakeServer} */
let server;
beforeEach(() => {
  server = new FakeServer();
});
afterEach(() => {
  server.remove();
});

// ---- host.conf -----------------------------------------------------------------------------------------------------

test('a host.conf with a bad value stops the engine, and says which', { skip }, () => {
  /** @type {[Record<string, string>, RegExp][]} */
  const cases = [
    [{ DOMAIN: 'nodots' }, /DOMAIN must be a domain/],
    [{ DOMAIN: 'a.org {\n' }, /DOMAIN must be a domain/],
    [{ CERT_EMAIL: 'me' }, /CERT_EMAIL must be an email/],
    [{ ADMIN_USER: 'root' }, /ADMIN_USER must not be root/],
    [{ ENVIRONMENT: 'prod' }, /ENVIRONMENT must be staging or production/],
    [{ CHANNEL: 'v2' }, /CHANNEL must be/],
    [{ ALERT_URL: 'http://plain' }, /ALERT_URL must be an https/],
    [{ BACKUP_TARGET: '--option' }, /BACKUP_TARGET must be/],
    [{ COLOUR: 'red' }, /"COLOUR" isn't a setting/],
    [{ ENVIRONMENT: 'production' }, /needs BACKUP_TARGET[\s\S]*needs ALERT_URL/],
  ];
  for (const [changes, why] of cases) {
    server.hostConf(changes);
    const run = server.deploy();
    assert.equal(run.status, 1, JSON.stringify(changes));
    assert.match(run.stderr, why);
  }
});

test('host.conf is read, never run', { skip }, () => {
  server.hostConf({ ALERT_URL: `https://x/$(touch ${server.at('ran')})` });
  server.deploy();
  assert.ok(!server.exists('ran'));
});

test('the timer writes the Caddyfile and the server\'s sites from host.conf, and once', { skip }, () => {
  server.addServerRepo();
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.match(server.read('etc/caddy/Caddyfile'), /email me@example\.org\n[\s\S]*X-Robots-Tag "noindex, nofollow"[\s\S]*import \/etc\/caddy\/sites\/\*\.caddy/);
  assert.match(server.read('etc/caddy/sites/cbvps.caddy'), /^example\.org \{[\s\S]*^www\.example\.org \{/m);
  assert.match(server.read('etc/caddy/sites/cbvps-admin.caddy'), /^admin\.example\.org \{[\s\S]*reverse_proxy unix\/\/run\/cbvps-web\/web\.sock/m);
  assert.match(server.read('etc/caddy/Caddyfile'), /^\tadmin unix\/\/run\/caddy\/admin\.sock$/m, 'no project can reach Caddy\'s API');
  assert.ok(run.log.includes('systemctl restart caddy'), 'its API moves, which a reload can\'t do');
  const again = server.deploy('--auto');
  assert.equal(again.output, '');
  assert.ok(!again.log.some((line) => /^(caddy|systemctl)/.test(line)), again.log.join('\n'));
});

test('a production server is not hidden from search engines, except its admin page, and has no plain page', { skip }, () => {
  server.addServerRepo();
  server.hostConf({ ENVIRONMENT: 'production', BACKUP_TARGET: '/backups', ALERT_URL: 'https://alerts.example.org/x' });
  server.deploy('--auto');
  assert.doesNotMatch(server.read('etc/caddy/Caddyfile'), /Robots/);
  assert.match(server.read('etc/caddy/sites/cbvps-admin.caddy'), /X-Robots-Tag/);
  assert.ok(!server.exists('etc/caddy/sites/cbvps.caddy'));
});

test('changing ADMIN_ACCESS takes the admin page off the web, and until setup has run it isn\'t there', { skip }, () => {
  server.addServerRepo();
  server.deploy('--auto');
  server.hostConf({ ADMIN_ACCESS: 'ssh' });
  const run = server.deploy('--auto');
  assert.ok(!server.exists('etc/caddy/sites/cbvps-admin.caddy'));
  assert.ok(run.log.includes('systemctl reload-or-restart caddy'), 'an ordinary change is a reload');
  server.hostConf();
  server.write('etc/cbvps/setup-version', '1\n');
  server.deploy('--auto');
  assert.doesNotMatch(server.read('etc/caddy/Caddyfile'), /admin unix/, 'setup makes the folder of its socket');
  assert.ok(!server.exists('etc/caddy/sites/cbvps-admin.caddy'));
  assert.equal(server.snapshot('cbvps').SETUP_NEEDED, '1');
});

// ---- The bare domain (H42, plan.md) --------------------------------------------------------------------------------

const DOMAIN_SITE = 'etc/caddy/sites/cbvps.caddy';

test('without a default site the bare domain shows a plain page that names no project', { skip }, () => {
  server.addServerRepo();
  server.addProject('alpha', { files: { 'deploy/app.conf': 'NAME=alpha\nTITLE=Fish\nDESCRIPTION=Fresh daily\nLISTED=no\nSTART=node a.js\n' } });
  assert.equal(server.deploy('--auto').status, 0);
  const page = server.read('var/lib/cbvps/landing/index.html');
  assert.match(page, /<title>example\.org<\/title>/);
  assert.doesNotMatch(page, /alpha|Fish|Fresh|\{\{/);
  assert.ok(server.exists('var/lib/cbvps/landing/css/Site.css'));
  assert.match(server.read(DOMAIN_SITE), /^example\.org \{\n\timport common\n\troot \* \/var\/lib\/cbvps\/landing\n/m);
  const { DEFAULT_SITE, DOMAIN_SITE: shown, SITE } = server.snapshot('cbvps');
  assert.deepEqual([DEFAULT_SITE, shown, SITE], ['', '', 'example.org']);
});

test('the bare domain shows the default site, which can be changed at any time', { skip }, () => {
  server.addServerRepo();
  server.addProject('alpha');
  server.addProject('page', { port: 3102, static: true });
  server.deploy('--auto');

  const run = server.deploy('--default-site', 'alpha');
  assert.equal(run.status, 0, run.output);
  assert.match(run.stdout, /example\.org shows alpha now/);
  assert.ok(run.log.includes('systemctl reload-or-restart caddy'), run.log.join('\n'));
  assert.match(server.read(DOMAIN_SITE), /^example\.org \{\n\timport common\n\treverse_proxy 127\.0\.0\.1:3101\n\}\n\nwww\.example\.org \{/m, 'served there, not redirected');
  assert.match(server.read('etc/caddy/sites/alpha.caddy'), /^alpha\.example\.org \{/m, 'its own address stays');
  assert.equal(server.snapshot('cbvps').DEFAULT_SITE, 'alpha');
  assert.equal(server.snapshot('cbvps').DOMAIN_SITE, 'alpha');
  assert.match(server.deploy().stdout, /example\.org shows alpha/);
  assert.equal(server.deploy('--auto').output, '', 'the next pass has nothing to change');

  assert.equal(server.deploy('--default-site', 'page').status, 0);
  assert.match(server.read(DOMAIN_SITE), /root \* \/srv\/page\/current\/public\n\tfile_server\n\theader \{\n\t\tContent-Security-Policy[^}]*\n\t\}\n\}\n\nwww/);

  assert.equal(server.deploy('--default-site', '--none').status, 0);
  assert.match(server.read(DOMAIN_SITE), /cbvps\/landing/);
  assert.equal(server.snapshot('cbvps').DEFAULT_SITE, '');
});

test('the bare domain follows the default site\'s deploys, parking and removal', { skip }, () => {
  server.addServerRepo();
  server.addProject('alpha');
  server.deploy('--auto');
  server.deploy('--default-site', 'alpha');

  // A password counts from the project's next deploy, and then here too, where only Caddy may read it.
  server.write('etc/cbvps/projects/alpha.conf', `${server.read('etc/cbvps/projects/alpha.conf')}PRIVATE_USER=me\nPRIVATE_HASH=$2a$14$abc.def/G\n`);
  server.deploy('--auto');
  assert.doesNotMatch(server.read(DOMAIN_SITE), /private/);
  assert.equal(server.deploy('alpha', '--current').status, 0);
  assert.ok(server.read(DOMAIN_SITE).includes('\timport common\n\timport private me $2a$14$abc.def/G\n'), 'never open at one of its addresses');
  assert.equal(statSync(server.at(DOMAIN_SITE)).mode & 0o777, 0o640);

  assert.equal(server.deploy('alpha', '--park').status, 0);
  assert.match(server.read(DOMAIN_SITE), /cbvps\/landing/);
  server.deploy('--auto');
  assert.equal(server.snapshot('cbvps').DEFAULT_SITE, 'alpha', 'still chosen');
  assert.equal(server.snapshot('cbvps').DOMAIN_SITE, '');
  assert.equal(server.deploy('alpha').status, 0);
  assert.match(server.read(DOMAIN_SITE), /127\.0\.0\.1:3101/);

  const removed = server.runScript(ENGINE, ['alpha', '--remove'], { input: 'alpha\n' });
  assert.equal(removed.status, 0, removed.output);
  assert.match(server.read(DOMAIN_SITE), /cbvps\/landing/);
  assert.ok(!server.exists('var/lib/cbvps/state/cbvps/default-site'), 'one added later under its name isn\'t chosen');
});

test('only a project that is up can be the default site', { skip }, () => {
  server.addServerRepo();
  server.addProject('alpha');
  server.addProject('later', { port: 3102, deploy: false });
  server.deploy('--auto');
  server.deploy('later', '--park');
  /** @type {[string[], RegExp][]} */
  const cases = [
    [['nothere'], /isn't a project/], [['cbvps'], /isn't a project/], [['later'], /isn't up/],
    [[], /Usage/], [['--auto'], /Usage/], [['alpha', 'later'], /Usage/],
  ];
  for (const [args, why] of cases) {
    const run = server.deploy('--default-site', ...args);
    assert.equal(run.status, 1, args.join(' '));
    assert.match(run.stderr, why);
    assert.ok(!server.exists('var/lib/cbvps/state/cbvps/default-site'), args.join(' '));
  }
});

test('on production the bare domain is served once a default site is chosen, and open to search engines', { skip }, () => {
  server.addServerRepo();
  server.hostConf({ ENVIRONMENT: 'production', BACKUP_TARGET: '/backups', ALERT_URL: 'https://alerts.example.org/x' });
  server.addProject('alpha');
  server.deploy('--auto');
  assert.ok(!server.exists(DOMAIN_SITE));
  assert.equal(server.deploy('--default-site', 'alpha').status, 0);
  assert.match(server.read(DOMAIN_SITE), /^example\.org \{\n\timport common\n\treverse_proxy/m);
  assert.doesNotMatch(server.read(DOMAIN_SITE), /Robots/);
  assert.equal(server.snapshot('cbvps').SITE, 'example.org', 'the monitor watches its certificate');
  server.deploy('alpha', '--park');
  assert.match(server.read(DOMAIN_SITE), /cbvps\/landing/);
  assert.ok(server.exists('var/lib/cbvps/landing/index.html'));
  server.deploy('--default-site', '--none');
  assert.ok(!server.exists(DOMAIN_SITE));
});

test('a project with the bare domain among its own host names takes it over, and gives it back', { skip }, () => {
  server.addServerRepo();
  server.addProject('alpha');
  server.addProject('beta', { port: 3102 });
  server.deploy('--auto');
  const conf = server.read('etc/cbvps/projects/alpha.conf');
  server.write('etc/cbvps/projects/alpha.conf', `${conf.replace(/^HOSTS=.*\n/m, '')}HOSTS=example.org www.example.org\n`);
  const run = server.deploy('alpha', '--current');
  assert.equal(run.status, 0, run.output);
  assert.ok(!server.exists(DOMAIN_SITE), 'two sites can\'t have one address');
  assert.match(server.read('etc/caddy/sites/alpha.caddy'), /^example\.org \{/m);
  server.deploy('--auto');
  assert.ok(!server.exists(DOMAIN_SITE));
  assert.equal(server.snapshot('cbvps').DOMAIN_SITE, 'alpha');
  assert.equal(server.snapshot('cbvps').SITE, '');
  const other = server.deploy('--default-site', 'beta');
  assert.equal(other.status, 1);
  assert.match(other.stderr, /one of alpha's own host names/);

  server.write('etc/cbvps/projects/alpha.conf', conf);
  server.deploy('alpha', '--current');
  server.deploy('--auto');
  assert.match(server.read(DOMAIN_SITE), /cbvps\/landing/);
});

test('a default site Caddy refuses changes nothing', { skip }, () => {
  server.addServerRepo();
  server.addProject('alpha');
  server.deploy('--auto');
  const before = server.read(DOMAIN_SITE);
  const caddy = readFileSync(join(server.bin, 'caddy'), 'utf8');
  writeFileSync(join(server.bin, 'caddy'), '#!/bin/sh\nexit 1\n');
  const run = server.deploy('--default-site', 'alpha');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Nothing was changed/);
  assert.equal(server.read(DOMAIN_SITE), before);
  assert.ok(!server.exists('var/lib/cbvps/state/cbvps/default-site'));
  writeFileSync(join(server.bin, 'caddy'), caddy);
});

// ---- Its own versions ----------------------------------------------------------------------------------------------

test('on edge a new commit is installed, and its engine runs the projects', { skip }, () => {
  server.addServerRepo();
  server.installEngine();
  server.addProject('alpha', { deploy: false });
  const latest = server.commit('cbvps', { 'engine/deploy.sh': readFileSync(ENGINE, 'utf8').replace('projects_pass() {', 'projects_pass() {\n  echo "the new engine"') });
  const run = server.deploy('--auto');
  assert.equal(run.status, 0, run.output);
  assert.equal(server.serverHead(), latest);
  assert.match(run.stdout, /the new engine/);
  assert.equal(server.head('alpha').length, 40);
  assert.equal(server.history('cbvps').at(-1)?.result, 'ok');
  for (const file of ['usr/local/lib/cbvps/lib/project.sh', 'usr/local/bin/cbvps', 'etc/systemd/system/cbvps-deploy.timer']) assert.ok(server.exists(file), file);
  assert.ok(run.log.includes('systemctl enable --quiet cbvps-deploy.timer'));
});

test('a version whose engine doesn\'t work is not installed, and not tried again', { skip }, () => {
  const before = server.addServerRepo();
  const broken = server.commit('cbvps', { 'engine/lib/status.sh': 'if then\n' });
  const run = server.deploy('--auto');
  assert.match(run.stderr, /doesn't work on this server/);
  assert.equal(server.serverHead(), before);
  assert.equal(server.snapshot('cbvps').FAILED, broken);
  assert.equal(server.deploy('--auto').output, '');
});

test('a version that fails while installing is taken back, files and checkout', { skip }, () => {
  const before = server.addServerRepo();
  assert.equal(server.deploy('cbvps').status, 0);
  const add = server.read('usr/local/bin/add-site');
  server.commit('cbvps', { 'engine/add-site': '#!/bin/sh\n', 'engine/cbvps-deploy.timer': '[Install]\n# changed\n' });
  writeFileSync(join(server.bin, 'systemctl'), '#!/bin/sh\n[ "$1" != daemon-reload ]\n');
  server.deploy('--auto');
  assert.equal(server.serverHead(), before);
  assert.equal(server.read('usr/local/bin/add-site'), add);
  assert.equal(server.history('cbvps').at(-1)?.step, 'files');
});

test('files a version no longer lists are removed', { skip }, () => {
  server.addServerRepo();
  server.deploy('cbvps');
  const files = readFileSync(join(REPO, 'engine', 'files'), 'utf8');
  server.commit('cbvps', { 'engine/files': files.replace(/^engine\/remove-site.*\n/m, '') });
  server.deploy('--auto');
  assert.ok(!server.exists('usr/local/bin/remove-site'));
  assert.ok(server.exists('usr/local/bin/add-site'));
});

test('auto update off for cbvps: it says what waits, and upgrades only by hand', { skip }, () => {
  const before = server.addServerRepo();
  server.deploy('cbvps', '--auto-update', 'off');
  const latest = server.commit('cbvps', { 'docs/x.md': 'x\n' });
  server.deploy('--auto');
  assert.equal(server.serverHead(), before);
  assert.equal(server.snapshot('cbvps').WAITING, '1');
  assert.match(server.deploy('cbvps', '--check').stdout, /-> [0-9a-f]{7}\n/);
  server.deploy('cbvps');
  assert.equal(server.serverHead(), latest);
});

/** A server on the stable channel that trusts one key, with v1.0.0 installed. */
function stable() {
  server.addServerRepo();
  server.hostConf({ CHANNEL: 'stable' });
  const key = server.signingKey('signer');
  // In the repo too, since every version installs its signers.
  server.commit('cbvps', { 'host/release-signers': `me@example.org namespaces="git" ${key}\n` });
  server.write('etc/cbvps/release-signers', `me@example.org namespaces="git" ${key}\n`);
  server.tagVersion('v1.0.0', 'signer');
  const run = server.deploy('cbvps');
  assert.equal(server.snapshot('cbvps').VERSION, 'v1.0.0', run.output);
}

test('on stable, only a newer version signed by a trusted key is installed', { skip: signing }, () => {
  stable();
  const first = server.serverHead();
  server.commit('cbvps', { a: '1\n' });
  server.deploy('--auto');
  assert.equal(server.serverHead(), first, 'a commit alone is not a version');

  server.tagVersion('v1.1.0');
  server.signingKey('stranger');
  server.tagVersion('v1.2.0', 'stranger');
  server.deploy('--auto');
  assert.equal(server.serverHead(), first, 'neither unsigned nor a stranger\'s');
  assert.match(server.deploy('cbvps', 'v1.2.0').stderr, /isn't signed by anyone/);

  server.tagVersion('v1.10.0', 'signer');
  const run = server.deploy('--auto');
  assert.equal(server.snapshot('cbvps').VERSION, 'v1.10.0', run.output);
});

test('a tag that points at another version\'s signature is refused', { skip: signing }, () => {
  stable();
  const first = server.serverHead();
  // The old, properly signed v1.0.0 tag, pushed again under a newer name.
  const work = join(server.base, 'work', 'cbvps');
  server.commit('cbvps', { a: '1\n' });
  server.git(work, 'update-ref', 'refs/tags/v9.0.0', server.git(work, 'rev-parse', 'refs/tags/v1.0.0'));
  server.git(work, 'push', '-q', 'origin', 'refs/tags/v9.0.0');
  server.deploy('--auto');
  assert.equal(server.serverHead(), first);
  assert.match(server.deploy('cbvps', 'v9.0.0').stderr, /isn't signed by anyone/);
});

test('going to an older version by hand holds it there, until an upgrade without a version', { skip: signing }, () => {
  stable();
  const first = server.serverHead();
  server.commit('cbvps', { a: '1\n' });
  server.tagVersion('v1.1.0', 'signer');
  server.deploy('--auto');
  const run = server.deploy('cbvps', 'v1.0.0');
  assert.equal(server.serverHead(), first, run.output);
  server.deploy('--auto');
  assert.equal(server.serverHead(), first, 'the timer leaves it there');
  assert.equal(server.snapshot('cbvps').LATEST, 'v1.1.0');
  server.deploy('cbvps');
  assert.equal(server.snapshot('cbvps').VERSION, 'v1.1.0');
  // Held on the newest there is: letting go of it counts though nothing is installed.
  server.deploy('cbvps', 'v1.1.0');
  server.deploy('cbvps');
  server.commit('cbvps', { a: '2\n' });
  server.tagVersion('v1.2.0', 'signer');
  server.deploy('--auto');
  assert.equal(server.snapshot('cbvps').VERSION, 'v1.2.0');
});

test('what a power cut leaves behind doesn\'t stop upgrades', { skip }, () => {
  server.addServerRepo();
  server.deploy('--auto');
  const second = server.commit('cbvps', { a: '1\n' });
  server.write('srv/cbvps/.git/index.lock', '');
  server.write('var/lib/cbvps/state/cbvps/pending', '');
  server.deploy('--auto');
  assert.notEqual(server.serverHead(), second, 'a git that is running holds it for a moment');
  const old = new Date(Date.now() - 600_000);
  utimesSync(server.at('srv/cbvps/.git/index.lock'), old, old);
  const run = server.deploy('--auto');
  assert.equal(server.serverHead(), second, run.output);
});

// ---- Moving a v1 server over ---------------------------------------------------------------------------------------

/**
 * A v1 server as it is today: the v1 engine installed, its config in the repo, and a project running from a clone.
 * @param {Record<string, string>} [caddy] the project's Caddy site
 */
function v1Server(caddy) {
  const work = join(server.base, 'work', 'cbvps');
  server.addServerRepo();
  // Back to what v1 had, as the commit the server is on.
  server.commit('cbvps', {
    'host/host.conf': 'ADMIN_USER=me\nDOMAIN=example.org\nCERT_EMAIL=me@example.org\n',
    'package.json': '{ "type": "module" }\n',
    'test/Ok.test.js': 'import { test } from \'node:test\';\ntest(\'ok\', () => {});\n',
  }, 'v1');
  server.git(server.at('srv/cbvps'), 'fetch', '-q');
  server.git(server.at('srv/cbvps'), 'checkout', '-q', '--detach', 'origin/master');
  server.git(work, 'rm', '-q', 'host/host.conf');
  server.git(work, 'commit', '-q', '-m', 'The overhaul');
  server.write('usr/local/lib/cbvps/deploy.sh', readFileSync(join(REPO, 'test', 'fixtures', 'deploy-v1.sh'), 'utf8'));
  server.write('etc/cbvps/setup-version', '');

  server.addOrigin('alpha', { files: {
    'deploy/app.conf': null,
    'deploy/site.conf': 'NAME=alpha\nBRANCH=master\nPORT=3005\nHEALTH_PATH=/up\nKEEP_BACKUPS=3\n',
    'deploy/files/etc/systemd/system/alpha.service': '[Service]\nExecStart=/usr/bin/node old.js\n[Install]\nWantedBy=multi-user.target\n',
    'deploy/files/etc/systemd/system/alpha-sweep.timer': '[Timer]\n[Install]\nWantedBy=timers.target\n',
    'deploy/files/etc/caddy/sites/alpha.caddy': 'alpha.example.org {\n\timport common\n\timport private bob $2a$14$old.hash\n\treverse_proxy 127.0.0.1:3005\n}\n',
    ...caddy,
  } });
  server.git(server.base, 'clone', '-q', join(server.base, 'origins', 'alpha.git'), server.at('srv/alpha'));
  server.write('etc/alpha/env', 'PORT=3005\nHOST=127.0.0.1\n');
  mkdirSync(server.at('var/lib/alpha/deploy'), { recursive: true });
  server.write('etc/cbvps/sites', 'alpha\n');
}

/** Runs the engine that is installed. @param {string[]} args */
const installed = (...args) => server.runScript(server.at('usr/local/lib/cbvps/deploy.sh'), args);

test('a v1 server moves itself over when master becomes v2, and its projects keep running', { skip }, () => {
  v1Server();
  // v1 has no such file.
  rmSync(server.at('etc/cbvps/host.conf'));
  // The v1 engine deploys the project once, so its unit, timer and site are v1's.
  assert.equal(installed('alpha').status, 0);
  assert.ok(server.exists('etc/systemd/system/alpha-sweep.timer'));
  const unit = server.read('etc/systemd/system/alpha.service');

  // The overhaul lands on master.
  server.git(join(server.base, 'work', 'cbvps'), 'push', '-q', 'origin', 'master');
  const run = installed('--auto');
  assert.equal(run.status, 0, run.output);
  assert.match(server.read('etc/cbvps/host.conf'), /^ADMIN_USER=me\nDOMAIN=example\.org\nCERT_EMAIL=me@example\.org\nENVIRONMENT=staging\nCHANNEL=edge$/m, run.output);
  assert.match(run.output, /sudo cbvps-setup/);
  assert.equal(server.read('etc/systemd/system/alpha.service'), unit, 'the project is as it was');
  assert.match(server.read('etc/cbvps/projects/alpha.conf'), /^BRANCH=master\nPORT=3005\nHOSTS=\nPRIVATE_USER=bob\nPRIVATE_HASH=\$2a\$14\$old\.hash$/m);

  const pass = installed('--auto');
  assert.equal(pass.status, 0, pass.output);
  assert.match(server.snapshot('alpha').NEEDS, /sudo cbvps-setup/);
  assert.equal(server.snapshot('alpha').HEALTH_PATH, '/up');
  assert.equal(server.snapshot('alpha').COMMIT.length, 40);
  assert.equal(server.snapshot('cbvps').SETUP_NEEDED, '1');
  assert.equal(installed('alpha', '--restart').status, 0, 'it can still be restarted');

  // Its app.conf arrives. Until setup has run it stays as it is, so the server can still go back to v1.
  const folder = readdirSync(server.at('srv/alpha')).sort();
  const latest = server.commit('alpha', { 'deploy/app.conf': 'NAME=alpha\nSTART=node server.js\nPRIVATE=yes\n' });
  const early = installed('--auto');
  assert.equal(early.status, 0, early.output);
  assert.match(server.snapshot('alpha').NEEDS, /sudo cbvps-setup/);
  assert.match(installed('alpha').stderr, /sudo cbvps-setup/, 'by hand too');
  assert.ok(server.exists('srv/alpha/.git') && server.exists('etc/systemd/system/alpha-sweep.timer'));
  assert.equal(server.read('etc/systemd/system/alpha.service'), unit);

  assert.deepEqual(readdirSync(server.at('srv/alpha')).sort(), folder, 'nothing is put in its folder');
  assert.ok(!folder.includes('releases') && !folder.includes('repo'));

  server.write('etc/cbvps/setup-version', '2\n');
  const moved = installed('--auto');
  assert.equal(server.head('alpha'), latest, moved.output);
  assert.match(server.read('etc/caddy/sites/alpha.caddy'), /import private bob \$2a\$14\$old\.hash/, 'still behind its password');
  assert.ok(!server.exists('etc/systemd/system/alpha-sweep.timer'));
  assert.match(moved.output, /JOB_/, 'and says so');
  assert.ok(!server.exists('srv/alpha/.git'));
  assert.ok(server.exists('srv/alpha/before-releases/.git') && server.exists('srv/alpha/before-releases/server.js'));
});

test('a v1 project whose first release isn\'t healthy goes on as v1', { skip }, () => {
  v1Server();
  server.write('etc/cbvps/setup-version', '2\n');
  server.hostConf();
  installed('alpha');
  server.installEngine();
  const unit = server.read('etc/systemd/system/alpha.service');
  server.deploy('--auto');
  assert.match(server.snapshot('alpha').NEEDS, /has no deploy\/app\.conf/, 'setup has run, so only that is missing');
  const next = server.commit('alpha', { 'deploy/app.conf': 'NAME=alpha\nSTART=node server.js\n' });
  server.healthFailsFor(next);
  const run = server.deploy('--auto');
  assert.equal(server.head('alpha'), '', run.output);
  assert.equal(server.read('etc/systemd/system/alpha.service'), unit);
  assert.ok(server.exists('etc/systemd/system/alpha-sweep.timer') && server.exists('srv/alpha/.git'));
  assert.equal(server.history('alpha').at(-1)?.note, 'rolled-back');
  assert.match(run.output, /its health check passed/);
});

test('a v1 site with a password cbvps can\'t read is not moved over without one', { skip }, () => {
  v1Server({ 'deploy/files/etc/caddy/sites/alpha.caddy': 'alpha.example.org {\n\tbasic_auth {\n\t\tbob hash\n\t}\n}\n' });
  server.write('etc/cbvps/setup-version', '2\n');
  server.hostConf();
  installed('alpha');
  server.installEngine();
  server.commit('alpha', { 'deploy/app.conf': 'NAME=alpha\nSTART=node server.js\n' });
  server.deploy('--auto');
  assert.equal(server.head('alpha'), '');
  assert.match(server.snapshot('alpha').NEEDS, /asks for a password in a form cbvps can't read/);
  assert.match(server.read('etc/caddy/sites/alpha.caddy'), /basic_auth/);
});
