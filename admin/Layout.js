// @ts-check
// The frame every page is in: the bar at the top, which server this is, and, on a production server, a strip that says
// so on every page (admin.md A22). No inline script or style anywhere (A14).
import { html } from './Html.js';
import { projectUrl } from './Format.js';
import { SERVER_NAME } from './Paths.js';

/** @typedef {import('./Html.js').SafeHtml} SafeHtml */

/**
 * What the frame says, the same for every page of one request.
 * @typedef {object} Frame
 * @property {'staging' | 'production' | null} environment
 * @property {string | null} domain
 * @property {boolean} web served over the web, with passkeys (A23), not through the SSH tunnel
 * @property {boolean} signedIn true over SSH, where the tunnel is the sign-in
 */

/** Seconds between reloads while a request is queued or running (A14). */
export const REFRESH_SECONDS = 5;

/** @type {Frame} */
export const NO_FRAME = { environment: null, domain: null, web: false, signedIn: false };

const MARK = html`<svg class="mark" viewBox="0 0 32 32" width="24" height="24" aria-hidden="true"><rect width="32" height="32" rx="8" class="mark-back"/><rect x="7" y="8" width="18" height="6" rx="2" class="mark-front"/><rect x="7" y="18" width="18" height="6" rx="2" class="mark-front"/><circle cx="11" cy="11" r="1.4" class="mark-back"/><circle cx="11" cy="21" r="1.4" class="mark-back"/></svg>`;

/**
 * @param {Frame} frame
 * @param {object} page
 * @param {string} page.title
 * @param {SafeHtml} page.body
 * @param {boolean} [page.refresh] reload every few seconds (A14)
 * @param {'overview' | 'server' | 'devices'} [page.here] where in the bar it is
 * @param {boolean} [page.script] the sign-in pages' script
 * @param {boolean} [page.narrow]
 */
export function layout(frame, { title, body, refresh = false, here, script = false, narrow = false }) {
  const production = frame.environment === 'production';
  /** @param {string} url @param {string} text @param {string} place */
  const link = (url, text, place) => html`<a href="${url}"${here === place ? html` aria-current="page"` : ''}>${text}</a>`;
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="robots" content="noindex, nofollow">${refresh ? html`
  <meta http-equiv="refresh" content="${REFRESH_SECONDS}">` : ''}
  <title>${production ? 'PRODUCTION · ' : ''}${title} · ${frame.domain ?? 'cbvps'}</title>
  <link rel="icon" href="/Favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/css/Admin.css">${script ? html`
  <script src="/js/Passkeys.js" defer></script>` : ''}
</head>
<body${production ? html` class="on-production"` : ''}>${production ? html`
  <p class="production"><strong>PRODUCTION</strong> ${frame.domain ? html`<span>${frame.domain}</span> ` : ''}<span class="production-note">real users are on this server</span></p>` : ''}
  <header class="bar">
    <div class="bar-in">
      <a class="brand" href="/">${MARK}<span>${frame.domain ?? 'cbvps'}</span></a>${frame.environment && !production ? html`
      <span class="environment">${frame.environment}</span>` : ''}${frame.signedIn ? html`
      <nav>${link('/', 'Overview', 'overview')} ${link(projectUrl(SERVER_NAME), 'Server', 'server')} ${link('/devices', 'Devices', 'devices')}${frame.web ? html`
        <form method="post" action="/sign-out"><button type="submit" class="link">Sign out</button></form>` : ''}</nav>` : ''}
    </div>
  </header>
  <main class="page${narrow ? ' page-narrow' : ''}">
${body}
  </main>
</body>
</html>
`.text;
}

/**
 * Where a page is, under its project's page.
 * @param {string} url @param {string} text
 */
export const backLink = (url, text) => html`<p class="back"><a href="${url}">← ${text}</a></p>`;

/**
 * A short page for a refusal or a problem.
 * @param {Frame} frame
 * @param {string} title
 * @param {string} text
 * @param {string} [back] a link back
 */
export function messagePage(frame, title, text, back = '/') {
  return layout(frame, {
    title,
    narrow: true,
    body: html`    <section class="card message">
      <h1>${title}</h1>
      <p>${text}</p>
      <p class="buttons"><a class="button button-quiet" href="${back}">Back</a></p>
    </section>`,
  });
}

/** @param {{ kind: string, text: SafeHtml | string }} badge */
export const badge = ({ kind, text }) => html`<span class="badge badge-${kind}">${text}</span>`;

/**
 * Rows as a definition list.
 * @param {Array<[string, SafeHtml | string] | null | false>} rows
 */
export const factList = (rows) => html`<dl class="facts">${rows.map((row) => (row ? html`
        <dt>${row[0]}</dt><dd>${row[1]}</dd>` : ''))}
      </dl>`;
