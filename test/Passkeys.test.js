// @ts-check
// The admin page on the web (docs/admin.md §3): signing in with a passkey, adding a device with a one-time link, the
// check before a risky action, and what nobody gets without them. A stand-in authenticator signs with real keys, the
// way a browser and a device would, so each check can be failed on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { request } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdmin, listenOnPort } from '../admin/Server.js';
import { makePaths } from '../admin/Paths.js';
import { cleanName, passkeyStore } from '../admin/Passkeys.js';
import { challenges } from '../admin/Sessions.js';
import { localPath } from '../admin/Http.js';
import { countIsPlausible } from '../admin/WebAuthn.js';
import { fakeHash, writeRootFile, writeStatus } from '../scripts/AdminDemo.js';
import { REPO } from './support/FakeServer.js';

const HOST = 'admin.example.org';
const ORIGIN = `https://${HOST}`;
const ACCESS = '/var/lib/cbvps-admin';
const SPOOL = '/var/spool/cbvps-admin';
const START = Date.parse('2026-12-19T12:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const COMMITS = [0, 1, 2].map((index) => fakeHash(`alpha-${index}`));

/** @param {string | Buffer} data */
const sha256 = (data) => createHash('sha256').update(data).digest();
/** @param {Buffer | string} data */
const b64 = (data) => Buffer.from(data).toString('base64url');

// ---- A stand-in for a browser with an authenticator ----------------------------------------------------------------

/**
 * What a test changes in an otherwise good answer.
 * @typedef {object} Changes
 * @property {string} [type] @property {string} [origin] @property {string} [rpId] @property {number} [flags]
 * @property {unknown} [crossOrigin] @property {string} [topOrigin] @property {string} [challenge] @property {number} [count]
 */

class Device {
  /** @param {'ES256' | 'EdDSA' | 'RS256' | 'P384'} [kind] */
  constructor(kind = 'ES256') {
    this.kind = kind;
    this.id = randomBytes(32);
    this.count = 0;
    const pair = kind === 'RS256' ? generateKeyPairSync('rsa', { modulusLength: 2048 })
      : kind === 'EdDSA' ? generateKeyPairSync('ed25519')
        : generateKeyPairSync('ec', { namedCurve: kind === 'P384' ? 'secp384r1' : 'prime256v1' });
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
    this.algorithm = { ES256: -7, EdDSA: -8, RS256: -257, P384: -7 }[kind];
  }

  /** @param {'webauthn.create' | 'webauthn.get'} type @param {string} challenge @param {Changes} changes */
  clientData(type, challenge, changes) {
    return Buffer.from(JSON.stringify({
      type: changes.type ?? type, challenge: changes.challenge ?? challenge, origin: changes.origin ?? ORIGIN,
      crossOrigin: 'crossOrigin' in changes ? changes.crossOrigin : false, ...(changes.topOrigin ? { topOrigin: changes.topOrigin } : {}),
    }));
  }

  /** @param {number} flags @param {Changes} changes */
  head(flags, changes) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(changes.count ?? this.count);
    return Buffer.concat([sha256(changes.rpId ?? HOST), Buffer.from([changes.flags ?? flags]), count]);
  }

  /** What js/Passkeys.js sends for a new passkey. @param {string} challenge @param {Changes} [changes] */
  register(challenge, changes = {}) {
    const { x = '', y = '', n = '' } = this.publicKey.export({ format: 'jwk' });
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.id.length);
    // The key as CBOR, near enough: the checks look for its numbers.
    const key = Buffer.concat([Buffer.from([0xa5]), ...[x, y, n].map((part) => Buffer.concat([Buffer.from([0x21, 0x58, 0x20]), Buffer.from(String(part), 'base64url')]))]);
    return {
      id: b64(this.id),
      clientDataJSON: b64(this.clientData('webauthn.create', challenge, changes)),
      authenticatorData: b64(Buffer.concat([this.head(0x45, changes), Buffer.alloc(16), length, this.id, key])),
      publicKey: b64(this.publicKey.export({ format: 'der', type: 'spki' })),
      algorithm: this.algorithm, discoverable: true,
    };
  }

  /** What it sends to sign in. @param {string} challenge @param {Changes} [changes] */
  answer(challenge, changes = {}) {
    if (this.count > 0) this.count += 1;
    const clientData = this.clientData('webauthn.get', challenge, changes);
    const data = this.head(0x05, changes);
    const signature = sign(this.kind === 'EdDSA' ? null : 'sha256', Buffer.concat([data, sha256(clientData)]), this.privateKey);
    return { id: b64(this.id), clientDataJSON: b64(clientData), authenticatorData: b64(data), signature: b64(signature) };
  }
}

// ---- A server, and a browser that keeps its cookie -----------------------------------------------------------------

/** @typedef {{ status: number, headers: import('node:http').IncomingHttpHeaders, body: string, json: () => any }} Reply */

