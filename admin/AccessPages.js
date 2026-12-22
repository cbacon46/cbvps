// @ts-check
// The pages about who gets in (admin.md §3): signing in, adding a device, the "confirm it's you" step, and the list of
// devices. The first three are the only pages with a script, the page's own js/Passkeys.js, which reads what to do
// from the form's data attributes.
import { html } from './Html.js';
import { backLink, layout } from './Layout.js';
import { productionNote } from './ConfirmPage.js';
import { ago, formatTime, plural } from './Format.js';

/**
 * @typedef {import('./Layout.js').Frame} Frame
 * @typedef {import('./Passkeys.js').Passkey & { usedAt: number | null }} Device
 * @typedef {'link' | 'remove' | 'sign-out'} DeviceAction
 */

const NEEDS_SCRIPT = html`
      <noscript><p class="bad">Passkeys need JavaScript, which this browser has turned off.</p></noscript>
      <p class="bad" role="alert" data-message hidden></p>`;

/** @param {Frame} frame @param {string} next checked by localPath */
export function signInPage(frame, next) {
  return layout(frame, {
    title: 'Sign in',
    narrow: true,
    script: true,
    body: html`    <section class="card sign-in">
      <h1>Sign in</h1>
      <p class="muted">Use the passkey you made for this server.</p>
      <form data-passkey="sign-in" data-next="${next}">
        <p class="buttons"><button type="submit" class="button">Sign in with a passkey</button></p>
      </form>${NEEDS_SCRIPT}
      <p class="muted small">No passkey on this device? On another one that is signed in, open <strong>Devices</strong> and make a link. With none at all, run <code>sudo cbvps admin-link</code> on the server.</p>
    </section>`,
  });
}

/** @param {Frame} frame @param {string} next checked by localPath */
export function checkPage(frame, next) {
  return layout(frame, {
    title: 'Confirm it\'s you',
    narrow: true,
    script: true,
    body: html`    <section class="card sign-in">
      <h1>Confirm it's you</h1>${productionNote(frame)}
      <p class="muted">The next step needs your passkey again. It holds for five minutes.</p>
      <form data-passkey="check" data-next="${next}">
        <p class="buttons"><button type="submit" class="button">Use my passkey</button> <a href="/">Cancel</a></p>
      </form>${NEEDS_SCRIPT}
    </section>`,
  });
}

/** @param {Frame} frame @param {string} name a guess at the device's name */
export function enrollPage(frame, name) {
  return layout(frame, {
    title: 'Add this device',
    narrow: true,
    script: true,
    body: html`    <section class="card sign-in">
      <h1>Add this device</h1>
      <p class="muted">Makes a passkey that signs you in to this server's admin page with your fingerprint, face or PIN. The link you opened works once.</p>
      <form data-passkey="enroll" data-next="/">
        <label for="name">A name for it</label>
        <input id="name" name="name" type="text" maxlength="60" value="${name}" autocomplete="off" required>
        <p class="buttons"><button type="submit" class="button">Make a passkey</button></p>
      </form>${NEEDS_SCRIPT}
    </section>`,
  });
}

/** @param {DeviceAction} action @param {string} [device] */
const confirmUrl = (action, device) => `/devices/confirm?action=${action}${device ? `&device=${device}` : ''}`;

/**
 * @param {Frame} frame
 * @param {{ devices: Device[], here: string | null, webOn: boolean, now: number }} data `here`: the one signed in with
 */
export function devicesPage(frame, { devices, here, webOn, now }) {
  const only = frame.web && devices.length <= 1;
  return layout(frame, {
    title: 'Devices',
    here: 'devices',
    body: html`    <header class="title"><h1>Devices</h1><p class="subtitle">The passkeys that open ${frame.domain ? html`<strong>https://admin.${frame.domain}</strong>` : 'the web page'}</p></header>${webOn ? '' : html`
    <p class="note">The web page is off: <code>ADMIN_ACCESS=ssh</code> in <code>/etc/cbvps/host.conf</code>.</p>`}
    <section class="card">
      <h2 class="hidden">Passkeys</h2>${devices.length === 0 ? html`
      <p>None yet. Make a link and open it on the device you want to use.</p>` : html`
      <ul class="devices">${devices.map((device) => html`
        <li>
          <span><strong>${device.name}</strong>${device.handle === here ? html` <span class="badge badge-ok">This session</span>` : ''}<br>
            <span class="muted small">last used ${ago(device.usedAt, now)} · <span class="nowrap">added ${formatTime(device.added)}</span></span></span>${only ? '' : html`
          <a class="button button-quiet button-small button-bad" href="${confirmUrl('remove', device.handle)}">Remove</a>`}
        </li>`)}
      </ul>${only ? html`
      <p class="muted small">The last passkey can't be removed here, or nobody could sign in. Add another first, or do it through <code>npm run admin</code>.</p>` : ''}`}
      <p class="buttons">${webOn ? html`<a class="button" href="${confirmUrl('link')}">Add a device</a>` : ''}${devices.length > 0 ? html`
        <a class="button button-quiet" href="${confirmUrl('sign-out')}">Sign out everywhere</a>` : ''}</p>
    </section>`,
  });
}

/**
 * @param {Frame} frame
 * @param {{ action: DeviceAction, device: Device | null, here: boolean }} data
 */
export function deviceConfirmPage(frame, { action, device, here }) {
  const page = action === 'link' ? {
    title: 'Make a link for a new device?', button: 'Make the link', bad: false,
    body: html`<p>Whoever opens the link first can manage this server, so open it only on a device of yours, and don't post it anywhere. It works once, for 15 minutes. A link made earlier stops working.</p>
      <p class="muted">For a phone you can also open the link here and choose to save the passkey on your phone: the browser shows a code to scan.</p>`,
  } : action === 'sign-out' ? {
    title: 'Sign out everywhere?', button: 'Sign out everywhere', bad: false,
    body: html`<p>Every browser signed in on the web is signed out${frame.web ? ', this one too' : ''}. The passkeys stay, so each can sign in again. If you lost a device, remove its passkey too.</p>`,
  } : {
    title: `Remove ${device?.name}?`, button: 'Remove it', bad: true,
    body: html`<p>It can't sign in any more, and is signed out now${here ? html`. <strong>It is the one you are using</strong>` : ''}. The passkey stays in the device's own list, where you can delete it too.</p>`,
  };
  return layout(frame, {
    title: page.title,
    here: 'devices',
    narrow: true,
    body: html`    ${backLink('/devices', 'Devices')}
    <section class="card">
      <h1>${page.title}</h1>${productionNote(frame)}
      ${page.body}
      <form method="post" action="/devices/action" class="buttons">
        <input type="hidden" name="action" value="${action}">${device ? html`
        <input type="hidden" name="device" value="${device.handle}">` : ''}
        <button type="submit" class="button${page.bad ? ' button-bad' : ''}">${page.button}</button>
        <a href="/devices">Cancel</a>
      </form>
    </section>`,
  });
}

/** Shown once: only the token's hash is kept. @param {Frame} frame @param {{ url: string, minutes: number }} link */
export function linkPage(frame, { url, minutes }) {
  return layout(frame, {
    title: 'A link for a new device',
    here: 'devices',
    narrow: true,
    body: html`    ${backLink('/devices', 'Devices')}
    <section class="card">
      <h1>Open this on the new device</h1>
      <p class="link-text"><a href="${url}" rel="noreferrer">${url}</a></p>
      <p>It works once, for ${plural(minutes, 'minute')}, and isn't shown again.</p>
    </section>`,
  });
}
