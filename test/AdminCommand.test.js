// @ts-check
// `npm run admin` (admin.md §4): the tunnel it opens is the one the document describes, to a server in servers.conf,
// and it only reports the page ready once something answers on the port.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { portAnswers, tunnelArgs } from '../scripts/Admin.js';
import { findServer, parseServers, readServers } from '../scripts/Servers.js';
import { REPO } from './support/FakeServer.js';

const EXAMPLE = readFileSync(join(REPO, 'servers.conf.example'), 'utf8');

test('the tunnel goes from a port on this computer only to the admin page\'s socket, as the admin account', () => {
  const args = tunnelArgs(findServer(parseServers(EXAMPLE)), 8081);
  assert.deepEqual(args, ['-N', '-o', 'ExitOnForwardFailure=yes', '-L', '127.0.0.1:8081:/run/cbvps-admin/admin.sock', 'me@staging.example.org']);
  // The socket is the one the page's unit listens on.
  assert.match(readFileSync(join(REPO, 'engine', 'cbvps-admin.service'), 'utf8'), /--socket \/run\/cbvps-admin\/admin\.sock/);
  assert.throws(() => tunnelArgs(findServer(parseServers(EXAMPLE)), 80), /can't be a port/);
});

test('servers.conf: the first server unless another is named, comments and blank lines skipped', () => {
  const servers = parseServers('# mine\r\n\r\nstaging=me@staging.example.org\r\n  production = deploy_1@203.0.113.7\n');
  assert.deepEqual(servers.map(({ name, target }) => [name, target]), [['staging', 'me@staging.example.org'], ['production', 'deploy_1@203.0.113.7']]);
  assert.equal(findServer(servers).name, 'staging');
  assert.equal(findServer(servers, 'production').host, '203.0.113.7');
  assert.throws(() => findServer(servers, 'other'), /no "other".*staging, production/);
});

test('servers.conf: a line that isn\'t a server is refused, so nothing reaches ssh as an option', () => {
  for (const line of ['staging', 'staging=example.org', 'staging=me@-oProxyCommand=x', 'staging=-oX@example.org', 'staging=me@example.org -v', 'Staging=me@example.org', '=me@example.org']) {
    assert.throws(() => parseServers(`${line}\n`), /line 1: not name=user@host/, line);
  }
  assert.throws(() => parseServers('a=me@b\na=me@c\n'), /twice/);
  assert.throws(() => parseServers('# nothing\n'), /no servers/);
  assert.throws(() => readServers(join(REPO, 'no-such-file')), /Copy servers\.conf\.example/);
});

test('servers.conf stays out of the repo (host.md H38)', () => {
  assert.match(readFileSync(join(REPO, '.gitignore'), 'utf8'), /^servers\.conf$/m);
});

test('the page is reported ready only once the port answers', async () => {
  const server = createServer((socket) => socket.destroy());
  await new Promise((done) => server.listen(0, '127.0.0.1', () => done(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  assert.equal(await portAnswers(port, 5000), true);
  await new Promise((done) => server.close(() => done(undefined)));
  assert.equal(await portAnswers(port, 700), false, 'nothing listening');
  assert.equal(await portAnswers(port, 60_000, () => true), false, 'the tunnel already closed');
});
