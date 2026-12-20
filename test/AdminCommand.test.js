// @ts-check
// `npm run admin` (admin.md §4): the tunnel it opens is the one the document describes, to the account and server in
// host/host.conf, and it only reports the page ready once something answers on the port.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { portAnswers, tunnelArgs } from '../scripts/Admin.js';
import { REPO } from './support/FakeServer.js';

test('the tunnel goes from a port on this computer only to the admin page\'s socket, as the admin account', () => {
  const args = tunnelArgs(readFileSync(join(REPO, 'host', 'host.conf'), 'utf8'), 8081);
  assert.deepEqual(args, ['-N', '-o', 'ExitOnForwardFailure=yes', '-L', '127.0.0.1:8081:/run/cbvps-admin/admin.sock', 'cbacon@cbvps.tech']);
  // The socket is the one the page's unit listens on.
  assert.match(readFileSync(join(REPO, 'engine', 'cbvps-admin.service'), 'utf8'), /\/run\/cbvps-admin\/admin\.sock|RuntimeDirectory=cbvps-admin/);
});

test('the tunnel refuses a host.conf without the account or domain, values that aren\'t names, and a bad port', () => {
  assert.throws(() => tunnelArgs('DOMAIN=example.com\n', 8081), /needs ADMIN_USER and DOMAIN/);
  assert.throws(() => tunnelArgs('ADMIN_USER=me\nDOMAIN=-oProxyCommand=x\n', 8081), /isn't an account or a host name/);
  assert.throws(() => tunnelArgs('ADMIN_USER=-oX\nDOMAIN=example.com\n', 8081), /isn't an account or a host name/);
  assert.throws(() => tunnelArgs('ADMIN_USER=me\nDOMAIN=example.com\n', 80), /can't be a port/);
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