/**
 * @param {import('node:test').TestContext} t
 * @param {{ environment?: string, access?: string, domain?: string }} [options]
 */
async function start(t, { environment = 'staging', access = 'web', domain = 'example.org' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cbvps-passkeys-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeRootFile(root, '/etc/cbvps/sites', 'alpha\n');
  mkdirSync(join(root, SPOOL), { recursive: true });
  writeStatus(root, 'cbvps', { snapshot: { NAME: 'cbvps', DOMAIN: domain, ENVIRONMENT: environment, ADMIN_ACCESS: access, BACKUPS: 1, WAITING: 0 } });
  writeStatus(root, 'alpha', {
    snapshot: { NAME: 'alpha', COMMIT: COMMITS[1], SUBJECT: 'Second', BRANCH: 'main', STATIC: '', WAITING: 1 },
    commits: COMMITS.map((hash, index) => [hash, '2026-12-19T09:00:00Z', `Commit ${index}`]),
  });
  const clock = { now: START };
  /** @type {string[]} */
  const log = [];
  /** The same files behind both services, as on the server. @param {boolean} web */
  const serve = async (web) => {
    const server = createAdmin({
      root, web, now: () => clock.now, log: (text) => log.push(text),
      run: async () => ({ ok: true, stdout: 'ActiveState=active\nSubState=running\n', error: '' }),
      health: async () => ({ ok: true, detail: '200' }),
    });
    const port = await listenOnPort(server, 0);
    t.after(() => new Promise((done) => server.close(() => done(undefined))));
    return port;
  };
  return { root, clock, log, web: await serve(true), ssh: await serve(false), store: passkeyStore(makePaths(root)) };
}

/**
 * @param {number} port @param {string} path
 * @param {{ method?: string, headers?: Record<string, string>, body?: string }} [options]
 * @returns {Promise<Reply>}
 */
function send(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method, headers: { Host: HOST, ...headers }, agent: false }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text, json: () => JSON.parse(text) }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

class Browser {
  /** @param {number} port */
  constructor(port) {
    this.port = port;
    this.cookie = '';
  }

  /** @param {string} path @param {Parameters<typeof send>[2]} [options] */
  async send(path, options = {}) {
    const reply = await send(this.port, path, { ...options, headers: { ...(this.cookie ? { Cookie: this.cookie } : {}), ...options.headers } });
    const set = reply.headers['set-cookie']?.[0];
    if (set) this.cookie = /Max-Age=0(;|$)/.test(set) ? '' : set.split(';')[0];
    return reply;
  }

  /** @param {string} path @param {object} [body] @param {Record<string, string>} [headers] */
  json(path, body = {}, headers = {}) {
    return this.send(path, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  }

  /** @param {string} path @param {Record<string, string>} [form] @param {Record<string, string>} [headers] */
  form(path, form = {}, headers = {}) {
    return this.send(path, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(form).toString() });
  }

  /** @param {Device} device @param {string} token @param {Changes} [changes] @param {object} [more] */
  async enroll(device, token, changes, more = {}) {
    const asked = await this.json('/enroll/challenge', { token });
    if (asked.status !== 200) return asked;
    return this.json('/enroll', { token, name: 'A device', ...device.register(asked.json().challenge, changes), ...more });
  }

  /** @param {Device} device @param {Changes} [changes] @param {'/sign-in' | '/check'} [path] */
  async prove(device, changes, path = '/sign-in') {
    const asked = await this.json(`${path}/challenge`);
    return this.json(path, device.answer(asked.json().challenge ?? '', changes));
  }
}

/** A server with one device enrolled and signed in. @param {import('node:test').TestContext} t @param {Parameters<typeof start>[1]} [options] */
async function startSignedIn(t, options) {
  const server = await start(t, options);
  const device = new Device();
  const browser = new Browser(server.web);
  const reply = await browser.enroll(device, await server.store.makeLink(server.clock.now));
  assert.equal(reply.status, 200, reply.body);
  return { ...server, device, browser };
}

/** @param {string} root */
const spool = (root) => readdirSync(join(root, SPOOL));

// ---- Nothing without a session -------------------------------------------------------------------------------------

