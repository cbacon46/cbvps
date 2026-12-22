// @ts-check
// Who is signed in, and the challenges that get them there (admin.md §3.3). Both live in this process's memory: a
// restart signs everyone out.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** A challenge is good for this long, once. */
export const CHALLENGE_MS = 2 * 60 * 1000;
const IDLE_MS = 12 * 3600 * 1000;
const LONGEST_MS = 7 * 86400 * 1000;
/** A risky action needs a passkey check this recent (A25). */
export const CHECK_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 200;
const MAX_USED = 1000;
/** `__Host-`: only over HTTPS, only from this exact host, so no other site under the domain can set one. */
const COOKIE = '__Host-cbvps';

/** @param {string} value */
const hashOf = (value) => createHash('sha256').update(value).digest('hex');

/**
 * Challenges that take no memory to hand out, however many are asked for: each carries its own time and a signature
 * by a key only this process has. Only one that a real passkey answered is remembered, until it would have run out.
 * @param {() => number} now
 */
export function challenges(now) {
  const key = randomBytes(32);
  /** @type {Map<string, number>} */
  const used = new Map();
  /** @param {Buffer} body @param {string} purpose */
  const sign = (body, purpose) => createHmac('sha256', key).update(body).update(purpose).digest();
  return {
    /** @param {string} purpose what it may be used for: an answer for one thing is no good for another */
    make(purpose) {
      const body = Buffer.alloc(24);
      body.writeUIntBE(now() + CHALLENGE_MS, 0, 6);
      randomBytes(18).copy(body, 6);
      return Buffer.concat([body, sign(body, purpose)]).toString('base64url');
    },
    /** @param {string} challenge @param {string} purpose */
    works(challenge, purpose) {
      if (challenge.length !== 75) return false;
      const bytes = Buffer.from(challenge, 'base64url');
      if (bytes.length !== 56 || bytes.toString('base64url') !== challenge) return false;
      const body = bytes.subarray(0, 24);
      return timingSafeEqual(bytes.subarray(24), sign(body, purpose)) && now() < body.readUIntBE(0, 6) && !used.has(challenge);
    },
    /**
     * Uses one up, once its answer has passed every other check. False when it already was.
     * @param {string} challenge
     */
    use(challenge) {
      const time = now();
      for (const [old, until] of used) if (until <= time) used.delete(old);
      // Full only after a thousand good sign-ins in two minutes: refusing is safer than forgetting one.
      if (used.has(challenge) || used.size >= MAX_USED) return false;
      used.set(challenge, time + CHALLENGE_MS);
      return true;
    },
  };
}

/**
 * @typedef {object} Session
 * @property {string} hash the sha256 of its cookie: the cookie itself is only in the browser
 * @property {string} handle the passkey it was made with
 * @property {string} generation
 * @property {number} started
 * @property {number} seen
 * @property {number} checked when its passkey last answered
 */

/** @param {() => number} now @param {import('./Passkeys.js').PasskeyStore} store */
export function sessions(now, store) {
  /** @type {Map<string, Session>} */
  const all = new Map();
  /** @param {Session} session */
  const isOver = (session) => now() - session.seen >= IDLE_MS || now() - session.started >= LONGEST_MS;
  return {
    /**
     * Starts one.
     * @param {string} handle @param {string} generation read before the passkey was checked
     * @returns {string} the Set-Cookie header
     */
    start(handle, generation) {
      for (const session of all.values()) if (isOver(session)) all.delete(session.hash);
      // Each took a real passkey, so the oldest is one nobody will miss.
      if (all.size >= MAX_SESSIONS) all.delete(/** @type {string} */ (all.keys().next().value));
      const token = randomBytes(32).toString('base64url');
      const hash = hashOf(token);
      all.set(hash, { hash, handle, generation, started: now(), seen: now(), checked: now() });
      return `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${LONGEST_MS / 1000}`;
    },

    /**
     * The request's session, when it has one that still holds: its passkey is still registered, and nobody signed
     * everyone out, in this service or the other.
     * @param {string | undefined} cookies the Cookie header
     * @returns {Promise<Session | null>}
     */
    async find(cookies) {
      const token = new RegExp(`(?:^|; ?)${COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`).exec(cookies ?? '')?.[1];
      const session = token ? all.get(hashOf(token)) : undefined;
      if (!session) return null;
      if (isOver(session) || (await store.generation()) !== session.generation || !(await store.get(session.handle))) {
        all.delete(session.hash);
        return null;
      }
      session.seen = now();
      return session;
    },

    /** @param {Session} session */
    end: (session) => all.delete(session.hash),

    /** True when its passkey answered lately enough for a risky action. @param {Session} session */
    isFresh: (session) => now() - session.checked < CHECK_MS,
  };
}

/** The header that removes the cookie. */
export const NO_COOKIE = `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
