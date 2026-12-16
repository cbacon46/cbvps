// @ts-check
// Checks the page against plan.md: the project list matches the projects table (C3), the page needs nothing the
// security policy blocks (C6), every file it uses exists with the exact capitalization Linux needs, and the Caddy
// site file serves public/ with the page as its index (C5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');
const PAGE = readFileSync(join(PUBLIC_DIR, 'Index.html'), 'utf8');
const PLAN = readFileSync(join(ROOT, 'docs', 'plan.md'), 'utf8');
const CADDY = readFileSync(join(ROOT, 'scripts', 'vps', 'cbvps.caddy'), 'utf8');
const DOMAIN = 'cbvps.tech';

/** Subdomains in the projects table of plan.md §3: rows that start with a `name.cbvps.tech` cell. */
function plannedSubdomains() {
  const section = PLAN.split(/^## /m).find((part) => part.startsWith('3.'));
  assert.ok(section, 'plan.md has a §3');
  return [...section.matchAll(/^\| `([a-z0-9-]+)\.cbvps\.tech` \|/gm)].map((match) => match[1]).sort();
}

/** The project links on the page, as { href, host } where host is the text the card shows. */
function pageProjects() {
  return [...PAGE.matchAll(/<a class="project" href="([^"]*)">([\s\S]*?)<\/a>/g)].map((match) => ({
    href: match[1],
    host: /<span class="project-host">([^<]*)<\/span>/.exec(match[2])?.[1],
  }));
}

/** True when the path exists under public/ with exactly this capitalization (Windows ignores it; Linux doesn't). */
function existsExactly(relativePath) {
  let dir = PUBLIC_DIR;
  for (const part of relativePath.split('/')) {
    if (!readdirSync(dir).includes(part)) return false;
    dir = join(dir, part);
  }
  return true;
}

test('the page lists exactly the projects in the plan, in either direction', () => {
  const planned = plannedSubdomains();
  assert.ok(planned.length > 0, 'the projects table has at least one row');
  const listed = pageProjects().map(({ href }) => /^https:\/\/([a-z0-9-]+)\.cbvps\.tech\/$/.exec(href)?.[1]).sort();
  assert.deepEqual(listed, planned);
});

test('each project card links over HTTPS and shows the host it links to', () => {
  for (const { href, host } of pageProjects()) {
    assert.match(href, /^https:\/\/[a-z0-9-]+\.cbvps\.tech\/$/);
    assert.equal(host, new URL(href).host, `the card for ${href} shows its host`);
    assert.ok(host?.endsWith(`.${DOMAIN}`));
  }
});

test('the page has nothing the security policy blocks', () => {
  assert.doesNotMatch(PAGE, /<script/i, 'no scripts (C2)');
  assert.doesNotMatch(PAGE, /<style/i, 'no <style> blocks');
  assert.doesNotMatch(PAGE, /\sstyle=/i, 'no style attributes');
  assert.doesNotMatch(PAGE, /\son[a-z]+=/i, 'no on* attributes');
});

test('every file the page and its CSS use exists, with the same capitalization', () => {
  const references = [...PAGE.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((match) => match[1]);
  const local = references.filter((ref) => !/^https?:/.test(ref));
  assert.ok(local.length > 0);
  for (const ref of local) {
    assert.ok(!ref.startsWith('/'), `${ref} is relative, so the page also opens straight from disk`);
    assert.ok(existsExactly(ref), `${ref} exists in public/`);
  }
  for (const ref of references.filter((ref) => /^https?:/.test(ref))) {
    assert.ok(new URL(ref).host.endsWith(`.${DOMAIN}`), `${ref} goes to a cbvps.tech project only (C9)`);
  }

  const css = readFileSync(join(PUBLIC_DIR, 'css', 'Site.css'), 'utf8');
  for (const [, ref] of css.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
    assert.ok(existsExactly(join('css', ref).replaceAll('\\', '/')), `${ref} in Site.css exists`);
  }
  assert.doesNotMatch(css, /@import/, 'no stylesheet from another host (C9)');
});

test('Caddy serves public/ with Index.html as the index and the security headers', () => {
  assert.match(CADDY, /^cbvps\.tech \{$/m);
  assert.match(CADDY, /root \* \/srv\/cbvps\/public$/m, 'serves public/, never the clone (C5)');
  assert.match(CADDY, /index Index\.html$/m);
  assert.ok(existsExactly('Index.html'));
  assert.match(CADDY, /Content-Security-Policy "default-src 'self'; frame-ancestors 'none'"/);
  assert.match(CADDY, /X-Content-Type-Options "nosniff"/);
  assert.match(CADDY, /Referrer-Policy "same-origin"/);
  assert.match(CADDY, /Strict-Transport-Security "max-age=\d+"/);
});

test('Caddy redirects www to the bare domain, keeping the path', () => {
  const block = /^www\.cbvps\.tech \{\n([\s\S]*?)^\}/m.exec(CADDY);
  assert.ok(block, 'there is a www.cbvps.tech site (C8)');
  assert.equal(block[1].trim(), 'redir https://cbvps.tech{uri} permanent', 'it only redirects');
});