test('without a session there is only the sign-in page, its script, the stylesheet and the icon', async (t) => {
  const { root, web, store } = await start(t);
  for (const path of ['/', '/project/alpha', '/project/nothing', '/project/cbvps', '/project/alpha/logs', '/project/alpha/confirm?action=deploy', '/devices', '/check', '/nothing']) {
    const reply = await send(web, path);
    assert.equal(reply.status, 303, path);
    assert.equal(reply.headers.location, `/sign-in?next=${encodeURIComponent(path)}`);
    assert.equal(reply.body, '');
  }
  for (const path of ['/sign-in', '/enroll', '/js/Passkeys.js', '/css/Admin.css', '/Favicon.svg']) {
    const reply = await send(web, path);
    assert.equal(reply.status, 200, path);
    assert.doesNotMatch(reply.body, /alpha|\/project\//, path);
    assert.equal(reply.headers['content-security-policy'], "default-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    assert.equal(reply.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(reply.headers['cache-control'], 'no-store');
  }
  for (const path of ['/project/alpha/action', '/devices/action', '/sign-out', '/check', '/check/challenge', '/nothing']) {
    const reply = await send(web, path, { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'action=deploy' });
    assert.equal(reply.status, 401, path);
  }
  for (const cookie of ['__Host-cbvps=', `__Host-cbvps=${b64(randomBytes(32))}`, `cbvps=${b64(randomBytes(32))}`, `x=1; __Host-cbvps=${'A'.repeat(43)}`]) {
    assert.equal((await send(web, '/', { headers: { Cookie: cookie } })).status, 303, cookie);
  }
  assert.deepEqual(spool(root), []);
  assert.deepEqual(await store.list(), []);
});

test('the pages with a script have it as a file, and nothing inline', async (t) => {
  const { web } = await start(t);
  for (const path of ['/sign-in', '/enroll']) {
    const { body } = await send(web, path);
    assert.deepEqual(body.match(/<script[^>]*>[^<]*/g), ['<script src="/js/Passkeys.js" defer>'], path);
    assert.doesNotMatch(body, /<style|<[^>]*\s(style|on[a-z]+)=/i);
  }
});

test('the Host must be admin.<DOMAIN> exactly, and ADMIN_ACCESS=ssh or no domain turns everything off', async (t) => {
  const { web } = await start(t);
  for (const host of ['example.org', 'alpha.example.org', 'localhost', `127.0.0.1:${web}`, `${HOST}.evil.example`, `${HOST}:444`, 'ADMIN.example.org']) {
    const reply = await send(web, '/sign-in', { headers: { Host: host } });
    assert.equal(reply.status, 403, host);
    assert.doesNotMatch(reply.body, /example\.org/);
  }
  for (const options of [{ access: 'ssh' }, { domain: '' }, { domain: 'not a domain' }]) {
    const off = await start(t, options);
    assert.equal((await send(off.web, '/sign-in')).status, 403, JSON.stringify(options));
    assert.equal((await send(off.ssh, '/', { headers: { Host: 'localhost' } })).status, 200, 'SSH still works');
  }
});

test('a POST with a missing or foreign Origin is refused, signed in or not', async (t) => {
  const { root, browser, device, web } = await startSignedIn(t);
  for (const origin of ['', 'null', 'https://alpha.example.org', 'https://example.org', `http://${HOST}`, `${ORIGIN}:443`, `${ORIGIN}/`, 'https://evil.example']) {
    const headers = /** @type {Record<string, string>} */ (origin ? { Origin: origin } : {});
    const options = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: 'action=deploy' };
    assert.equal((await browser.send('/project/alpha/action', options)).status, 403, `action, Origin: ${origin}`);
    assert.equal((await browser.send('/sign-out', options)).status, 403, `sign-out, Origin: ${origin}`);
    const stranger = new Browser(web);
    const { challenge } = (await stranger.json('/sign-in/challenge')).json();
    const signIn = await stranger.send('/sign-in', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(device.answer(challenge)) });
    assert.equal(signIn.status, 403, `sign-in, Origin: ${origin}`);
    assert.equal(stranger.cookie, '');
  }
  assert.deepEqual(spool(root), []);
  assert.equal((await browser.send('/')).status, 200, 'still signed in');
});

// ---- Adding a device -----------------------------------------------------------------------------------------------

test('a link adds one device, signs it in, and is used up', async (t) => {
  const { root, clock, log, store, web } = await start(t);
  const token = await store.makeLink(clock.now);
  const links = readdirSync(join(root, ACCESS, 'links'));
  assert.deepEqual(links, [`${sha256(token).toString('hex')}.json`], 'only its hash is on the disk');
  assert.ok(!readFileSync(join(root, ACCESS, 'links', links[0]), 'utf8').includes(token));

  const browser = new Browser(web);
  const asked = (await browser.json('/enroll/challenge', { token })).json();
  assert.equal(asked.rp.id, HOST);
  assert.deepEqual(asked.algorithms, [-7, -8, -257]);
  const device = new Device();
  const reply = await browser.json('/enroll', { token, name: '  My\nlaptop <b> ', ...device.register(asked.challenge) });
  assert.equal(reply.status, 200, reply.body);
  const cookie = reply.headers['set-cookie']?.[0] ?? '';
  assert.match(cookie, /^__Host-cbvps=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=604800$/);
  assert.equal((await browser.send('/')).status, 200);
  assert.match((await browser.send('/devices')).body, /My laptop &lt;b&gt;/);

  const [passkey] = await store.list();
  assert.equal(passkey.name, 'My laptop <b>');
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(root, ACCESS, 'passkeys', `${passkey.handle}.json`)).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, ACCESS, 'passkeys')).mode & 0o777, 0o700);
  }

  // Used once.
  const again = await new Browser(web).enroll(new Device(), token);
  assert.equal(again.status, 403);
  assert.match(again.json().error, /has been used/);
  // Even when its challenge was asked for before it was used.
  const other = await store.makeLink(clock.now);
  const early = (await new Browser(web).json('/enroll/challenge', { token: other })).json().challenge;
  assert.equal((await new Browser(web).enroll(new Device(), other)).status, 200);
  assert.equal((await new Browser(web).json('/enroll', { token: other, ...new Device().register(early) })).status, 403);
  assert.equal((await store.list()).length, 2);
  for (const secret of [token, other, browser.cookie.split('=')[1], asked.challenge]) assert.ok(!log.join('\n').includes(secret), 'nothing secret is logged');
});

