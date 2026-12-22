// @ts-check
// The owner's servers, for the commands run on their computer (`npm run admin`, `npm run promote`): servers.conf in
// the root of this repo, which git ignores (host.md H38). One per line, `name=user@host`, read as text; the first is
// the one a command uses when it isn't told which. servers.conf.example is one to start from.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SERVERS_CONF = fileURLToPath(new URL('../servers.conf', import.meta.url));

/** @typedef {{ name: string, user: string, host: string, target: string }} Server target is `user@host`, for ssh */

/**
 * Checks every line, so nothing in it can reach `ssh` as an option.
 * @param {string} text
 * @returns {Server[]}
 */
export function parseServers(text) {
  /** @type {Server[]} */
  const servers = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const match = /^([a-z][a-z0-9-]*)\s*=\s*([a-z_][a-z0-9_-]*)@([A-Za-z0-9][A-Za-z0-9.-]*)$/.exec(line);
    if (!match) throw new Error(`servers.conf, line ${index + 1}: not name=user@host.`);
    const [, name, user, host] = match;
    if (servers.some((server) => server.name === name)) throw new Error(`servers.conf names ${name} twice.`);
    servers.push({ name, user, host, target: `${user}@${host}` });
  });
  if (servers.length === 0) throw new Error('servers.conf has no servers in it: add a line such as staging=me@example.org.');
  return servers;
}

/** @param {string} [file] */
export function readServers(file = SERVERS_CONF) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error('There is no servers.conf yet. Copy servers.conf.example to servers.conf and put your server in it.');
  }
  return parseServers(text);
}

/**
 * The server a command was told to use, or the first.
 * @param {Server[]} servers
 * @param {string} [name]
 */
export function findServer(servers, name) {
  const server = name === undefined ? servers[0] : servers.find((one) => one.name === name);
  if (!server) throw new Error(`There is no "${name}" in servers.conf. There is: ${servers.map((one) => one.name).join(', ')}.`);
  return server;
}
