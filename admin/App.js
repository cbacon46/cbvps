// @ts-check
// The admin's request handler (admin.md §2): the checks every request goes through (A14, A15), the routes, and the
// actions. The pieces that touch the server (the root folder, the command runner, the health check, the host's
// numbers, the clock) are passed in, so the tests and the preview can use stand-ins.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { makePaths, SERVER_NAME } from './Paths.js';
import { findEntry, knownName, readProject, readSites, rollbackChoices } from './Status.js';
import { deployLog, realHealthCheck, realHostNumbers, realRunner, serviceState, unitLog } from './System.js';
import { requestContent, writeRequest } from './Requests.js';
import {
  confirmPage, defaultUnit, deployLogPage, inText, LOG_SIZES, logsPage, messagePage, overviewPage, projectPage,
} from './Pages.js';

/**
 * @typedef {import('node:http').IncomingMessage} Request
 * @typedef {import('node:http').ServerResponse} Response
 * @typedef {import('./Pages.js').ProjectView} ProjectView
 * @typedef {import('./Pages.js').Action} Action
 *
 * @typedef {object} AdminOptions
 * @property {string} [root] CBVPS_ROOT: '' on the server
 * @property {import('./System.js').Runner} [run] runs systemctl and journalctl
 * @property {import('./System.js').HealthCheck} [health]
 * @property {(paths: import('./Paths.js').Paths, run: import('./System.js').Runner) => Promise<import('./System.js').HostNumbers>} [host]
 * @property {() => number} [now] the clock, in ms
 */

/** The landing page's headers (C6) plus no caching (A14), on every response. */
export const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};
/** A15: only the tunnel's own names, with any port, so a DNS rebinding attack's page gets nothing. */
const ALLOWED_HOST = /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;
const MAX_BODY = 4096;
const ACTIONS = {
  project: ['deploy', 'redeploy', 'restart', 'rollback'],
  server: ['deploy'],
};
const STYLESHEET = fileURLToPath(new URL('./css/Admin.css', import.meta.url));
// The landing page's icon, from the same clone.
const FAVICON = fileURLToPath(new URL('../public/Favicon.svg', import.meta.url));
// The server's own values (host.md H11), from the same clone.
const HOST_CONF = fileURLToPath(new URL('../host/host.conf', import.meta.url));

/**
 * Where a project's site is (A8): its subdomain of DOMAIN in host.conf (host.md H2), or the domain itself for the
 * server repo's landing page. Null when there is nothing to open: not deployed yet, parked, or no usable DOMAIN.
 * @param {import('./Status.js').ProjectStatus} project
 * @returns {Promise<string | null>} a host name
 */
async function siteHost(project) {
  if (!project.snapshot || project.snapshot.parked) return null;
  // Read each time: a deploy that changes only host.conf doesn't restart this service.
  const conf = await readFile(HOST_CONF, 'utf8').catch(() => '');
  const domain = /^DOMAIN=([a-z0-9.-]+)\r?$/m.exec(conf)?.[1];
  if (!domain) return null;
  return project.isServer ? domain : `${project.name}.${domain}`;
}

/**
 * @param {Response} response
 * @param {number} status
 * @param {string | Buffer} body
 * @param {Record<string, string>} [headers]
 */
