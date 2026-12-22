// @ts-check
// Request files (admin.md A5, A12, formats.md §3): to act, the admin writes one line into /var/spool/cbvps-admin/<name>, and
// the engine's request handler, as root, checks it and runs the engine. The file is written under a name starting
// with a dot (which the path unit and the handler ignore), then linked to its real name, so it appears whole, at once,
// and only if no request for the project is waiting: "already exists" means "already queued".
import { randomBytes } from 'node:crypto';
import { link, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NAME_PATTERN, NO_SITE } from './Paths.js';

/**
 * @typedef {'deploy' | 'redeploy' | 'restart' | 'rollback' | 'park' | 'auto-update' | 'backup' | 'updates' | 'default-site' | 'set'} Action
 */

/** What the handler takes after `set` (formats.md §3), which is at most 1000 bytes with the rest of the line. */
const CHANGES = /^(?=.{1,990}$)[A-Z][A-Z0-9_]{0,63}=[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}(?: [A-Z][A-Z0-9_]{0,63}=[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99})*$/;

/**
 * The line for each action, as the handler matches it exactly. The value is checked before it gets here, and again.
 * @param {Action} action
 * @param {string | null} [value] 40 lowercase hex for a rollback, `on` or `off` for auto update, a project or
 *   NO_SITE for the default site, `NAME=value …` for set
 */
export function requestContent(action, value) {
  if (action === 'rollback') {
    if (!value || !/^[0-9a-f]{40}$/.test(value)) throw new Error('A rollback needs a full commit hash.');
    return `rollback ${value}\n`;
  }
  if (action === 'auto-update') {
    if (value !== 'on' && value !== 'off') throw new Error('Auto update is on or off.');
    return `auto-update ${value}\n`;
  }
  if (action === 'default-site') {
    if (!value || (value !== NO_SITE && !NAME_PATTERN.test(value))) throw new Error('The default site is a project, or none.');
    return `default-site ${value}\n`;
  }
  if (action === 'set') {
    if (!value || !CHANGES.test(value)) throw new Error('A change of settings is NAME=value, with spaces between them.');
    return `set ${value}\n`;
  }
  return `${action}\n`;
}

/**
 * Writes the request; false when one is already queued for the project. Only for a name already checked.
 * @param {import('./Paths.js').Paths} paths
 * @param {string} name
 * @param {string} content
 * @returns {Promise<boolean>}
 */
export async function writeRequest(paths, name, content) {
  const temporary = join(paths.spool, `.${name}.${randomBytes(8).toString('hex')}`);
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  try {
    await link(temporary, paths.request(name));
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}
