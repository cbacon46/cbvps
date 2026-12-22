// @ts-check
// Checks the landing page against plan.md: it needs nothing the security policy blocks (C6), and every file it uses
// exists with the exact capitalization Linux needs. What the engine makes of it is checked in Server.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const PAGE = readFileSync(join(PUBLIC_DIR, 'Index.html'), 'utf8');

/** True when the path exists under public/ with exactly this capitalization (Windows ignores it; Linux doesn't). */
function existsExactly(/** @type {string} */ relativePath) {
  let dir = PUBLIC_DIR;
  for (const part of relativePath.split('/')) {
    if (!readdirSync(dir).includes(part)) return false;
    dir = join(dir, part);
  }
  return true;
}

test('the page has a place for the projects, and names no server', () => {
  assert.equal(PAGE.split('<!-- projects -->').length, 2);
  assert.doesNotMatch(PAGE, /https?:\/\//, 'the engine writes every link (C3)');
  assert.deepEqual([...new Set(PAGE.match(/\{\{[A-Z]+\}\}/g))], ['{{DOMAIN}}']);
});

test('the page has nothing the security policy blocks', () => {
  assert.doesNotMatch(PAGE, /<script/i, 'no scripts (C2)');
  assert.doesNotMatch(PAGE, /<style/i, 'no <style> blocks');
  assert.doesNotMatch(PAGE, /\sstyle=/i, 'no style attributes');
  assert.doesNotMatch(PAGE, /\son[a-z]+=/i, 'no on* attributes');
});

test('every file the page and its CSS use exists, with the same capitalization', () => {
  const references = [...PAGE.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(references.length > 0);
  for (const ref of references) {
    assert.ok(!ref.startsWith('/'), `${ref} is relative, so the page also opens straight from disk`);
    assert.ok(existsExactly(ref), `${ref} exists in public/`);
  }
  const css = readFileSync(join(PUBLIC_DIR, 'css', 'Site.css'), 'utf8');
  for (const [, ref] of css.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
    assert.ok(existsExactly(join('css', ref).replaceAll('\\', '/')), `${ref} in Site.css exists`);
  }
  assert.doesNotMatch(css, /@import/, 'no stylesheet from another host (C9)');
});