test('removing a device, or signing everyone out, ends a link made before', async (t) => {
  const { clock, store, web } = await start(t);
  await new Browser(web).enroll(new Device(), await store.makeLink(clock.now));
  await new Browser(web).enroll(new Device(), await store.makeLink(clock.now));
  const [stolen] = await store.list();
  let token = await store.makeLink(clock.now);
  assert.equal(await store.remove(stolen.handle, { keepLast: true }), 'removed');
  assert.equal(await store.linkWorks(token, clock.now), false);
  token = await store.makeLink(clock.now);
  await store.signOutAll();
  assert.equal((await new Browser(web).enroll(new Device(), token)).status, 403);
});

test('a link runs out after 15 minutes, a newer one replaces it, and one used twice at once adds one device', async (t) => {
  const { clock, store, web } = await start(t);
  const token = await store.makeLink(clock.now);
  const { challenge } = (await new Browser(web).json('/enroll/challenge', { token })).json();
  clock.now += 15 * MINUTE;
  assert.equal((await new Browser(web).json('/enroll/challenge', { token })).status, 403);
  assert.equal((await new Browser(web).json('/enroll', { token, ...new Device().register(challenge) })).status, 403);

  const old = await store.makeLink(clock.now);
  const current = await store.makeLink(clock.now);
  assert.equal((await new Browser(web).enroll(new Device(), old)).status, 403);
  const both = await Promise.all([new Browser(web).enroll(new Device(), current), new Browser(web).enroll(new Device(), current)]);
  assert.deepEqual(both.map((reply) => reply.status).sort(), [200, 403]);
  assert.equal((await store.list()).length, 1);
  for (const bad of ['', 'x', '../../etc/passwd', 'A'.repeat(43), null, 5, ['a'], undefined]) {
    assert.equal((await new Browser(web).json('/enroll/challenge', { token: bad })).status, 403, String(bad));
  }
});

test('every way a new passkey can be wrong is refused, and leaves the link usable', async (t) => {
  const { clock, store, web } = await start(t);
  const token = await store.makeLink(clock.now);
  const browser = new Browser(web);
  const wrongLink = async () => (await browser.json('/sign-in/challenge')).json().challenge;
  /** @type {Array<[string, Changes, object?]>} */
  const cases = [
    ['a challenge of its own', { challenge: b64(randomBytes(56)) }],
    ['a challenge for signing in', { challenge: await wrongLink() }],
    ['an answer to a sign-in', { type: 'webauthn.get' }],
    ['another origin', { origin: 'https://alpha.example.org' }],
    ['http', { origin: `http://${HOST}` }],
    ['inside another site', { crossOrigin: true }],
    ['inside another site, by name', { topOrigin: 'https://evil.example' }],
    ['another site\'s passkey', { rpId: 'example.org' }],
    ['nobody there', { flags: 0x44 }],
    ['nobody verified', { flags: 0x41 }],
    ['no passkey in it', { flags: 0x05 }],
    ['another id', {}, { id: b64(randomBytes(32)) }],
    ['another key', {}, { publicKey: new Device().register('x').publicKey }],
    ['a key that isn\'t the algorithm\'s', {}, { algorithm: -257 }],
    ['an algorithm nobody asked for', {}, { algorithm: -65535 }],
    ['no key', {}, { publicKey: 'AAAA' }],
    ['half the data', {}, { authenticatorData: b64(randomBytes(20)) }],
    ['not base64url', {}, { clientDataJSON: 'a+b=' }],
    ['not JSON inside', {}, { clientDataJSON: b64('{') }],
    ['null inside', {}, { clientDataJSON: b64('null') }],
    ['numbers for text', {}, { id: 5, authenticatorData: {} }],
  ];
  for (const [what, changes, more] of cases) {
    const reply = await browser.enroll(new Device(), token, changes, more);
    assert.equal(reply.status, 403, `${what}: ${reply.body}`);
    assert.equal(browser.cookie, '');
  }
  assert.equal((await browser.enroll(new Device('P384'), token)).status, 403, 'a curve that isn\'t P-256');
  assert.deepEqual(await store.list(), []);
  assert.equal((await browser.enroll(new Device(), token)).status, 200, 'the link still works');
});

