// @ts-check
// Checks passkeys (admin.md §3.2) with node:crypto alone: a new one being registered, and a signature from one that
// is. What comes from the browser is bytes from the internet until every check here has passed. The browser's own
// getPublicKey() and getAuthenticatorData() stand in for reading CBOR: with attestation `none` nothing vouches for the
// key in either form, what vouches for it is the one-time link, and the key is still checked to be the one the
// authenticator's data holds.
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

/** COSE names for the signatures accepted: ES256, EdDSA (Ed25519), and RS256, which Windows Hello may use. */
export const ALGORITHMS = [-7, -8, -257];
const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const HAS_CREDENTIAL = 0x40;

/**
 * Something about the answer is wrong. The message is for the person signing in and the log: it never holds any of
 * what was sent.
 */
export class Refused extends Error {}

/**
 * @typedef {object} PublicKey
 * @property {string} key base64 of its SubjectPublicKeyInfo
 * @property {number} algorithm one of ALGORITHMS
 *
 * @typedef {{ challenge: string, crossOrigin?: unknown, topOrigin?: unknown, origin: string, type: string }} ClientData
 */

/** @param {string | Buffer} data */
const sha256 = (data) => createHash('sha256').update(data).digest();

/**
 * Strict base64url, without padding, as the page's script sends it.
 * @param {unknown} value @param {number} max bytes
 */
export function fromBase64url(value, max) {
  if (typeof value !== 'string' || value === '' || value.length > Math.ceil((max * 4) / 3)) throw new Refused('The answer isn\'t complete.');
  const bytes = Buffer.from(value, 'base64url');
  // Buffer skips what it doesn't know; a value that doesn't come back the same wasn't base64url.
  if (bytes.toString('base64url') !== value) throw new Refused('The answer isn\'t complete.');
  return bytes;
}

/**
 * The part the browser vouches for: that this is the kind of answer asked for, to one of our challenges, on our page.
 * @param {Buffer} bytes
 * @param {object} expected
 * @param {'webauthn.create' | 'webauthn.get'} expected.type
 * @param {string} expected.origin
 * @param {(challenge: string) => boolean} expected.isChallenge
 * @returns {string} the challenge
 */
function checkClientData(bytes, { type, origin, isChallenge }) {
  /** @type {ClientData} */
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    // Its message quotes the text, so it isn't passed on.
    throw new Refused('The answer isn\'t complete.');
  }
  if (!data || typeof data !== 'object' || data.type !== type) throw new Refused('That is an answer to something else.');
  if (typeof data.challenge !== 'string' || !isChallenge(data.challenge)) throw new Refused('That took too long, or was already used. Try again.');
  if (data.origin !== origin) throw new Refused('That answer was made on another site.');
  if ((data.crossOrigin !== undefined && data.crossOrigin !== false) || data.topOrigin !== undefined) throw new Refused('That answer was made inside another site\'s page.');
  return data.challenge;
}

/**
 * The part the authenticator vouches for: the site, and that a person was there and proved who they are.
 * @param {Buffer} data
 * @param {string} rpId
 */
function checkAuthenticatorData(data, rpId) {
  if (data.length < 37) throw new Refused('The answer isn\'t complete.');
  if (!timingSafeEqual(data.subarray(0, 32), sha256(rpId))) throw new Refused('That passkey is for another site.');
  const flags = data[32];
  if (!(flags & USER_PRESENT)) throw new Refused('The passkey didn\'t see anyone there.');
  if (!(flags & USER_VERIFIED)) throw new Refused('The passkey didn\'t check it was you: it needs a PIN, a fingerprint or a face.');
  return { flags, count: data.readUInt32BE(33) };
}

/**
 * The key as an object, when it is of the kind its algorithm says.
 * @param {Buffer} der SubjectPublicKeyInfo
 * @param {unknown} algorithm
 */
function readKey(der, algorithm) {
  let key;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    throw new Refused('That kind of passkey isn\'t supported.');
  }
  const { asymmetricKeyType: kind, asymmetricKeyDetails: details } = key;
  const bits = details?.modulusLength ?? 0;
  const fits = (algorithm === -7 && kind === 'ec' && details?.namedCurve === 'prime256v1')
    || (algorithm === -8 && kind === 'ed25519')
    || (algorithm === -257 && kind === 'rsa' && bits >= 2048 && bits <= 4096);
  if (!fits) throw new Refused('That kind of passkey isn\'t supported.');
  return key;
}

/**
 * Checks a new passkey.
 * @param {Record<string, unknown>} answer from the page's script: id, clientDataJSON, authenticatorData, publicKey
 *   (base64url) and algorithm
 * @param {{ rpId: string, origin: string, isChallenge: (challenge: string) => boolean }} expected
 * @returns {PublicKey & { id: string, count: number, challenge: string }} id is base64url
 */
export function checkRegistration(answer, { rpId, origin, isChallenge }) {
  const id = fromBase64url(answer.id, 1023);
  const challenge = checkClientData(fromBase64url(answer.clientDataJSON, 4096), { type: 'webauthn.create', origin, isChallenge });
  const data = fromBase64url(answer.authenticatorData, 4096);
  const { flags, count } = checkAuthenticatorData(data, rpId);
  // After the 37 bytes: 16 naming the model, 2 with the id's length, the id, then the key.
  if (!(flags & HAS_CREDENTIAL) || data.length < 55) throw new Refused('The answer has no passkey in it.');
  const keyStart = 55 + data.readUInt16BE(53);
  if (!data.subarray(55, keyStart).equals(id)) throw new Refused('The answer is about another passkey.');
  const key = readKey(fromBase64url(answer.publicKey, 2048), answer.algorithm);
  const held = data.subarray(keyStart);
  const { x, y, n } = key.export({ format: 'jwk' });
  if (![x, y, n].every((part) => part === undefined || held.includes(Buffer.from(part, 'base64url')))) {
    throw new Refused('The answer is about another passkey.');
  }
  return {
    id: id.toString('base64url'),
    key: key.export({ format: 'der', type: 'spki' }).toString('base64'),
    algorithm: /** @type {number} */ (answer.algorithm),
    count,
    challenge,
  };
}

/**
 * Checks a signature from a passkey that is registered. The caller checks the count against the last one.
 * @param {Record<string, unknown>} answer clientDataJSON, authenticatorData and signature (base64url)
 * @param {PublicKey} passkey
 * @param {{ rpId: string, origin: string, isChallenge: (challenge: string) => boolean }} expected
 * @returns {{ challenge: string, count: number }}
 */
export function checkAssertion(answer, passkey, { rpId, origin, isChallenge }) {
  const clientData = fromBase64url(answer.clientDataJSON, 4096);
  const data = fromBase64url(answer.authenticatorData, 4096);
  const signature = fromBase64url(answer.signature, 1024);
  const challenge = checkClientData(clientData, { type: 'webauthn.get', origin, isChallenge });
  const { count } = checkAuthenticatorData(data, rpId);
  const key = readKey(Buffer.from(passkey.key, 'base64'), passkey.algorithm);
  const signed = Buffer.concat([data, sha256(clientData)]);
  let good = false;
  try {
    good = verify(passkey.algorithm === -8 ? null : 'sha256', signed, key, signature);
  } catch {
    good = false;
  }
  if (!good) throw new Refused('The signature is wrong.');
  return { challenge, count };
}

/**
 * A passkey that counts its uses must count up: one that doesn't may be a copy. Those that sync always say 0.
 * @param {number} last @param {number} count
 */
export const countIsPlausible = (last, count) => (last === 0 && count === 0) || count > last;
