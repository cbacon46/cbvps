// @ts-check
// Opens the admin page from this computer (admin.md §4): `npm run admin`. It starts the SSH tunnel to the page's
// socket on the server, waits until the tunnel answers, and opens http://localhost:8081 in the browser. The tunnel
// stays up while this runs; Ctrl+C closes it. The account and the server come from host/host.conf (ADMIN_USER and
// DOMAIN); PORT changes the port on this computer. It needs `ssh` on PATH and the admin account's key, as any
// sign-in to the server does.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_CONF = fileURLToPath(new URL('../host/host.conf', import.meta.url));
/** The admin page's socket on the server (admin.md A2). */
const SOCKET = '/run/cbvps-admin/admin.sock';
const DEFAULT_PORT = 8081;
/** How long the tunnel may take to answer, sign-in included (a key's passphrase is typed in this time). */
const WAIT_MS = 120_000;

/**
 * The `ssh` arguments for the tunnel: no remote command, and stop if the port on this computer can't be had.
 * @param {string} hostConf the text of host/host.conf
 * @param {number} port the port on this computer
 */
export function tunnelArgs(hostConf, port) {
  /** @param {string} key */
  const value = (key) => new RegExp(`^${key}=(.+)$`, 'm').exec(hostConf)?.[1].trim();
  const user = value('ADMIN_USER');
  const domain = value('DOMAIN');
  if (!user || !domain) throw new Error('host/host.conf needs ADMIN_USER and DOMAIN.');
  if (!/^[a-z_][a-z0-9_-]*$/.test(user) || !/^[a-z0-9.-]+$/.test(domain)) {
    throw new Error('ADMIN_USER or DOMAIN in host/host.conf isn\'t an account or a host name.');
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`"${port}" can't be a port: a number from 1024 to 65535.`);
  return ['-N', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${port}:${SOCKET}`, `${user}@${domain}`];
}

/**
 * Resolves true once something accepts connections on the port, false when the time runs out or `stopped` says so.
 * @param {number} port @param {number} waitMs @param {() => boolean} stopped
 */
export function portAnswers(port, waitMs, stopped = () => false) {
  const until = Date.now() + waitMs;
  return new Promise((done) => {
    const attempt = () => {
      if (stopped() || Date.now() > until) return done(false);
      const socket = connect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        done(true);
      });
      socket.once('error', () => {
        socket.destroy();
        setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

/** Opens a URL in this computer's browser. @param {string} url */
function openBrowser(url) {
  const [command, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function main() {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const args = tunnelArgs(readFileSync(HOST_CONF, 'utf8'), port);
  const url = `http://localhost:${port}`;
  console.log(`Opening the tunnel: ssh ${args.join(' ')}`);
  // ssh keeps the terminal, to ask for a key's passphrase or about a new host key.
  const ssh = spawn('ssh', args, { stdio: 'inherit' });
  let ended = false;
  ssh.on('error', (error) => {
    ended = true;
    console.error(`ssh didn't start: ${error.message}`);
    process.exitCode = 1;
  });
  ssh.on('exit', (code) => {
    ended = true;
    if (code) {
      console.error('The tunnel closed. If the page never opened: the admin account signs out and in once after cbvps-setup adds it to the cbvps-admin group (docs/admin.md §4).');
    }
    process.exitCode = code ?? 0;
  });
  if (await portAnswers(port, WAIT_MS, () => ended)) {
    console.log(`The admin page is at ${url}. Ctrl+C closes the tunnel.`);
    openBrowser(url);
  } else if (!ended) {
    console.error(`Nothing answered on ${url} in ${WAIT_MS / 1000} seconds.`);
    ssh.kill();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
