// @ts-check
// Where the passkeys and the one-time links are kept (admin.md §3.4): /var/lib/cbvps-admin, a folder only the
// cbvps-admin account opens. Both services use it, the one behind the SSH tunnel and the one on the web, with no lock
// between them, so nothing here is changed in place where the other could put back what was removed: a passkey is a
// file of its own, written once and deleted once, and what changes about it (its count, when it was used) is in another.
//   passkeys/<sha256 of its id>.json   { id, key, algorithm, name, added, discoverable }
//   used/<the same>.json               { count, at }
//   links/<sha256 of the token>.json   { expires }: the token itself is only ever in the link
//   signed-out                         changes each time everyone is signed out
import { createHash, randomBytes } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ALGORITHMS } from './WebAuthn.js';

/** How long a link for a new device works. */
export const LINK_MS = 15 * 60 * 1000;
/** More devices than this is a mistake. */
const MAX_PASSKEYS = 50;
const MAX_FILE = 8192;
const HANDLE = /^[0-9a-f]{64}$/;

/**
 * @typedef {object} Passkey
 * @property {string} handle the sha256 of its id: what the page and the file are called by
 * @property {string} id base64url
 * @property {string} key base64 SubjectPublicKeyInfo
 * @property {number} algorithm
 * @property {string} name
 * @property {number} added ms
 * @property {boolean} discoverable the device keeps it, so signing in needs no list of ids
 */

/** @param {string | Buffer} value */
export const handleOf = (value) => createHash('sha256').update(value).digest('hex');

/** @param {unknown} error @param {string} code */
const isCode = (error, code) => /** @type {NodeJS.ErrnoException} */ (error)?.code === code;

/**
 * A name for a device, from what was typed: one line of ordinary text.
 * @param {unknown} name
 */
export function cleanName(name) {
  const text = typeof name === 'string' ? name.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, ' ').replace(/ +/g, ' ').trim() : '';
  return [...text].slice(0, 60).join('') || 'Unnamed device';
}

/**
 * @param {import('./Paths.js').Paths} paths
 */