// ---- Signing in ----------------------------------------------------------------------------------------------------

test('each kind of passkey can be added and can sign in, whether or not the device keeps it', async (t) => {
  const { clock, store, web } = await start(t);
  for (const kind of /** @type {const} */ (['ES256', 'EdDSA', 'RS256'])) {
    const device = new Device(kind);
    assert.equal((await new Browser(web).enroll(device, await store.makeLink(clock.now))).status, 200, kind);
    const browser = new Browser(web);
    const reply = await browser.prove(device);
    assert.equal(reply.status, 200, `${kind}: ${reply.body}`);
    assert.equal((await browser.send('/')).status, 200);
  }
  assert.deepEqual((await new Browser(web).json('/sign-in/challenge')).json().allow, [], 'no ids are given out while every device keeps its own');
  const key = new Device();
  await new Browser(web).enroll(key, await store.makeLink(clock.now), {}, { discoverable: false });
  assert.ok((await new Browser(web).json('/sign-in/challenge')).json().allow.includes(b64(key.id)));
});

test('every way a signature can be wrong is refused', async (t) => {
  const { clock, web, device, log } = await startSignedIn(t);
  const browser = new Browser(web);
  /** @param {string} what @param {Reply} reply */
  const refused = (what, reply) => {
    assert.equal(reply.status, 403, `${what}: ${reply.body}`);
    assert.equal(reply.headers['set-cookie'], undefined, what);
    assert.equal(browser.cookie, '');
  };
  /** @type {Array<[string, Changes]>} */
  const cases = [
    ['a challenge of its own', { challenge: b64(randomBytes(56)) }],
    ['no challenge', { challenge: '' }],
    ['an answer to a registration', { type: 'webauthn.create' }],
    ['another origin', { origin: 'https://alpha.example.org' }],
    ['inside another site', { crossOrigin: true }],
    ['another rpId', { rpId: 'example.org' }],
    ['nobody there', { flags: 0x04 }],
    ['nobody verified', { flags: 0x01 }],
  ];
  for (const [what, changes] of cases) refused(what, await browser.prove(device, changes));

  const challenge = async () => (await browser.json('/sign-in/challenge')).json().challenge;
  const good = device.answer(await challenge());
  const signature = Buffer.from(good.signature, 'base64url');
  signature[signature.length - 1] ^= 1;
  refused('a changed signature', await browser.json('/sign-in', { ...good, signature: b64(signature) }));
  refused('garbage for a signature', await browser.json('/sign-in', { ...good, signature: 'AAAA' }));
  const other = new Device();
  refused('another key', await browser.json('/sign-in', { ...other.answer(await challenge()), id: b64(device.id) }));
  refused('an unknown passkey', await browser.prove(other));
  assert.match((await browser.prove(other)).json().error, /isn't one of this server's/);
  const swapped = device.answer(await challenge());
  refused('data that wasn\'t signed', await browser.json('/sign-in', { ...swapped, authenticatorData: device.answer('x', { count: 9 }).authenticatorData }));

  // Two minutes, then it is too late.
  const late = device.answer(await challenge());
  clock.now += 2 * MINUTE;
  refused('a late answer', await browser.json('/sign-in', late));

  // Once: the same answer again is refused, together or later.
  const once = device.answer(await challenge());
  const both = await Promise.all([new Browser(web).json('/sign-in', once), new Browser(web).json('/sign-in', once)]);
  assert.deepEqual(both.map((reply) => reply.status).sort(), [200, 403]);
  refused('a used answer', await browser.json('/sign-in', once));

  assert.ok(log.filter((line) => line.startsWith('Refused')).length <= 2, 'refusals can\'t fill the log');
  assert.ok(!log.join('\n').includes(good.signature));
});

test('a passkey that counts must count up', async (t) => {
  assert.deepEqual([[0, 0], [0, 1], [5, 6], [5, 5], [5, 4], [5, 0]].map(([last, count]) => countIsPlausible(last, count)), [true, true, true, false, false, false]);
  const { web, device } = await startSignedIn(t);
  const browser = new Browser(web);
  assert.equal((await browser.prove(device, { count: 7 })).status, 200);
  const copy = new Browser(web);
  const reply = await copy.prove(device, { count: 7 });
  assert.equal(reply.status, 403);
  assert.match(reply.json().error, /copied/);
  assert.equal((await copy.prove(device, { count: 8 })).status, 200);
});

