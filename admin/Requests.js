// @ts-check
// Request files (admin.md A5, A12, §3.3): to act, the admin writes one line into /var/spool/cbvps-admin/<name>, and
// the engine's request handler, as root, checks it and runs the engine. The file is written under a name starting
// with a dot (which the path unit and the handler ignore), then linked to its real name, so it appears whole, at once,
// and only if no request for the project is waiting: "already exists" means "already queued".
import { randomBytes } from 'node:crypto';
import { link, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The line for each action, as the handler matches it exactly. The commit is checked before it gets here.
 * @param {'redeploy' | 'restart' | 'rollback' | 'deploy'} action
 * @param {string} [commit] 40 lowercase hex, for a rollback
 */
export function requestContent(action, commit) {
  if (action === 'rollback') {
    if (!commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('A rollback needs a full commit hash.');
    return `rollback ${commit}\n`;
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