export function passkeyStore(paths) {
  const folder = {
    passkeys: join(paths.access, 'passkeys'),
    used: join(paths.access, 'used'),
    links: join(paths.access, 'links'),
  };
  const signedOut = join(paths.access, 'signed-out');

  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();
  /**
   * One change at a time within this process: a check and the change that depends on it can't be split by another.
   * @template T @param {() => Promise<T>} change @returns {Promise<T>}
   */
  function inTurn(change) {
    const result = queue.then(change);
    queue = result.catch(() => {});
    return result;
  }

  /** @param {string} path @returns {Promise<Record<string, unknown> | null>} */
  async function readJson(path) {
    try {
      const text = await readFile(path, 'utf8');
      const value = text.length <= MAX_FILE ? JSON.parse(text) : null;
      return value && typeof value === 'object' ? value : null;
    } catch {
      return null;
    }
  }

  /**
   * Whole or not at all: written beside, then moved into place; `once` fails when the file is already there.
   * @param {string} path @param {string} text @param {boolean} [once]
   */
  async function put(path, text, once = false) {
    const temporary = join(paths.access, `.${randomBytes(8).toString('hex')}`);
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    try {
      if (once) await link(temporary, path);
      else await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** @param {string} path */
  const ensure = (path) => mkdir(path, { recursive: true, mode: 0o700 });

  /**
   * @param {string} handle
   * @returns {Promise<Passkey | null>} null when it isn't registered (any more)
   */
  async function get(handle) {
    if (!HANDLE.test(handle)) return null;
    const data = await readJson(join(folder.passkeys, `${handle}.json`));
    if (!data || typeof data.id !== 'string' || typeof data.key !== 'string' || typeof data.algorithm !== 'number') return null;
    if (!ALGORITHMS.includes(data.algorithm) || handleOf(Buffer.from(data.id, 'base64url')) !== handle) return null;
    return {
      handle, id: data.id, key: data.key, algorithm: data.algorithm,
      name: cleanName(data.name), added: typeof data.added === 'number' ? data.added : 0, discoverable: data.discoverable === true,
    };
  }

  /** @returns {Promise<Array<Passkey & { usedAt: number | null }>>} oldest first */
  async function list() {
    const files = await readdir(folder.passkeys).catch((error) => {
      if (isCode(error, 'ENOENT')) return /** @type {string[]} */ ([]);
      throw error;
    });
    const found = await Promise.all(files.filter((file) => file.endsWith('.json')).map(async (file) => {
      const passkey = await get(file.slice(0, -5));
      if (!passkey) return null;
      const used = await readJson(join(folder.used, file));
      return { ...passkey, usedAt: typeof used?.at === 'number' ? used.at : null };
    }));
    return found.flatMap((passkey) => (passkey ? [passkey] : [])).sort((a, b) => a.added - b.added);
  }

  /** @param {string} token */
  const linkFile = (token) => join(folder.links, `${handleOf(token)}.json`);

  /** Makes every link that hasn't been used worthless. */
  const dropLinks = async () => {
    await ensure(folder.links);
    for (const file of await readdir(folder.links)) await rm(join(folder.links, file), { force: true });
  };

  return {
    get,
    list,

    /**
     * Uses up a link and keeps the passkey it was for. False when the link was used in the meantime, or ran out.
     * @param {string} token
     * @param {Omit<Passkey, 'handle'>} passkey @param {number} count @param {number} now
     */
    add: (token, passkey, count, now) => inTurn(async () => {
      if (!(await linkWorks(token, now))) return null;
      if ((await list()).length >= MAX_PASSKEYS) return null;
      try {
        // Whoever deletes the file is the one who used the link.
        await unlink(linkFile(token));
      } catch (error) {
        if (isCode(error, 'ENOENT')) return null;
        throw error;
      }
      const handle = handleOf(Buffer.from(passkey.id, 'base64url'));
      await ensure(folder.passkeys);
      await ensure(folder.used);
      await put(join(folder.used, `${handle}.json`), JSON.stringify({ count, at: now }));
      await put(join(folder.passkeys, `${handle}.json`), `${JSON.stringify(passkey)}\n`, true);
      return handle;
    }),

    /**
     * Removes a passkey, which ends its sessions in both services: they look for the file on each request.
     * @param {string} handle @param {{ keepLast: boolean }} options
     * @returns {Promise<'removed' | 'last' | 'gone'>}
     */
    remove: (handle, { keepLast }) => inTurn(async () => {
      if (!(await get(handle))) return 'gone';
      if (keepLast && (await list()).length <= 1) return 'last';
      // First, so whoever holds the device can't come back with a link they made on it.
      await dropLinks();
      await rm(join(folder.passkeys, `${handle}.json`), { force: true });
      await rm(join(folder.used, `${handle}.json`), { force: true });
      return 'removed';
    }),

    /**
     * Records a use, when its count is one that could follow the last.
     * @param {string} handle @param {number} count @param {number} now
     * @param {(last: number, count: number) => boolean} plausible
     */
    use: (handle, count, now, plausible) => inTurn(async () => {
      const file = join(folder.used, `${handle}.json`);
      const used = await readJson(file);
      if (!plausible(typeof used?.count === 'number' ? used.count : 0, count)) return false;
      await ensure(folder.used);
      await put(file, JSON.stringify({ count, at: now }));
      return true;
    }),

    linkWorks,

    /**
     * Makes a link's token, in place of any link made before.
     * @param {number} now
     */
    makeLink: (now) => inTurn(async () => {
      const token = randomBytes(32).toString('base64url');
      await dropLinks();
      await put(linkFile(token), JSON.stringify({ expires: now + LINK_MS }), true);
      return token;
    }),

    /**
     * What a session must match: it changes when everyone is signed out, by either service. An error reading it is
     * thrown, not taken for "nobody was".
     * @returns {Promise<string>}
     */
    async generation() {
      try {
        return await readFile(signedOut, 'utf8');
      } catch (error) {
        if (isCode(error, 'ENOENT')) return '';
        throw error;
      }
    },

    signOutAll: () => inTurn(async () => {
      await dropLinks();
      await put(signedOut, randomBytes(16).toString('hex'));
    }),
  };

  /** @param {unknown} token @param {number} now */
  async function linkWorks(token, now) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const data = await readJson(linkFile(token));
    return typeof data?.expires === 'number' && now < data.expires;
  }
}

/** @typedef {ReturnType<typeof passkeyStore>} PasskeyStore */
