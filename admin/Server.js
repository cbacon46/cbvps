// @ts-check
// The admin page (docs/admin.md): one private page for the whole server, run twice from the same code.
//   node admin/Server.js --socket /run/cbvps-admin/admin.sock   for the SSH tunnel, which is the sign-in
//   node admin/Server.js --web /run/cbvps-web/web.sock          for Caddy, at https://admin.<DOMAIN>, with passkeys
//   node admin/Server.js --port 8081                            on 127.0.0.1, for a computer without Unix sockets
// CBVPS_ROOT puts every path it reads or writes under another folder, as for the engine. The tests and the preview
// build it with createAdmin() and stand-ins for the server's commands.
import { createServer } from 'node:http';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHandler } from './App.js';

export { createHandler } from './App.js';
export { HEADERS } from './Http.js';

/**
 * An HTTP server for the admin, not yet listening.
 * @param {import('./App.js').AdminOptions} [options]
 */
export function createAdmin(options = {}) {
  const handler = createHandler(options);
  // How often Node looks for requests that took too long; its own 30 seconds would let them hold every connection.
  const server = createServer({ connectionsCheckingInterval: 2000 }, (request, response) => {
    void handler(request, response);
  });
  // The whole request has to arrive within this, however slowly it is sent.
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxConnections = 512;
  return server;
}

/**
 * Listens on a Unix socket (A2): a socket left by an earlier run is removed first, and the new one is made `660`, so
 * only its group can open it: cbvps-admin for the tunnel, cbvps-web, which Caddy is in, for the web. Anything else at the path is left alone and stops the start.
 * @param {import('node:http').Server} server
 * @param {string} socket
 */
export async function listenOnSocket(server, socket) {
  try {
    const stats = await lstat(socket);
    if (!stats.isSocket()) throw new Error(`${socket} exists and isn't a socket; not touching it.`);
    await unlink(socket);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(socket, () => {
      server.off('error', fail);
      done(undefined);
    });
  });
  await chmod(socket, 0o660);
}

/**
 * Listens on 127.0.0.1 only: every app on the server could reach a port, so the server itself uses a socket (A2).
 * @param {import('node:http').Server} server
 * @param {number} port 0 picks a free one
 * @returns {Promise<number>} the port
 */
export function listenOnPort(server, port) {
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      const address = server.address();
      done(typeof address === 'object' && address ? address.port : port);
    });
  });
}

/** @param {string[]} args */
function parseArgs(args) {
  const [flag, value, ...rest] = args;
  if (rest.length === 0 && (flag === '--socket' || flag === '--web') && value) return { socket: value, web: flag === '--web' };
  if (rest.length === 0 && flag === '--port' && /^\d{1,5}$/.test(value ?? '') && Number(value) <= 65535) {
    return { port: Number(value) };
  }
  return null;
}

async function main() {
  const where = parseArgs(process.argv.slice(2));
  if (!where) {
    console.error('Usage: node admin/Server.js --socket <path> | --web <path> | --port <n>');
    process.exit(2);
  }
  const server = createAdmin({ web: where.web ?? false });
  if (where.socket !== undefined) {
    await listenOnSocket(server, where.socket);
    console.log(`The admin page is listening on ${where.socket}${where.web ? ', for the web' : ''}.`);
  } else {
    const port = await listenOnPort(server, where.port ?? 0);
    console.log(`The admin page is at http://localhost:${port}`);
  }
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
    process.on(signal, () => {
      server.close();
      process.exit(0);
    });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