test('challenges: nothing is kept for one that is only asked for, and each is for one purpose', () => {
  let time = START;
  const asked = challenges(() => time);
  const first = asked.make('sign-in');
  for (let index = 0; index < 5000; index += 1) asked.make('sign-in');
  assert.ok(asked.works(first, 'sign-in'), 'a flood pushes nothing out');
  assert.ok(!asked.works(first, 'check abc'));
  assert.ok(!asked.works(`${first.slice(0, -1)}${first.endsWith('A') ? 'E' : 'A'}`, 'sign-in'));
  assert.ok(!challenges(() => time).works(first, 'sign-in'), 'another process\'s');
  assert.ok(asked.use(first));
  assert.ok(!asked.use(first));
  assert.ok(!asked.works(first, 'sign-in'));
  // The memory of used ones is bounded too, and refuses when it is full.
  for (let index = 0; index < 999; index += 1) assert.ok(asked.use(asked.make('x')));
  assert.ok(!asked.use(asked.make('x')));
  time += 2 * MINUTE;
  assert.ok(asked.use(asked.make('x')), 'and forgets them once they would have run out');
});

test('requests to sign in are bounded, and only JSON', async (t) => {
  const { web } = await start(t);
  const headers = { Origin: ORIGIN, 'Content-Type': 'application/json' };
  /** @param {string} body @param {Record<string, string>} [more] */
  const post = (body, more) => send(web, '/sign-in', { method: 'POST', headers: { ...headers, ...more }, body });
  assert.equal((await post(JSON.stringify({ id: 'x'.repeat(20000) }))).status, 413);
  for (const body of ['', '{', '[]', 'null', '"x"']) assert.equal((await post(body)).status, 400, body);
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', '']) assert.equal((await post('{}', { 'Content-Type': type })).status, 415, type);
  for (const path of ['//[', '/%zz', '/project/%zz']) assert.ok((await send(web, path)).status < 500, path);
});

// ---- Sessions ------------------------------------------------------------------------------------------------------

test('a session ends after 12 hours idle, after 7 days whatever happens, and on signing out', async (t) => {
  const { clock, browser, device, web } = await startSignedIn(t);
  clock.now += 11 * HOUR;
  assert.equal((await browser.send('/')).status, 200);
  clock.now += 11 * HOUR;
  assert.equal((await browser.send('/')).status, 200, 'used in between');
  clock.now += 12 * HOUR;
  assert.equal((await browser.send('/')).status, 303);

  await browser.prove(device);
  for (let hours = 0; hours < 7 * 24 - 10; hours += 10) {
    clock.now += 10 * HOUR;
    if (hours + 10 < 7 * 24) assert.equal((await browser.send('/')).status, 200, `${hours} hours`);
  }
  clock.now += 10 * HOUR;
  assert.equal((await browser.send('/')).status, 303, 'seven days');

  await browser.prove(device);
  const kept = browser.cookie;
  const out = await browser.form('/sign-out');
  assert.equal(out.headers.location, '/sign-in');
  assert.equal(browser.cookie, '');
  assert.equal((await send(web, '/', { headers: { Cookie: kept } })).status, 303, 'the cookie is no good any more');
});

test('removing a device over SSH ends its web sessions at once, and signing out everywhere ends them all', async (t) => {
  const { clock, browser, store, web, ssh, device } = await startSignedIn(t);
  const other = new Device();
  const second = new Browser(web);
  await second.enroll(other, await store.makeLink(clock.now), {}, { name: 'Second' });
  /** @param {Record<string, string>} form */
  const overSsh = (form) => send(ssh, '/devices/action', {
    method: 'POST', headers: { Host: 'localhost:8081', Origin: 'http://localhost:8081' }, body: new URLSearchParams(form).toString(),
  });
  const handle = sha256(other.id).toString('hex');
  assert.equal((await overSsh({ action: 'remove', device: handle })).status, 303);
  assert.equal((await second.send('/')).status, 303);
  assert.equal((await second.prove(other)).status, 403);
  assert.equal((await browser.send('/')).status, 200, 'the other device isn\'t affected');

  assert.equal((await overSsh({ action: 'sign-out' })).status, 303);
  assert.equal((await browser.send('/')).status, 303);
  assert.equal((await browser.prove(device)).status, 200, 'its passkey still works');
  assert.equal((await browser.send('/')).status, 200);

  // Over SSH even the last may go.
  assert.equal((await overSsh({ action: 'remove', device: sha256(device.id).toString('hex') })).status, 303);
  assert.deepEqual(await store.list(), []);
  assert.equal((await overSsh({ action: 'remove', device: handle })).status, 400, 'already gone');
});

