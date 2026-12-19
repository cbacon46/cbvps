// @ts-check
// Checks the files the server repo installs on the VPS against docs/host.md: the main Caddyfile and its (common)
// snippet (H7), the site files, journald retention (H6), the deploy units (H16), and host.conf (H11). These run
// anywhere, Windows included; the engine's behaviour is checked in Engine.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
/** @param {string} path relative to the repo */
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

/** The body of a top-level Caddyfile block that starts with `head {`, or undefined. */
function caddyBlock(/** @type {string} */ text, /** @type {string} */ head) {
  const escaped = head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped} \\{\\n([\\s\\S]*?)^\\}`, 'm').exec(text)?.[1];
}

test('the main Caddyfile defines (common) and then imports every site file (H7)', () => {
  const caddyfile = read('host/Caddyfile');
  const common = caddyBlock(caddyfile, '(common)');
  assert.ok(common, 'there is a (common) snippet');
  // Every site is staging: a header keeps it out of search engines. No robots.txt Disallow, which would hide it.
  assert.match(common, /X-Robots-Tag "noindex, nofollow"/);
  assert.match(common, /Strict-Transport-Security "max-age=31536000"/);
  assert.match(common, /^\tencode zstd gzip$/m);
  assert.match(common, /output discard/, 'access logs are off');
  const imports = caddyfile.indexOf('import /etc/caddy/sites/*.caddy');
  assert.ok(imports > caddyfile.indexOf('(common) {'), 'the snippet comes before the sites that import it');
  assert.doesNotMatch(caddyfile, /^[ \t]*[^#\s].*robots\.txt/m, 'no robots.txt outside comments');
});

test('every site block in the landing page site file imports (common) (H7)', () => {
  const site = read('host/cbvps.caddy');
  const heads = [...site.matchAll(/^([^#\s].*?) \{$/gm)].map((match) => match[1]);
  assert.deepEqual(heads, ['{{DOMAIN}}', 'www.{{DOMAIN}}']);
  for (const head of heads) {
    assert.match(caddyBlock(site, head) ?? '', /^\timport common$/m, head);
  }
});

test('host.conf sets the admin user, the landing page domain and the certificate email, and nothing else (H11)', () => {
  const conf = read('host/host.conf');
  const lines = conf.split('\n').filter((line) => line && !line.startsWith('#'));
  const keys = lines.map((line) => /^([A-Z_]+)=(\S+)$/.exec(line)?.[1]);
  assert.deepEqual(keys, ['ADMIN_USER', 'DOMAIN', 'CERT_EMAIL']);
});

test('every {{KEY}} in the files the deploy installs is set in host.conf', () => {
  const keys = new Set([...read('host/host.conf').matchAll(/^([A-Z_]+)=/gm)].map((match) => match[1]));
  const manifest = read('engine/files');
  for (const [, source] of manifest.matchAll(/^(\S+) \S+ \d+$/gm)) {
    for (const [, key] of read(source).matchAll(/\{\{([A-Z_]+)\}\}/g)) {
      assert.ok(keys.has(key), `${source} uses {{${key}}}`);
    }
  }
});

test('logs are kept 30 days, for the whole host (H6)', () => {
  assert.match(read('host/journald.conf'), /^\[Journal\]\nMaxRetentionSec=30day$/m);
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

test('the manifest installs every server file in host/ and engine/, each from a file in the repo (H12)', () => {
  const manifest = read('engine/files');
  const sources = [...manifest.matchAll(/^(\S+) (\S+) (\d+)$/gm)].map((match) => match[1]);
  const inRepo = ['host', 'engine'].flatMap((dir) => readdirSync(join(ROOT, dir)).map((file) => `${dir}/${file}`));
  // host.conf is read, not installed; the manifest is this list.
  const expected = inRepo.filter((file) => !['host/host.conf', 'engine/files'].includes(file)).sort();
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
  }
});
