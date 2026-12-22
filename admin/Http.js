// @ts-check
// What every answer has and every request goes through, whichever page it is for (admin.md A14, A15).

/**
 * @typedef {import('node:http').IncomingMessage} Request
 * @typedef {import('node:http').ServerResponse} Response
 */

/** The landing page's headers (C6), stricter where the admin can be, and no caching, on every response. */
export const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  // The projects are on sibling host names: none of them gets a handle on this page or a copy of its files.
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/**
 * @param {Response} response
 * @param {number} status
 * @param {string | Buffer} body
 * @param {Record<string, string>} [headers]
 */
export function send(response, status, body, headers = {}) {
  response.writeHead(status, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', ...headers });
  response.end(body);
}

/** @param {Response} response @param {string} to a path of this site @param {Record<string, string>} [headers] */
export const redirect = (response, to, headers = {}) => send(response, 303, '', { Location: to, ...headers });

/** @param {Response} response @param {number} status @param {object} value @param {Record<string, string>} [headers] */
export const sendJson = (response, status, value, headers = {}) =>
  send(response, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8', ...headers });

/**
 * The request's body; null when it is bigger than `max` bytes, of which no more than that is ever kept.
 * @param {Request} request
 * @param {number} max
 * @returns {Promise<string | null>}
 */
export function readBody(request, max) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    request.on('data', (/** @type {Buffer} */ chunk) => {
      size += chunk.length;
      if (size > max) chunks.length = 0;
      else chunks.push(chunk);
    });
    request.on('end', () => resolve(size > max ? null : Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
    request.on('close', () => reject(new Error('The request was cut short.')));
  });
}

/**
 * A15: a POST's Origin must be there and be this page's own, so no other site can post here: not one that found an
 * open tunnel, and not a project on a sibling host name, which SameSite cookies don't keep out.
 * @param {Request} request
 * @param {string} origin
 */
export const isFrom = (request, origin) => request.headers.origin === origin;

/**
 * Where to go after signing in, when it is a path of this site: anything else is the overview, so a link to the
 * sign-in page can't send anyone elsewhere. Checked again after it is resolved: `/.//evil.example` starts with one
 * slash and resolves to two.
 * @param {string | null} next
 */
export function localPath(next) {
  if (!next || next.length > 500 || !/^\/[\x21-\x7e]*$/.test(next)) return '/';
  let url;
  try {
    url = new URL(next, 'http://this.invalid');
  } catch {
    return '/';
  }
  const path = url.pathname + url.search;
  if (url.origin !== 'http://this.invalid' || !/^\/(?![/\\])/.test(path)) return '/';
  // Those would only come back here.
  return /^\/(sign-in|sign-out|check|enroll)(\/|\?|$)/.test(path) ? '/' : path;
}
