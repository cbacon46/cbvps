// @ts-check
// `npm run promote` (host.md H35): only a commit staging runs, healthy, goes to production, and only forward.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveBranch, plan, readyCommit, remoteCommand } from '../scripts/Promote.js';

const COMMIT = 'a'.repeat(40);
const NOW = 1_800_000_000;
/** @param {{ server?: string, project?: string, monitor?: unknown }} [parts] */
const answer = ({ server = 'ENVIRONMENT=staging', project = `NAME=shop\nCOMMIT=${COMMIT}\nSTATIC=\nPARKED=`, monitor = { checked: NOW - 30, up: true } } = {}) =>
  [server, project, JSON.stringify(monitor)].map((text) => `${text}\n---- cbvps ----\n`).join('');

test('only what staging runs, healthy, may go', () => {
  assert.equal(readyCommit(answer(), 'shop', NOW), COMMIT);
  assert.equal(readyCommit(answer({ project: `COMMIT=${COMMIT}\nSTATIC=1`, monitor: { checked: 1, up: null } }), 'shop', NOW), COMMIT, 'a static project has nothing to be healthy');
  /** @type {[Parameters<typeof answer>[0], RegExp][]} */
  const cases = [
    [{ server: 'ENVIRONMENT=production' }, /isn't a staging server/],
    [{ server: '' }, /isn't a staging server/],
    [{ project: '' }, /hasn't deployed shop/],
    [{ project: 'COMMIT=--force' }, /hasn't deployed shop/],
    [{ project: `COMMIT=${COMMIT}\nPARKED=2026-12-01T00:00:00Z` }, /parked/],
    [{ monitor: { checked: NOW - 30, up: false, detail: 'HTTP 502' } }, /isn't healthy on staging: HTTP 502/],
    [{ monitor: { checked: NOW - 30, up: null } }, /isn't healthy/],
    [{ monitor: { checked: NOW - 3600, up: true } }, /hasn't looked at shop lately/],
    [{ monitor: 'x' }, /hasn't looked at shop lately/],
  ];
  for (const [parts, why] of cases) assert.throws(() => readyCommit(answer(parts), 'shop', NOW), why);
  assert.throws(() => readyCommit('', 'shop', NOW));
});

test('the server is only read, without sudo', () => {
  assert.match(remoteCommand('shop'), /^(cat \/var\/lib\/cbvps[a-z/.-]+; echo '[a-z -]+'(; )?){3}$/);
});

/** @type {string} */
let base;
/** @type {string} */
let work;
/** @param {string} cwd @param {string[]} args */
function git(cwd, ...args) {
  const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}
const commit = (/** @type {string} */ subject) => {
  git(work, 'commit', '-q', '--allow-empty', '-m', subject);
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/master');
  return git(work, 'rev-parse', 'HEAD');
};
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cbvps-promote-'));
  git(base, 'init', '-q', '--bare', 'origin.git');
  git(base, 'clone', '-q', 'origin.git', 'work');
  work = join(base, 'work');
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});
const production = () => git(join(base, 'origin.git'), 'rev-parse', 'production');

test('production moves forward to staging\'s commit, not to the newest', () => {
  const first = commit('First');
  assert.equal(plan(work, first).from, '');
  moveBranch(work, first);
  assert.equal(production(), first);
  assert.deepEqual(plan(work, first).commits, []);
  const second = commit('Second');
  commit('Third, not on staging yet');
  assert.match(plan(work, second).commits.join('\n'), /^[0-9a-f]+ Second$/);
  const sly = commit('Bad\u001b[2K\rGood \u202e');
  assert.match(plan(work, sly).commits[0], /^[0-9a-f]+ Bad\[2KGood ?$/, 'a subject can\'t rewrite the list');
  moveBranch(work, second);
  assert.equal(production(), second);
});

test('it never goes back, sideways, or to a commit the repo doesn\'t have', () => {
  const first = commit('First');
  const second = commit('Second');
  moveBranch(work, second);
  assert.throws(() => plan(work, first), /newer than staging's/);
  assert.throws(() => moveBranch(work, first), 'git refuses it too');
  git(work, 'checkout', '-q', '-b', 'other', first);
  git(work, 'commit', '-q', '--allow-empty', '-m', 'Elsewhere');
  assert.throws(() => plan(work, git(work, 'rev-parse', 'HEAD')), /has commits staging's/);
  assert.throws(() => plan(work, COMMIT), /Is it this project's repo/);
  assert.equal(production(), second);
});
