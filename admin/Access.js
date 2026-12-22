// @ts-check
// Who may use the page when it is on the web (admin.md §3): signing in with a passkey, adding a device with a
// one-time link, confirming with a passkey before a risky action, and the list of devices, which the page over SSH
// has too. What is checked is in WebAuthn.js, what is kept in Passkeys.js, who is signed in in Sessions.js.
import { challenges, CHALLENGE_MS, NO_COOKIE, sessions } from './Sessions.js';
import { cleanName, handleOf, LINK_MS } from './Passkeys.js';
import { ALGORITHMS, checkAssertion, checkRegistration, countIsPlausible, fromBase64url, Refused } from './WebAuthn.js';
import { localPath, readBody, redirect, send, sendJson } from './Http.js';
import { checkPage, deviceConfirmPage, devicesPage, enrollPage, linkPage, signInPage } from './AccessPages.js';
import { messagePage } from './Layout.js';

/**
 * @typedef {import('./Http.js').Request} Request
 * @typedef {import('./Http.js').Response} Response
 * @typedef {import('./Layout.js').Frame} Frame
 * @typedef {import('./Sessions.js').Session} Session
 *
 * One request, with what has been found out about it.
 * @typedef {object} Context
 * @property {Request} request
 * @property {Response} response
 * @property {URL} url
 * @property {Frame} frame
 * @property {Session | null} session null over SSH
 * @property {string | null} origin https://admin.<DOMAIN>, or null when the domain isn't known
 * @property {boolean} webOn ADMIN_ACCESS
 */

const MAX_JSON = 16 * 1024;
const MAX_FORM = 4096;
/** Refused passkeys are logged at most this often, so nobody can fill the log with them. */
const LOG_MS = 60 * 1000;
/** One person's page: the same account on every device, so a new passkey takes the place of a stale one there. */
const USER_ID = Buffer.from('cbvps-admin').toString('base64url');