test('the devices page, over the web and over SSH', async (t) => {
  const { clock, root, browser, store, web, ssh, device } = await startSignedIn(t);
  const own = sha256(device.id).toString('hex');
  const page = (await browser.send('/devices')).body;
  assert.match(page, /This session/);
  assert.doesNotMatch(page, /action=remove/, 'the last one has no Remove over the web');
  const last = await browser.form('/devices/action', { action: 'remove', device: own });
  assert.equal(last.status, 409);
  assert.equal((await store.list()).length, 1);
  assert.match((await send(ssh, '/devices', { headers: { Host: 'localhost' } })).body, /action=remove/, 'over SSH it has');

  // A link made here works on another device.
  const made = await browser.form('/devices/action', { action: 'link' });
  const token = /https:\/\/admin\.example\.org\/enroll#([A-Za-z0-9_-]{43})</.exec(made.body)?.[1] ?? '';
  const second = new Browser(web);
  assert.equal((await second.enroll(new Device(), token)).status, 200);
  assert.match((await browser.send('/devices')).body, new RegExp(`action=remove&amp;device=${own}`));

  // Removing the one in use signs it out.
  assert.match((await browser.send(`/devices/confirm?action=remove&device=${own}`)).body, /It is the one you are using/);
  assert.equal((await browser.form('/devices/action', { action: 'remove', device: own })).status, 303);
  assert.equal((await browser.send('/')).status, 303);
  assert.equal((await second.send('/')).status, 200);

  for (const form of /** @type {Array<Record<string, string>>} */ ([{}, { action: 'x' }, { action: 'remove' }, { action: 'remove', device: '../links' }, { action: 'remove', device: 'a'.repeat(64) }])) {
    assert.equal((await second.form('/devices/action', form)).status, 400, JSON.stringify(form));
  }
  assert.ok(clock && existsSync(join(root, ACCESS)));

  const off = await start(t, { access: 'ssh' });
  const noLink = await send(off.ssh, '/devices/action', { method: 'POST', headers: { Host: 'localhost', Origin: 'http://localhost' }, body: 'action=link' });
  assert.equal(noLink.status, 409, 'no link while the web page is off');
});

// ---- The check before a risky action (A25) -------------------------------------------------------------------------

test('on staging, rolling back, parking and the devices need a passkey check within 5 minutes; the rest don\'t', async (t) => {
  const { root, clock, browser, device } = await startSignedIn(t);
  const own = sha256(device.id).toString('hex');
  const risky = ['/project/alpha/confirm?action=park', `/project/alpha/confirm?action=rollback&value=${COMMITS[2]}`, '/devices/confirm?action=link', '/devices/confirm?action=sign-out', `/devices/confirm?action=remove&device=${own}`];
  for (const path of risky) assert.equal((await browser.send(path)).status, 200, `${path}: just signed in`);
  clock.now += 5 * MINUTE;
  for (const path of risky) {
    const reply = await browser.send(path);
    assert.equal(reply.status, 303, path);
    assert.equal(reply.headers.location, `/check?next=${encodeURIComponent(path)}`);
    assert.ok((await browser.send(String(reply.headers.location))).body.includes(`data-next="${path.replaceAll('&', '&amp;')}"`), 'and back to where it was');
  }
  // The confirm page isn't what guards it: posting straight away is sent there too, and does nothing.
  const posted = await browser.form('/project/alpha/action', { action: 'park' });
  assert.equal(posted.headers.location, `/check?next=${encodeURIComponent('/project/alpha/confirm?action=park')}`);
  const link = await browser.form('/devices/action', { action: 'link' });
  assert.equal(link.headers.location, `/check?next=${encodeURIComponent('/devices/confirm?action=link')}`);
  assert.deepEqual(spool(root), []);
  assert.deepEqual(readdirSync(join(root, ACCESS, 'links')), []);

  for (const action of ['deploy', 'redeploy', 'restart', 'auto-update&value=off']) assert.equal((await browser.send(`/project/alpha/confirm?action=${action}`)).status, 200, action);

  assert.equal((await browser.prove(device, { flags: 0x01 }, '/check')).status, 403, 'without a PIN or a finger it is no check');
  assert.equal((await browser.form('/project/alpha/action', { action: 'park' })).headers.location?.startsWith('/check'), true);
  assert.equal((await browser.prove(device, {}, '/check')).status, 200);
  assert.equal((await browser.form('/project/alpha/action', { action: 'park' })).headers.location, '/project/alpha');
  assert.equal(readFileSync(join(root, SPOOL, 'alpha'), 'utf8'), 'park\n');
});

test('the check takes the session\'s own passkey, answering its own challenge', async (t) => {
  const { clock, store, web, browser, device } = await startSignedIn(t);
  const other = new Device();
  const second = new Browser(web);
  await second.enroll(other, await store.makeLink(clock.now));
  clock.now += 5 * MINUTE;
  assert.equal((await browser.prove(other, {}, '/check')).status, 403, 'another device\'s passkey');
  const signIn = (await new Browser(web).json('/sign-in/challenge')).json().challenge;
  assert.equal((await browser.json('/check', device.answer(signIn))).status, 403, 'a sign-in\'s challenge');
  const theirs = (await second.json('/check/challenge')).json().challenge;
  assert.equal((await browser.json('/check', device.answer(theirs))).status, 403, 'another session\'s challenge');
  const mine = (await browser.json('/check/challenge')).json();
  assert.deepEqual(mine.allow, [b64(device.id)]);
  assert.equal((await new Browser(web).json('/sign-in', device.answer(mine.challenge))).status, 403, 'nor does it sign anyone in');
});

