// @ts-check
// The page's only script (admin.md A14, A23), on the sign-in, add-a-device and confirm-it's-you pages: it asks the server for a
// challenge, has the browser ask the passkey, and sends the answer back. What is on the page decides which: the
// form's data-passkey, and data-next, where to go afterwards (checked by the server).
'use strict';

(() => {
  const form = /** @type {HTMLFormElement | null} */ (document.querySelector('form[data-passkey]'));
  const message = /** @type {HTMLElement | null} */ (document.querySelector('[data-message]'));
  const button = form?.querySelector('button');
  if (!form || !message || !button) return;
  const kind = form.dataset.passkey;
  const next = form.dataset.next || '/';

  /** @param {BufferSource} buffer */
  const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(/** @type {ArrayBuffer} */ (buffer))))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  /** @param {string} text */
  const decode = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));

  /** @param {string} text */
  const say = (text) => {
    message.textContent = text;
    message.hidden = text === '';
  };

  /** Something the server said no to, in its words. */
  class Refusal extends Error {}

  /** @param {string} path @param {object} [body] */
  async function post(path, body = {}) {
    const response = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Refusal(answer.error || 'The server didn\'t answer as expected. Try again.');
    return answer;
  }

  /** @param {string[]} ids @returns {PublicKeyCredentialDescriptor[]} */
  const descriptors = (ids) => ids.map((id) => ({ type: 'public-key', id: decode(id) }));

  /** Signing in, and confirming: a signature from a passkey there is. @param {string} path */
  async function prove(path) {
    const options = await post(`${path}/challenge`);
    if (options.signedIn) return;
    const credential = /** @type {PublicKeyCredential} */ (await navigator.credentials.get({
      publicKey: {
        challenge: decode(options.challenge), rpId: options.rpId, timeout: options.timeout,
        userVerification: 'required', allowCredentials: descriptors(options.allow),
      },
    }));
    const answer = /** @type {AuthenticatorAssertionResponse} */ (credential.response);
    await post(path, {
      id: encode(credential.rawId),
      clientDataJSON: encode(answer.clientDataJSON),
      authenticatorData: encode(answer.authenticatorData),
      signature: encode(answer.signature),
    });
  }

  // The token is after the # so it is never in a request's address, and goes out of the address bar at once.
  const token = kind === 'enroll' ? location.hash.slice(1) : '';
  if (token) history.replaceState(null, '', location.pathname);

  /** Making a passkey for this device. */
  async function enroll() {
    const options = await post('/enroll/challenge', { token });
    const credential = /** @type {PublicKeyCredential} */ (await navigator.credentials.create({
      publicKey: {
        challenge: decode(options.challenge), rp: options.rp, timeout: options.timeout,
        user: { id: decode(options.user.id), name: options.user.name, displayName: options.user.displayName },
        pubKeyCredParams: options.algorithms.map((/** @type {number} */ alg) => ({ type: 'public-key', alg })),
        excludeCredentials: descriptors(options.exclude),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        attestation: 'none', extensions: { credProps: true },
      },
    }));
    const answer = /** @type {AuthenticatorAttestationResponse} */ (credential.response);
    const publicKey = answer.getPublicKey?.();
    if (!publicKey) throw new Refusal('This browser can\'t read that kind of passkey. Try another browser.');
    await post('/enroll', {
      token,
      name: /** @type {HTMLInputElement} */ (form.elements.namedItem('name')).value,
      id: encode(credential.rawId),
      clientDataJSON: encode(answer.clientDataJSON),
      authenticatorData: encode(answer.getAuthenticatorData()),
      publicKey: encode(publicKey),
      algorithm: answer.getPublicKeyAlgorithm(),
      discoverable: credential.getClientExtensionResults().credProps?.rk === true,
    });
  }

  /** @param {unknown} error */
  function explain(error) {
    if (error instanceof Refusal) return error.message;
    const { name } = /** @type {Error} */ (error);
    if (name === 'NotAllowedError' || name === 'AbortError') return 'That was cancelled, or took too long. Try again.';
    if (name === 'InvalidStateError') return 'This device has a passkey for this server already. Sign in with it.';
    if (name === 'SecurityError') return 'The browser won\'t use passkeys at this address.';
    if (name === 'NotSupportedError') return 'This device has no kind of passkey this server accepts.';
    return 'That didn\'t work. Check the connection and try again.';
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    say('');
    button.disabled = true;
    try {
      await (kind === 'enroll' ? enroll() : prove(kind === 'check' ? '/check' : '/sign-in'));
      location.replace(next);
    } catch (error) {
      say(explain(error));
      button.disabled = false;
    }
  });

  if (!window.PublicKeyCredential) {
    say('This browser has no passkeys. Use a newer one, or `npm run admin`.');
    button.disabled = true;
  } else if (kind === 'enroll' && !token) {
    say('This page needs the whole link, with the part after the #. Open it again, or make a new one.');
    button.disabled = true;
  } else if (kind === 'sign-in') {
    // Coming from a link in a message, the browser leaves the cookie out of that first request, so ask once more
    // from here before asking for a passkey.
    post('/sign-in/challenge').then((options) => {
      if (options.signedIn) location.replace(next);
    }).catch(() => {});
  }
})();