/** A name for the device asking, to start from. @param {string} agent */
function guessName(agent) {
  /** @type {Array<[RegExp, string]>} */
  const known = [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android phone'], [/Windows/, 'Windows PC'], [/Macintosh/, 'Mac'], [/CrOS/, 'Chromebook'], [/Linux/, 'Linux PC']];
  return known.find(([pattern]) => pattern.test(agent))?.[1] ?? 'My device';
}

/**
 * @param {object} options
 * @param {import('./Passkeys.js').PasskeyStore} options.store
 * @param {() => number} options.now
 * @param {(text: string) => void} options.log
 */
export function createAccess({ store, now, log }) {
  const signedIn = sessions(now, store);
  const asked = challenges(now);
  let refusalLogged = 0;

  /** @param {string} origin */
  const rpIdOf = (origin) => new URL(origin).hostname;

  /**
   * The body as an object, or null once an answer has been sent.
   * @param {Context} context
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async function readJson({ request, response }) {
    // Not a type a form can send, so a page elsewhere would have to ask first, and nothing here says yes.
    if (!/^application\/json(;|$)/.test(request.headers['content-type'] ?? '')) {
      request.resume();
      sendJson(response, 415, { error: 'Send JSON.' });
      return null;
    }
    const body = await readBody(request, MAX_JSON);
    if (body === null) {
      sendJson(response, 413, { error: 'That request is too big.' });
      return null;
    }
    try {
      const value = JSON.parse(body);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      // Its message quotes the body, so it isn't logged.
    }
    sendJson(response, 400, { error: 'The answer isn\'t complete.' });
    return null;
  }

  /**
   * Checks an answer from a registered passkey, records the use, and uses the challenge up.
   * @param {Record<string, unknown>} answer
   * @param {string} purpose @param {string} origin
   * @param {string} [only] the one passkey it may be
   * @returns {Promise<import('./Passkeys.js').Passkey>}
   */
  async function prove(answer, purpose, origin, only) {
    const handle = handleOf(fromBase64url(answer.id, 1023));
    const passkey = await store.get(handle);
    if (!passkey || (only && handle !== only)) {
      throw new Refused('That passkey isn\'t one of this server\'s. It may have been removed.');
    }
    try {
      const { challenge, count } = checkAssertion(answer, passkey, {
        rpId: rpIdOf(origin), origin, isChallenge: (one) => asked.works(one, purpose),
      });
      // Before anything else can happen in between: the same answer twice is refused the second time.
      if (!asked.use(challenge)) throw new Refused('That took too long, or was already used. Try again.');
      if (!(await store.use(handle, count, now(), countIsPlausible))) {
        throw new Refused('That passkey may have been copied: it has counted fewer uses than this server has seen. Remove it over SSH.');
      }
    } catch (error) {
      if (error instanceof Refused && now() - refusalLogged >= LOG_MS) {
        refusalLogged = now();
        log(`Refused the passkey "${passkey.name}": ${error.message}`);
      }
      throw error;
    }
    return passkey;
  }

  /**
   * Runs a step whose answer is JSON, giving a refusal in its own words.
   * @param {Response} response @param {() => Promise<void>} step
   */
  async function answering(response, step) {
    try {
      await step();
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      sendJson(response, 403, { error: error.message });
    }
  }

  /** @param {Context} context @param {string} origin */
  async function signInChallenge({ request, response }, origin) {
    request.resume();
    if (await signedIn.find(request.headers.cookie)) return sendJson(response, 200, { signedIn: true });
    const devices = await store.list();
    sendJson(response, 200, {
      challenge: asked.make('sign-in'), rpId: rpIdOf(origin), timeout: CHALLENGE_MS,
      // A passkey the device keeps is found by the site's name. Only when one may not be are the ids given out.
      allow: devices.every((device) => device.discoverable) ? [] : devices.map((device) => device.id),
    });
  }

  /** @param {Context} context @param {string} origin */
  async function signIn(context, origin) {
    const { request, response } = context;
    const answer = await readJson(context);
    if (!answer) return;
    await answering(response, async () => {
      const generation = await store.generation();
      const passkey = await prove(answer, 'sign-in', origin);
      const old = await signedIn.find(request.headers.cookie);
      if (old) signedIn.end(old);
      log(`Signed in with the passkey "${passkey.name}".`);
      sendJson(response, 200, { ok: true }, { 'Set-Cookie': signedIn.start(passkey.handle, generation) });
    });
  }

  /** @param {Context} context @param {string} origin */
  async function enrollChallenge(context, origin) {
    const { response, frame } = context;
    const body = await readJson(context);
    if (!body) return;
    if (!(await store.linkWorks(body.token, now()))) {
      return sendJson(response, 403, { error: 'This link has been used, or is more than 15 minutes old. Make a new one.' });
    }
    sendJson(response, 200, {
      challenge: asked.make(`enroll ${handleOf(String(body.token))}`), timeout: CHALLENGE_MS, algorithms: ALGORITHMS,
      rp: { id: rpIdOf(origin), name: `cbvps ${frame.domain ?? ''}`.trim() },
      user: { id: USER_ID, name: `admin@${frame.domain ?? 'cbvps'}`, displayName: `cbvps admin${frame.domain ? `, ${frame.domain}` : ''}` },
      exclude: (await store.list()).map((device) => device.id),
    });
  }

  /** @param {Context} context @param {string} origin */
  async function enroll(context, origin) {
    const { response } = context;
    const answer = await readJson(context);
    if (!answer) return;
    await answering(response, async () => {
      const { token } = answer;
      const generation = await store.generation();
      const gone = 'This link has been used, or is more than 15 minutes old. Make a new one.';
      if (typeof token !== 'string' || !(await store.linkWorks(token, now()))) throw new Refused(gone);
      const made = checkRegistration(answer, {
        rpId: rpIdOf(origin), origin, isChallenge: (one) => asked.works(one, `enroll ${handleOf(token)}`),
      });
      if (!asked.use(made.challenge)) throw new Refused('That took too long, or was already used. Try again.');
      if (await store.get(handleOf(Buffer.from(made.id, 'base64url')))) throw new Refused('This passkey is here already. Sign in with it.');
      const name = cleanName(answer.name);
      const handle = await store.add(token, {
        id: made.id, key: made.key, algorithm: made.algorithm, name, added: now(), discoverable: answer.discoverable === true,
      }, made.count, now());
      if (!handle) throw new Refused(gone);
      log(`Added the passkey "${name}".`);
      sendJson(response, 200, { ok: true }, { 'Set-Cookie': signedIn.start(handle, generation) });
    });
  }

  /** @param {Context} context @param {string} origin @param {Session} session */
  async function checkChallenge({ request, response }, origin, session) {
    request.resume();
    const passkey = await store.get(session.handle);
    sendJson(response, 200, {
      challenge: asked.make(`check ${session.hash}`), rpId: rpIdOf(origin), timeout: CHALLENGE_MS, allow: passkey ? [passkey.id] : [],
    });
  }

  /** @param {Context} context @param {string} origin @param {Session} session */
  async function check(context, origin, session) {
    const answer = await readJson(context);
    if (!answer) return;
    await answering(context.response, async () => {
      await prove(answer, `check ${session.hash}`, origin, session.handle);
      session.checked = now();
      sendJson(context.response, 200, { ok: true });
    });
  }

  /**
   * The device action asked for, or null.
   * @param {string | null} action @param {string | null} handle
   * @returns {Promise<{ action: import('./AccessPages.js').DeviceAction, device: import('./AccessPages.js').Device | null } | null>}
   */
  async function deviceAction(action, handle) {
    if (action === 'link' || action === 'sign-out') return { action, device: null };
    if (action !== 'remove') return null;
    const device = (await store.list()).find((one) => one.handle === handle);
    return device ? { action, device } : null;
  }

  /** Every one of them is risky (A25). @param {Context} context @param {string} next */
  function mustCheck({ frame, session, response }, next) {
    if (!frame.web || (session && signedIn.isFresh(session))) return false;
    redirect(response, `/check?next=${encodeURIComponent(next)}`);
    return true;
  }

  /** @param {Context} context */
  const noDevice = ({ response, frame }) =>
    send(response, 400, messagePage(frame, 'Nothing to do', 'That isn\'t one of the devices. It may have been removed already.', '/devices'));
  /** @param {Context} context */
  const webIsOff = ({ response, frame }) =>
    send(response, 409, messagePage(frame, 'The web page is off', 'A link needs the web page: set ADMIN_ACCESS=web and DOMAIN in /etc/cbvps/host.conf and run sudo cbvps-setup.', '/devices'));

  /** @param {Context} context */
  async function postDevices(context) {
    const { request, response, frame, session, origin, webOn } = context;
    const body = await readBody(request, MAX_FORM);
    const form = new URLSearchParams(body ?? '');
    const asking = await deviceAction(form.get('action'), form.get('device'));
    if (!asking) return noDevice(context);
    const { action, device } = asking;
    if (mustCheck(context, `/devices/confirm?action=${action}${device ? `&device=${device.handle}` : ''}`)) return;
    if (action === 'link') {
      if (!origin || !webOn) return webIsOff(context);
      const token = await store.makeLink(now());
      log('Made a link for a new device.');
      return send(response, 200, linkPage(frame, { url: `${origin}/enroll#${token}`, minutes: LINK_MS / 60000 }));
    }
    if (action === 'sign-out') {
      await store.signOutAll();
      log('Signed everyone out.');
      return redirect(response, '/devices', frame.web ? { 'Set-Cookie': NO_COOKIE } : {});
    }
    const result = await store.remove(/** @type {string} */ (device?.handle), { keepLast: frame.web });
    if (result === 'last') {
      return send(response, 409, messagePage(frame, 'The last passkey stays', 'Without it nobody could sign in here. Add another first, or remove it over SSH.', '/devices'));
    }
    if (result === 'removed') log(`Removed the passkey "${device?.name}".`);
    redirect(response, '/devices', session?.handle === device?.handle && frame.web ? { 'Set-Cookie': NO_COOKIE } : {});
  }

  return {
    find: (/** @type {Request} */ request) => signedIn.find(request.headers.cookie),
    mustCheck,

    /**
     * What works without a session: signing in and adding a device. True when it answered.
     * @param {Context} context
     */
    async open(context) {
      const { request, response, url, frame, origin } = context;
      if (!origin) return false;
      switch (`${request.method === 'POST' ? 'POST' : 'GET'} ${url.pathname}`) {
        case 'GET /sign-in':
          if (context.session) redirect(response, localPath(url.searchParams.get('next')));
          else send(response, 200, signInPage(frame, localPath(url.searchParams.get('next'))));
          return true;
        case 'POST /sign-in/challenge': await signInChallenge(context, origin); return true;
        case 'POST /sign-in': await signIn(context, origin); return true;
        case 'GET /enroll': send(response, 200, enrollPage(frame, guessName(request.headers['user-agent'] ?? ''))); return true;
        case 'POST /enroll/challenge': await enrollChallenge(context, origin); return true;
        case 'POST /enroll': await enroll(context, origin); return true;
        default: return false;
      }
    },

    /**
     * What is for someone signed in, or over SSH: the devices, and over the web the confirm step and signing out.
     * True when it answered.
     * @param {Context} context
     */
    async pages(context) {
      const { request, response, url, frame, session, origin, webOn } = context;
      const route = `${request.method === 'POST' ? 'POST' : 'GET'} ${url.pathname}`;
      if (session && origin) {
        switch (route) {
          case 'GET /check': send(response, 200, checkPage(frame, localPath(url.searchParams.get('next')))); return true;
          case 'POST /check/challenge': await checkChallenge(context, origin, session); return true;
          case 'POST /check': await check(context, origin, session); return true;
          case 'POST /sign-out':
            request.resume();
            signedIn.end(session);
            redirect(response, '/sign-in', { 'Set-Cookie': NO_COOKIE });
            return true;
        }
      }
      switch (route) {
        case 'GET /devices':
          send(response, 200, devicesPage(frame, { devices: await store.list(), here: session?.handle ?? null, webOn, now: now() }));
          return true;
        case 'GET /devices/confirm': {
          const asking = await deviceAction(url.searchParams.get('action'), url.searchParams.get('device'));
          if (!asking) noDevice(context);
          else if (asking.action === 'link' && (!origin || !webOn)) webIsOff(context);
          else if (!mustCheck(context, url.pathname + url.search)) {
            send(response, 200, deviceConfirmPage(frame, { ...asking, here: Boolean(session) && asking.device?.handle === session?.handle }));
          }
          return true;
        }
        case 'POST /devices/action': await postDevices(context); return true;
        default: return false;
      }
    },
  };
}