test('on a production server, or one whose environment isn\'t known, every action needs the check', async (t) => {
  for (const environment of ['production', '']) {
    const { root, clock, browser, device } = await startSignedIn(t, { environment });
    clock.now += 5 * MINUTE;
    for (const action of ['deploy', 'redeploy', 'restart', 'park', 'auto-update&value=on']) {
      assert.match((await browser.send(`/project/alpha/confirm?action=${action}`)).headers.location ?? '', /^\/check\?next=/, `${environment} ${action}`);
    }
    assert.match((await browser.form('/project/cbvps/action', { action: 'backup' })).headers.location ?? '', /^\/check\?next=/);
    assert.deepEqual(spool(root), []);
    assert.equal((await browser.send('/project/alpha')).status, 200, 'looking needs none');
    await browser.prove(device, {}, '/check');
    assert.equal((await browser.form('/project/alpha/action', { action: 'deploy' })).headers.location, '/project/alpha');
  }
});

// ---- Where it goes next --------------------------------------------------------------------------------------------

test('`next` only ever leads to this site', async (t) => {
  for (const path of ['/', '/project/alpha', '/project/alpha/confirm?action=rollback&value=abc', '/devices']) assert.equal(localPath(path), path);
  for (const path of [
    null, '', 'https://evil.example/', '//evil.example', '/\\evil.example', '/.//evil.example', '/x/..//evil.example', '/%2e//evil.example', '\\\\evil.example',
    'javascript:alert(1)', '/a b', '/\t/evil.example', ' /', '/é', `/${'a'.repeat(600)}`, '/sign-in', '/sign-in?next=/', '/check?next=/x', '/sign-out', '/enroll',
  ]) assert.equal(localPath(path), '/', String(path));

  const { browser, web } = await startSignedIn(t);
  assert.match((await send(web, '/sign-in?next=//evil.example')).body, /data-next="\/"/);
  assert.equal((await browser.send('/sign-in?next=https://evil.example')).headers.location, '/');
  assert.equal((await browser.send('/sign-in?next=/devices')).headers.location, '/devices', 'signed in already');
  assert.equal((await browser.json('/sign-in/challenge')).json().signedIn, true, 'which the script can ask, for a link from another site');
});

// ---- The link from the server --------------------------------------------------------------------------------------

/** @param {string} root */
const enrollLink = (root) => spawnSync(process.execPath, [join(REPO, 'admin', 'EnrollLink.js')], { encoding: 'utf8', env: { ...process.env, CBVPS_ROOT: root } });

test('`cbvps admin-link` prints a link that works, and says why when it can\'t', async (t) => {
  const { root, clock, store, web } = await start(t);
  const run = enrollLink(root);
  assert.equal(run.status, 0, run.stderr);
  const token = /^https:\/\/admin\.example\.org\/enroll#([A-Za-z0-9_-]{43})\n$/.exec(run.stdout)?.[1] ?? '';
  assert.ok(token, run.stdout);
  clock.now = Date.now();
  assert.equal((await new Browser(web).enroll(new Device(), token)).status, 200);
  assert.equal((await store.list()).length, 1);

  const off = enrollLink((await start(t, { access: 'ssh' })).root);
  assert.equal(off.status, 1);
  assert.match(off.stderr, /ADMIN_ACCESS=ssh/);
  assert.match(enrollLink((await start(t, { domain: '' })).root).stderr, /domain isn't known yet/);
});

test('damaged files in the folder are no passkey and no link', async (t) => {
  const { root, clock, store, web, browser, device } = await startSignedIn(t);
  const file = join(root, ACCESS, 'passkeys', `${sha256(device.id).toString('hex')}.json`);
  const good = readFileSync(file, 'utf8');
  for (const bad of ['', '{', '[]', 'null', JSON.stringify({ ...JSON.parse(good), id: b64(randomBytes(32)) }), JSON.stringify({ ...JSON.parse(good), algorithm: 0 })]) {
    writeFileSync(file, bad);
    assert.deepEqual(await store.list(), [], bad);
    assert.equal((await new Browser(web).prove(device)).status, 403);
  }
  assert.equal((await browser.send('/')).status, 303, 'its session is over too');
  writeRootFile(root, `${ACCESS}/links/${sha256('A'.repeat(43)).toString('hex')}.json`, '{"expires":"9"}');
  assert.equal(await store.linkWorks('A'.repeat(43), clock.now), false);
  assert.equal(cleanName('\u202ea\u0000b\n'), 'a b');
  assert.equal(cleanName(''), 'Unnamed device');
  assert.equal([...cleanName('😀'.repeat(100))].length, 60);
});
