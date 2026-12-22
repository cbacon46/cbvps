// @ts-check
// Checks the files cbvps installs on the server as they are, against docs/host.md: journald retention (H6), the deploy units (H16), the admin page's units and what
// cbvps-setup makes for it (H11, H12, H21, docs/admin.md), and host.conf (H11). These run anywhere, Windows included;
// the engine's behaviour is checked in Engine.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
/** @param {string} path relative to the repo */
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const ENGINE_FILES = [...read('engine/files').matchAll(/^(\S+) \S+ \d+$/gm)].map((match) => match[1]);

test('the example config names every setting the engine reads, and no real server (H38)', () => {
  const example = read('host/host.conf.example');
  const named = [...example.matchAll(/^(?:# )?([A-Z_]+)=/gm)].map((match) => match[1]);
  const keys = /^HOST_KEYS=\((.*)\)$/m.exec(read('engine/lib/common.sh'))?.[1].split(' ');
  assert.deepEqual([...new Set(named)].sort(), keys?.sort());
  for (const file of ['host/host.conf.example', 'host/cbvps-setup', 'servers.conf.example', ...ENGINE_FILES]) {
    assert.doesNotMatch(read(file), /cbvps\.tech|@gmail/, file);
  }
});

test('logs are kept 30 days, for the whole host (H6)', () => {
  assert.match(read('host/journald.conf'), /^\[Journal\]\nMaxRetentionSec=30day$/m);
});

test('the journal holds only what matters: no blocked packets, no requests, no idle timer passes (H6)', () => {
  // ufw logs nothing it blocks.
  assert.match(read('host/cbvps-setup'), /^ {2}if ! grep -qx 'LOGLEVEL=off' \/etc\/ufw\/ufw\.conf; then ufw logging off; fi$/m);
  // systemd's info lines about each timer pass are dropped; the engine's own output is kept, at notice.
  const service = read('engine/cbvps-deploy.service');
  assert.match(service, /^LogLevelMax=notice$/m);
  assert.match(service, /^SyslogLevel=notice$/m);
});

test('one timer runs the installed engine every minute (H16)', () => {
  const service = read('engine/cbvps-deploy.service');
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^ExecStart=\/usr\/local\/lib\/cbvps\/deploy\.sh --auto$/m);
  assert.match(service, /^TimeoutStartSec=\d+min$/m, 'a deploy that hangs is stopped');
  const timer = read('engine/cbvps-deploy.timer');
  assert.match(timer, /^OnCalendar=minutely$/m);
  assert.match(timer, /^Persistent=false$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
});

/**
 * The settings of a unit file, as `Section.Key` → every value given, in order (comments and blank lines skipped).
 * @param {string} path relative to the repo
 * @returns {Map<string, string[]>}
 */
function unitSettings(path) {
  /** @type {Map<string, string[]>} */
  const settings = new Map();
  let section = '';
  for (const line of read(path).split('\n')) {
    const head = /^\[(\w+)\]$/.exec(line);
    if (head) {
      section = head[1];
      continue;
    }
    const setting = /^(\w+)=(.*)$/.exec(line);
    if (!setting) continue;
    const key = `${section}.${setting[1]}`;
    settings.set(key, [...(settings.get(key) ?? []), setting[2]]);
  }
  return settings;
}

/** The one value of a setting, failing when it is missing or given twice. */
function one(/** @type {Map<string, string[]>} */ settings, /** @type {string} */ key) {
  const values = settings.get(key) ?? [];
  assert.equal(values.length, 1, `${key} is set once`);
  return values[0];
}

const PAGE_UNITS = ['engine/cbvps-admin.service', 'engine/cbvps-admin-web.service'];
const ADMIN_UNITS = [...PAGE_UNITS, 'engine/cbvps-admin-run.path', 'engine/cbvps-admin-run.service'];

test('the admin page runs unprivileged, on a socket only its group can open (admin.md A2–A4)', () => {
  const unit = unitSettings('engine/cbvps-admin.service');
  assert.equal(one(unit, 'Service.User'), 'cbvps-admin');
  assert.equal(one(unit, 'Service.Group'), 'cbvps-admin');
  assert.equal(one(unit, 'Service.SupplementaryGroups'), 'systemd-journal', 'it reads logs');
  assert.equal(
    one(unit, 'Service.ExecStart'),
    '/usr/bin/node /srv/cbvps/admin/Server.js --socket /run/cbvps-admin/admin.sock',
    'it runs in place from the root-owned clone, on the socket',
  );
  assert.equal(one(unit, 'Service.RuntimeDirectory'), 'cbvps-admin');
  assert.equal(one(unit, 'Service.RuntimeDirectoryMode'), '0750', 'only the cbvps-admin group reaches the socket');
  assert.equal(one(unit, 'Service.UMask'), '0007');
  assert.equal(one(unit, 'Service.Restart'), 'on-failure');
  assert.equal(one(unit, 'Install.WantedBy'), 'multi-user.target');
});

test('the admin page on the web is the same account on a socket of its own, for Caddy (admin.md A23)', () => {
  const unit = unitSettings('engine/cbvps-admin-web.service');
  assert.equal(one(unit, 'Service.User'), 'cbvps-admin');
  assert.equal(one(unit, 'Service.Group'), 'cbvps-web', 'Caddy is in this group, and never in cbvps-admin, whose socket asks for no passkey');
  assert.deepEqual(one(unit, 'Service.SupplementaryGroups').split(' ').sort(), ['cbvps-admin', 'systemd-journal']);
  assert.equal(one(unit, 'Service.ExecStart'), '/usr/bin/node /srv/cbvps/admin/Server.js --web /run/cbvps-web/web.sock');
  assert.equal(one(unit, 'Service.RuntimeDirectory'), 'cbvps-web');
  assert.equal(one(unit, 'Service.RuntimeDirectoryMode'), '0750');
  assert.equal(one(unit, 'Service.UMask'), '0007');
  assert.match(one(unit, 'Service.MemoryMax'), /^\d+M$/, 'it answers the internet');
  assert.match(one(unit, 'Service.TasksMax'), /^\d+$/);
});

for (const file of PAGE_UNITS) test(`${file} is locked down, and can write only the spool folder and its passkeys (A4)`, () => {
  const unit = unitSettings(file);
  assert.equal(one(unit, 'Service.NoNewPrivileges'), 'yes');
  assert.equal(one(unit, 'Service.ProtectSystem'), 'strict');
  assert.equal(one(unit, 'Service.ProtectHome'), 'yes');
  assert.equal(one(unit, 'Service.PrivateTmp'), 'yes');
  assert.equal(one(unit, 'Service.ReadWritePaths'), '/var/spool/cbvps-admin');
  assert.equal(one(unit, 'Service.StateDirectory'), 'cbvps-admin');
  assert.equal(one(unit, 'Service.StateDirectoryMode'), '0700', 'the passkeys are its own');
  for (const key of ['ReadWriteDirectories', 'CacheDirectory', 'LogsDirectory', 'BindPaths']) {
    assert.ok(!unit.has(`Service.${key}`), `no ${key}: nothing else is writable`);
  }
  // What it still needs: D-Bus (systemctl show) over AF_UNIX, the health check on 127.0.0.1, and Node's JIT.
  const families = unit.get('Service.RestrictAddressFamilies') ?? [];
  for (const family of ['AF_UNIX', 'AF_INET']) {
    assert.ok(families.every((value) => value.split(' ').includes(family)), `${family} stays allowed`);
  }
  assert.ok(!unit.has('Service.PrivateNetwork'), 'the health check reaches the apps on 127.0.0.1');
  assert.ok(!unit.has('Service.MemoryDenyWriteExecute'), "Node's JIT needs it off");
  assert.ok(!unit.has('Service.ProcSubset'), 'it reads /proc/meminfo, /proc/loadavg and /proc/uptime');
  for (const deny of unit.get('Service.IPAddressDeny') ?? []) {
    assert.equal(deny, 'any');
    assert.equal(one(unit, 'Service.IPAddressAllow'), 'localhost');
  }
});

test('a request file in the spool folder starts the engine as root (A5, H21)', () => {
  const path = unitSettings('engine/cbvps-admin-run.path');
  // A name starting with a dot is a request still being written, and starts nothing.
  assert.equal(one(path, 'Path.PathExistsGlob'), '/var/spool/cbvps-admin/[a-z]*');
  assert.equal(one(path, 'Path.Unit'), 'cbvps-admin-run.service');
  assert.equal(one(path, 'Install.WantedBy'), 'paths.target');
  const service = unitSettings('engine/cbvps-admin-run.service');
  assert.equal(one(service, 'Service.Type'), 'oneshot');
  assert.equal(one(service, 'Service.ExecStart'), '/usr/local/lib/cbvps/deploy.sh --requests');
  assert.match(one(service, 'Service.TimeoutStartSec'), /^\d+min$/, 'a request that hangs is stopped');
  assert.ok(!service.has('Service.User'), 'it runs as root');
  assert.ok(![...service.keys()].some((key) => key.startsWith('Install.')), 'only the path unit starts it');
});

test('the updates unit is started only when asked, and dpkg is never killed halfway (H5)', () => {
  const unit = unitSettings('engine/cbvps-updates.service');
  assert.equal(one(unit, 'Service.Type'), 'oneshot');
  assert.equal(one(unit, 'Service.ExecStart'), '/usr/local/lib/cbvps/deploy.sh --install-updates');
  assert.equal(one(unit, 'Service.KillMode'), 'process');
  assert.equal(one(unit, 'Service.TimeoutStartSec'), '2h', 'admin/Status.js counts on it');
  assert.ok(!unit.has('Service.User'), 'it runs as root');
  assert.ok(![...unit.keys()].some((key) => key.startsWith('Install.')));
});

const MONITOR_UNITS = ['engine/cbvps-monitor.service', 'engine/cbvps-monitor.timer'];

test('the monitor runs every minute, unprivileged, and can write only its own folder (H34)', () => {
  const timer = unitSettings('engine/cbvps-monitor.timer');
  assert.equal(one(timer, 'Timer.OnCalendar'), 'minutely');
  assert.equal(one(timer, 'Timer.Persistent'), 'false');
  assert.equal(one(timer, 'Install.WantedBy'), 'timers.target');
  const unit = unitSettings('engine/cbvps-monitor.service');
  assert.equal(one(unit, 'Service.Type'), 'oneshot');
  assert.equal(one(unit, 'Service.User'), 'cbvps-monitor');
  assert.equal(one(unit, 'Service.ExecStart'), '/usr/bin/node /srv/cbvps/monitor/Monitor.js');
  assert.equal(one(unit, 'Service.TimeoutStartSec'), '55s', 'a pass that hangs is stopped before the next');
  assert.equal(one(unit, 'Service.StateDirectory'), 'cbvps-monitor');
  assert.equal(one(unit, 'Service.StateDirectoryMode'), '0755', 'the admin page reads it');
  assert.equal(one(unit, 'Service.LoadCredential'), 'host.conf:/etc/cbvps/host.conf', 'host.conf itself stays root only');
  assert.equal(one(unit, 'Service.NoNewPrivileges'), 'yes');
  assert.equal(one(unit, 'Service.CapabilityBoundingSet'), '');
  assert.equal(one(unit, 'Service.ProtectSystem'), 'strict');
  assert.equal(one(unit, 'Service.ProtectHome'), 'yes');
  assert.ok(!unit.has('Service.ReadWritePaths'));
  assert.ok(!unit.has('Service.IPAddressDeny'), 'the alerts go to an address outside the server');
  assert.ok(!unit.has('Service.MemoryDenyWriteExecute'), "Node's JIT needs it off");
  // As quiet as the deploy timer (H6).
  assert.equal(one(unit, 'Service.LogLevelMax'), 'notice');
  assert.equal(one(unit, 'Service.SyslogLevel'), 'notice');
});

test('no unit sets the trigger or the root: the engine decides the trigger itself', () => {
  for (const file of [...ADMIN_UNITS, ...MONITOR_UNITS, 'engine/cbvps-deploy.service']) {
    assert.doesNotMatch(read(file), /CBVPS_TRIGGER|CBVPS_ROOT/, file);
  }
});

test('the admin and monitor units are installed after the deploy units (H12)', () => {
  const destinations = [...read('engine/files').matchAll(/^(\S+) (\S+) (\d+)$/gm)];
  const deploy = destinations.findIndex(([, source]) => source === 'engine/cbvps-deploy.service');
  for (const file of [...ADMIN_UNITS, ...MONITOR_UNITS]) {
    const at = destinations.findIndex(([, source]) => source === file);
    assert.ok(at > deploy, `${file} comes after cbvps-deploy.service`);
    assert.equal(destinations[at][2], `etc/systemd/system/${file.slice('engine/'.length)}`);
    assert.equal(destinations[at][3], '644');
  }
});

test('cbvps-setup checks everything before it changes anything, and makes the accounts before the engine (H11)', () => {
  const main = /^main\(\) \{\n([\s\S]*?)^\}/m.exec(read('host/cbvps-setup'))?.[1] ?? '';
  const steps = main.split('\n').map((line) => line.trim());
  const at = (/** @type {string} */ start) => {
    const index = steps.findIndex((step) => step.startsWith(start));
    assert.ok(index >= 0, start);
    return index;
  };
  const order = ['preflight', 'if [[ -n $CHECK_ONLY', 'save_config', 'admin_user', 'packages', 'ssh_sign_in', 'firewall', 'own_accounts', 'own_folders',
    'echo "$SETUP_VERSION"', 'bash "$REPO/engine/deploy.sh"', 'bash "$ENGINE" --self-check', 'what_is_left'].map(at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test('Caddy is never in the group that opens the tunnel\'s socket (admin.md A23)', () => {
  const setup = read('host/cbvps-setup');
  assert.deepEqual([...setup.matchAll(/join_group caddy (\S+)/g)].map((match) => match[1]), ['"$WEB_GROUP"']);
  assert.match(setup, /^WEB_GROUP=cbvps-web$/m);
  assert.match(setup, /^RuntimeDirectory=caddy\nRuntimeDirectoryMode=0700"/m, 'the folder of Caddy\'s API (host.md H7)');
});

test('the manifest installs every server file in host/ and engine/, as it is (H12)', () => {
  const manifest = read('engine/files');
  const sources = [...manifest.matchAll(/^(\S+) (\S+) (\d+)$/gm)].map((match) => match[1]);
  const inRepo = ['host', 'engine', 'engine/lib'].flatMap((dir) => readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => `${dir}/${entry.name}`));
  // The example is for the owner; the manifest is this list.
  const expected = inRepo.filter((file) => !['host/host.conf.example', 'engine/files'].includes(file)).sort();
  assert.deepEqual([...sources].sort(), expected);
  for (const [, , destination, mode] of manifest.matchAll(/^(\S+) (\S+) (\d+)$/gm)) {
    assert.doesNotMatch(destination, /^\//, `${destination} is relative to the server's root`);
    assert.ok(mode === '644' || mode === '755', `${destination} mode ${mode}`);
  }
});

test('the commands and the engine are executable, and nothing else is', () => {
  const manifest = read('engine/files');
  for (const [, source, , mode] of manifest.matchAll(/^(\S+) (\S+) (\d+)$/gm)) {
    const script = read(source).startsWith('#!');
    assert.equal(mode === '755', script, `${source}: mode ${mode}`);
    assert.doesNotMatch(read(source), /\{\{[A-Z]+\}\}/, `${source}: nothing to fill in, which a v1 engine would refuse`);
  }
});