function send(response, status, body, headers = {}) {
  response.writeHead(status, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', ...headers });
  response.end(body);
}

/**
 * @param {Response} response
 * @param {number} status
 * @param {string} title
 * @param {string} text
 * @param {string} [back]
 */
function refuse(response, status, title, text, back) {
  send(response, status, messagePage(title, text, back));
}

/**
 * The request's body, up to MAX_BODY bytes; null when it is bigger.
 * @param {Request} request
 * @returns {Promise<string | null>}
 */
function readBody(request) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let tooBig = false;
    request.on('data', (/** @type {Buffer} */ chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) tooBig = true;
      else chunks.push(chunk);
    });
    request.on('end', () => resolve(tooBig ? null : Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/**
 * A15: the Origin must be there and name the same host the request went to.
 * @param {Request} request
 */
function originMatches(request) {
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (!origin || !host) return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && url.host === host.toLowerCase() && origin === url.origin;
  } catch {
    return false;
  }
}

/**
 * @param {AdminOptions} [options]
 * @returns {(request: Request, response: Response) => Promise<void>}
 */
export function createHandler(options = {}) {
  const paths = makePaths(options.root ?? process.env.CBVPS_ROOT ?? '');
  const run = options.run ?? realRunner();
  const health = options.health ?? realHealthCheck;
  const host = options.host ?? realHostNumbers;
  const now = options.now ?? Date.now;

  /**
   * A project's files, plus its service state and health, live, and where its site is.
   * @param {string} name already checked
   * @returns {Promise<ProjectView>}
   */
  async function view(name) {
    const project = await readProject(paths, name);
    const unit = name === SERVER_NAME ? 'cbvps-deploy.timer' : `${name}.service`;
    const snapshot = project.snapshot;
    // A static project has no service, and a parked one's is off the server: neither is asked about.
    const noService = !project.isServer && (snapshot?.isStatic || snapshot?.parked);
    const [service, healthResult, site] = await Promise.all([
      noService ? Promise.resolve(null) : serviceState(run, unit),
      !noService && !project.isServer && snapshot?.port && snapshot.healthPath
        ? health(snapshot.port, snapshot.healthPath)
        : Promise.resolve(null),
      siteHost(project),
    ]);
    return { project, service, health: healthResult, site };
  }

  /** @param {Response} response */
  async function overview(response) {
    const names = [SERVER_NAME, ...(await readSites(paths))];
    const [hostNumbers, views] = await Promise.all([host(paths, run), Promise.all(names.map(view))]);
    send(response, 200, overviewPage({ host: hostNumbers, views, now: now() }));
  }

  /** @param {Response} response @param {string} name */
  async function project(response, name) {
    const projectView = await view(name);
    send(response, 200, projectPage({ view: projectView, choices: rollbackChoices(projectView.project), now: now() }));
  }

  /** @param {Response} response @param {string} name @param {URLSearchParams} query */
  async function logs(response, name, query) {
    const status = await readProject(paths, name);
    const main = defaultUnit(name);
    const units = status.units.includes(main) ? status.units : [main, ...status.units];
    const unit = query.get('unit') ?? main;
    const linesText = query.get('lines') ?? String(LOG_SIZES[0]);
    // Checked against the project's own units and the three sizes before journalctl runs (A18).
    if (!units.includes(unit)) {
      return refuse(response, 400, 'Not one of its units', `${unit} isn't one of ${inText(name)}'s units.`, `/project/${name}`);
    }
    const lines = LOG_SIZES.find((size) => String(size) === linesText);
    if (!lines) {
      return refuse(response, 400, 'Not a log size', `Lines must be ${LOG_SIZES.join(', ')}.`, `/project/${name}`);
    }
    const result = await unitLog(run, unit, lines);
    send(response, 200, logsPage({ project: status, unit, units, lines, result }));
  }

  /** @param {Response} response @param {string} name @param {URLSearchParams} query */
  async function deployLogRoute(response, name, query) {
    const status = await readProject(paths, name);
    const at = query.get('at') ?? '';
    const numberText = query.get('n') ?? '1';
    const entry = /^[1-9]\d?$/.test(numberText) ? findEntry(status.history, at, Number(numberText)) : undefined;
    if (!entry) {
      return refuse(response, 404, 'No such deploy', `The history of ${inText(name)} has no entry starting at that time.`, `/project/${name}`);
    }
    const result = entry.trigger === 'hand' ? null : await deployLog(run, Date.parse(entry.start), entry.seconds);
    send(response, 200, deployLogPage({ project: status, entry, result, now: now() }));
  }

  /**
   * The action asked for, when it is one this project has, and for a rollback, a commit from its list (A17).
   * @param {import('./Status.js').ProjectStatus} status
   * @param {string | null} action
   * @param {string | null} commit
   */
  function checkAction(status, action, commit) {
    const allowed = status.isServer ? ACTIONS.server : ACTIONS.project;
    if (!action || !allowed.includes(action)) return null;
    // The engine refuses to restart a static or parked project: neither has a service running.
    if (action === 'restart' && (status.snapshot?.isStatic || status.snapshot?.parked)) return null;
    if (action !== 'rollback') return { action: /** @type {Action} */ (action), choice: null };
    const choice = rollbackChoices(status).find((item) => item.hash === commit);
    return choice ? { action: /** @type {Action} */ (action), choice } : null;
  }

  /** @param {Response} response @param {string} name @param {URLSearchParams} query */
  async function confirm(response, name, query) {
    const status = await readProject(paths, name);
    const checked = checkAction(status, query.get('action'), query.get('commit'));
    if (!checked) {
      return refuse(response, 400, 'Not an action', `That isn't an action ${inText(name)} has, or the commit isn't in its rollback list.`, `/project/${name}`);
    }
    send(response, 200, confirmPage({ project: status, action: checked.action, choice: checked.choice, now: now() }));
  }

  /** @param {Request} request @param {Response} response @param {string} name */
  async function action(request, response, name) {
    // A15: another site posting through an open tunnel has a different Origin, or none it can control.
    if (!originMatches(request)) {
      request.resume();
      return refuse(response, 403, 'Refused', 'An action needs an Origin header matching the page it came from.');
    }
    const body = await readBody(request);
    if (body === null) return refuse(response, 413, 'Too big', 'That request is too big.', `/project/${name}`);
    const form = new URLSearchParams(body);
    const status = await readProject(paths, name);
    const checked = checkAction(status, form.get('action'), form.get('commit'));
    if (!checked) {
      return refuse(response, 400, 'Not an action', `That isn't an action ${inText(name)} has, or the commit isn't in its rollback list.`, `/project/${name}`);
    }
    // A12: one request per project at a time.
    if (status.running) {
      return refuse(response, 409, 'Already running', `A ${status.running.action} of ${inText(name)} is running. Try again when it has finished.`, `/project/${name}`);
    }
    const content = requestContent(checked.action, checked.choice?.hash);
    if (!(await writeRequest(paths, name, content))) {
      return refuse(response, 409, 'Already queued', `A request for ${inText(name)} is already queued.`, `/project/${name}`);
    }
    send(response, 303, '', { Location: `/project/${name}` });
  }

  /** @param {Response} response @param {string} path @param {string} type */
  async function file(response, path, type) {
    try {
      send(response, 200, await readFile(path), { 'Content-Type': type });
    } catch {
      refuse(response, 404, 'Not found', 'There is no such page.');
    }
  }

  /** @param {Request} request @param {Response} response */
  async function route(request, response) {
    // A15: every request, before anything else.
    if (!ALLOWED_HOST.test(request.headers.host ?? '')) {
      request.resume();
      return refuse(response, 403, 'Refused', 'Open the admin page as http://localhost through the SSH tunnel.');
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    const method = request.method ?? 'GET';
    const isGet = method === 'GET' || method === 'HEAD';
    const match = /^\/project\/([^/]+)(\/[a-z-]+)?$/.exec(url.pathname);
    const sub = match?.[2] ?? '';

    if (sub === '/action' && match) {
      // A GET (or anything but POST) to the action route changes nothing.
      if (method !== 'POST') {
        request.resume();
        return send(response, 405, messagePage('Not allowed', 'Actions are posted from their confirm page.'), { Allow: 'POST' });
      }
    } else if (!isGet) {
      request.resume();
      return send(response, 405, messagePage('Not allowed', 'This page only answers GET.'), { Allow: 'GET, HEAD' });
    }

    if (url.pathname === '/') return overview(response);
    if (url.pathname === '/css/Admin.css') return file(response, STYLESHEET, 'text/css; charset=utf-8');
    if (url.pathname === '/Favicon.svg') return file(response, FAVICON, 'image/svg+xml');
    if (!match) return refuse(response, 404, 'Not found', 'There is no such page.');

    // §2: the name is checked before it reaches a path or a command.
    let raw;
    try {
      raw = decodeURIComponent(match[1]);
    } catch {
      raw = '';
    }
    const name = await knownName(paths, raw);
    if (!name) {
      request.resume();
      return refuse(response, 404, 'No such project', 'That isn\'t a project on this server.');
    }
    switch (sub) {
      case '': return project(response, name);
      case '/logs': return logs(response, name, url.searchParams);
      case '/deploy-log': return deployLogRoute(response, name, url.searchParams);
      case '/confirm': return confirm(response, name, url.searchParams);
      case '/action': return action(request, response, name);
      default: return refuse(response, 404, 'Not found', 'There is no such page.');
    }
  }

  return async (request, response) => {
    try {
      await route(request, response);
    } catch (error) {
      console.error(error);
      if (!response.headersSent) {
        refuse(response, 500, 'Something went wrong', 'The admin page hit an error; its log has the details.');
      } else {
        response.end();
      }
    }
  };
}
