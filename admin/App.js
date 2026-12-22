// @ts-check
// The admin's request handler (admin.md §2): the checks every request goes through (A14, A15, A23), the routes, and
// the actions. The pieces that touch the server (the root folder, the command runner, the health check, the host's
// numbers, the clock) are passed in, so the tests and the preview can use stand-ins.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { makePaths, NO_SITE, SERVER_NAME } from './Paths.js';
import { isDomainTaken, knownName, readProject, readSites, readSitesUp, readSnapshot, rollbackChoices } from './Status.js';
import { isFresh, readMeasured, readServerMeasured } from './Monitor.js';
import { deployLog, realHealthCheck, realHostNumbers, realRunner, runningLog, serviceState, unitLog } from './System.js';
import { requestContent, writeRequest } from './Requests.js';
import { createAccess } from './Access.js';
import { passkeyStore } from './Passkeys.js';
import { isFrom, readBody, redirect, send, sendJson } from './Http.js';
import { messagePage, NO_FRAME } from './Layout.js';
import { confirmUrl, defaultUnit, inText, LOG_SIZES, projectUrl } from './Format.js';
import { lastFailure, NAMES } from './State.js';
import { deployLogPage, logsPage, overviewPage, projectPage, serverPage } from './Pages.js';
import { confirmPage } from './ConfirmPage.js';

/**
 * @typedef {import('./Access.js').Context} Context
 * @typedef {import('./Http.js').Request} Request
 * @typedef {import('./Http.js').Response} Response
 * @typedef {import('./State.js').ProjectView} ProjectView
 * @typedef {import('./State.js').ServerView} ServerView
 * @typedef {import('./Status.js').ProjectStatus} ProjectStatus
 * @typedef {import('./Requests.js').Action} Action
 *
 * @typedef {object} AdminOptions
 * @property {string} [root] CBVPS_ROOT: '' on the server
 * @property {boolean} [web] served over the web: everything needs a passkey (A23)
 * @property {string} [webOrigin] in place of https://admin.<DOMAIN>, for the tests and the preview
 * @property {import('./System.js').Runner} [run] runs systemctl and journalctl
 * @property {import('./System.js').HealthCheck} [health]
 * @property {(paths: import('./Paths.js').Paths) => Promise<import('./System.js').HostNumbers>} [host]
 * @property {() => number} [now] the clock, in ms
 * @property {(text: string) => void} [log] who signed in and what they did, never a secret
 */

/** A15: only the tunnel's own names, with any port, so a DNS rebinding attack's page gets nothing. */
const TUNNEL_HOST = /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;
const MAX_FORM = 4096;
/** Lines of a failed or running deploy's log on the project's page. */
const TAIL = 20;
/** The files the page itself is made of; the script is only for the pages with passkeys. */
const FILES = {
  '/css/Admin.css': { path: fileURLToPath(new URL('./css/Admin.css', import.meta.url)), type: 'text/css; charset=utf-8' },
  '/js/Passkeys.js': { path: fileURLToPath(new URL('./js/Passkeys.js', import.meta.url)), type: 'text/javascript; charset=utf-8' },
  '/Favicon.svg': { path: fileURLToPath(new URL('../public/Favicon.svg', import.meta.url)), type: 'image/svg+xml' },
};
/** A25: these need a recent passkey check on any server; on a production one, everything does. */
const RISKY = ['rollback', 'park'];

/**
 * The action asked for, when it is one this project has, with its value checked: for a rollback a commit from its
 * list (A17), for auto update `on` or `off`, for settings `NAME=value …`, each one of that setting's choices (A11), for
 * the default site a project that is up, or NO_SITE.
 * @param {ProjectStatus} project
 * @param {string | null} action
 * @param {string | null} value
 * @param {string[]} [sitesUp] for the default site
 * @returns {{ action: Action, value: string | null, choice: import('./Status.js').RollbackChoice | null } | null}
 */
export function checkAction(project, action, value, sitesUp = []) {
  const { snapshot, isServer } = project;
  switch (action) {
    case 'deploy': return { action, value: null, choice: null };
    case 'auto-update': return value === 'on' || value === 'off' ? { action, value, choice: null } : null;
    case 'backup': return isServer && snapshot?.backups ? { action, value: null, choice: null } : null;
    case 'updates': return isServer ? { action, value: null, choice: null } : null;
    case 'default-site': return isServer && value && (value === NO_SITE || (sitesUp.includes(value) && !isDomainTaken(snapshot))) ? { action, value, choice: null } : null;
    case 'redeploy': return !isServer ? { action, value: null, choice: null } : null;
    // Neither a static nor a parked project has a service running.
    case 'restart': return !isServer && !snapshot?.isStatic && !snapshot?.parked ? { action, value: null, choice: null } : null;
    case 'park': return !isServer && !snapshot?.parked ? { action, value: null, choice: null } : null;
    case 'set': {
      if (isServer || !value || !snapshot?.commit || snapshot.parked) return null;
      const changes = value.split(' ').map((change) => {
        const [name, wanted] = change.split('=');
        return project.settings.some((setting) => setting.name === name && setting.choices.includes(wanted)) && change === `${name}=${wanted}` ? name : null;
      });
      return !changes.includes(null) && new Set(changes).size === changes.length && value.length <= 990 ? { action, value, choice: null } : null;
    }
    case 'rollback': {
      const choice = rollbackChoices(project).find((item) => item.hash === value);
      return choice ? { action, value: choice.hash, choice } : null;
    }
    default: return null;
  }
}

/**
 * @param {AdminOptions} [options]
 * @returns {(request: Request, response: Response) => Promise<void>}
 */
export function createHandler(options = {}) {
  const paths = makePaths(options.root ?? process.env.CBVPS_ROOT ?? '');
  const web = options.web ?? false;
  const run = options.run ?? realRunner();
  const health = options.health ?? realHealthCheck;
  const host = options.host ?? realHostNumbers;
  const now = options.now ?? Date.now;
  const access = createAccess({ store: passkeyStore(paths), now, log: options.log ?? console.log });

  /**
   * What a project's files say, and how it is: from the monitor, or when that is behind, looked at now.
   * @param {string} name already checked
   * @returns {Promise<ProjectView>}
   */
  async function view(name) {
    const [project, measured] = await Promise.all([readProject(paths, name, now()), readMeasured(paths, name)]);
    const { snapshot } = project;
    /** @type {import('./State.js').Check} */
    const nothing = { up: null, since: null, detail: '', ms: null, service: null, live: false };
    // Neither a static project nor a parked one has a service to ask about, nor one that was never deployed.
    if (!snapshot || !snapshot.commit || snapshot.isStatic || snapshot.parked) return { project, measured, check: nothing };
    if (measured && isFresh(measured, now())) {
      const { up, since, detail, ms, service } = measured;
      return { project, measured, check: { up, since, detail, ms, service, live: false } };
    }
    const [service, answer] = await Promise.all([
      serviceState(run, `${name}.service`),
      snapshot.port && snapshot.healthPath ? health(snapshot.port, snapshot.healthPath) : Promise.resolve(null),
    ]);
    const running = service ? service.active === 'active' : null;
    const up = project.running ? null : answer ? answer.ok && running !== false : running === false ? false : null;
    return { project, measured, check: { up, since: null, detail: answer?.detail ?? '', ms: null, service, live: true } };
  }

  /** @returns {Promise<ServerView>} */
  async function serverView() {
    const [project, measured, live] = await Promise.all([readProject(paths, SERVER_NAME, now()), readServerMeasured(paths), host(paths)]);
    const fresh = measured && isFresh(measured, now()) ? measured : null;
    return {
      project,
      measured,
      host: {
        ...live,
        disk: fresh?.disk ?? live.disk,
        memory: fresh?.memory ?? live.memory,
        rebootPending: fresh?.rebootNeeded ?? live.rebootPending,
      },
    };
  }

  /** @param {Context} context @param {number} status @param {string} title @param {string} text @param {string} [back] */
  const refuse = ({ response, frame }, status, title, text, back) => send(response, status, messagePage(frame, title, text, back));

  /** @param {Context} context */
  async function overview({ response, frame }) {
    const names = await readSites(paths);
    const [server, views] = await Promise.all([serverView(), Promise.all(names.map(view))]);
    send(response, 200, overviewPage(frame, { server, views, now: now() }));
  }

  /**
   * The end of the logs a project's page shows by itself.
   * @param {ProjectStatus} project @param {boolean} [isDown]
   */
  async function tails(project, isDown = false) {
    const failure = lastFailure(project);
    const file = project.running?.start ? await runningLog(paths, project.name, project.running.start) : null;
    const service = isDown ? await unitLog(run, defaultUnit(project.name), TAIL, 'cat') : null;
    return {
      serviceLog: service?.ok ? { text: service.stdout.trimEnd(), cut: true } : null,
      failureLog: failure?.log ? await deployLog(paths, project.name, failure.log, TAIL) : null,
      running: file ? { file, log: await deployLog(paths, project.name, file, TAIL) } : null,
    };
  }

  /** @param {Context} context @param {string} name */
  async function project({ response, frame }, name) {
    if (name === SERVER_NAME) {
      const server = await serverView();
      return send(response, 200, serverPage(frame, { server, sitesUp: await readSitesUp(paths), ...await tails(server.project), now: now() }));
    }
    const shown = await view(name);
    send(response, 200, projectPage(frame, {
      view: shown, choices: rollbackChoices(shown.project), ...await tails(shown.project, shown.check.up === false), now: now(),
    }));
  }

  /** @param {Context} context @param {string} name */
  async function logs(context, name) {
    const query = context.url.searchParams;
    const status = await readProject(paths, name, now());
    const main = defaultUnit(name);
    const units = status.units.includes(main) ? status.units : [main, ...status.units];
    const unit = query.get('unit') ?? main;
    const linesText = query.get('lines') ?? String(LOG_SIZES[0]);
    // Checked against the project's own units and the three sizes before journalctl runs (A18).
    if (!units.includes(unit)) {
      return refuse(context, 400, 'Not one of its units', `${unit} isn't one of ${inText(name)}'s units.`, projectUrl(name));
    }
    const lines = LOG_SIZES.find((size) => String(size) === linesText);
    if (!lines) return refuse(context, 400, 'Not a log size', `Lines must be ${LOG_SIZES.join(', ')}.`, projectUrl(name));
    const result = await unitLog(run, unit, lines);
    send(context.response, 200, logsPage(context.frame, { project: status, unit, units, lines, result }));
  }

  /** @param {Context} context @param {string} name */
  async function deployLogRoute(context, name) {
    const status = await readProject(paths, name, now());
    const file = context.url.searchParams.get('log') ?? '';
    // Only a file the history names, whose name was checked when it was read (formats.md §2).
    const entry = file ? status.history.find(({ log }) => log === file) : undefined;
    if (!entry) return refuse(context, 404, 'No such log', `The history of ${inText(name)} has no such log.`, projectUrl(name));
    const log = await deployLog(paths, name, entry.log);
    send(context.response, 200, deployLogPage(context.frame, { project: status, entry, log, now: now() }));
  }

  /** @param {Context} context @param {string} name */
  const notAnAction = (context, name) => refuse(context, 400, 'Not an action',
    `That isn't an action ${inText(name)} has, or the commit isn't in its rollback list.`, projectUrl(name));

  /** A25. @param {Context} context @param {string} name @param {{ action: Action, value: string | null }} asked */
  function mustCheck(context, name, { action, value }) {
    // Unless this is known to be a staging server, it is treated as a production one.
    if (!RISKY.includes(action) && context.frame.environment === 'staging') return false;
    return access.mustCheck(context, confirmUrl(name, action, value ?? undefined));
  }

  /** @param {Context} context @param {string} name */
  async function confirm(context, name) {
    const query = context.url.searchParams;
    const status = await readProject(paths, name, now());
    let value = query.get('value');
    if (query.get('action') === 'set' && value === null) {
      // From the form on the project's page: a field for each setting, of which the changed ones count.
      value = status.settings.filter((setting) => query.get(setting.name) && query.get(setting.name) !== setting.value)
        .map((setting) => `${setting.name}=${query.get(setting.name)}`).join(' ');
      if (!value) return refuse(context, 400, 'Nothing to change', 'Those are the settings it has now.', projectUrl(name));
    }
    if (query.get('action') === 'default-site' && value === (status.snapshot?.defaultSite ?? NO_SITE)) {
      return refuse(context, 400, 'Nothing to change', 'That is the default site now.', projectUrl(name));
    }
    const asked = checkAction(status, query.get('action'), value, await readSitesUp(paths));
    if (!asked) return notAnAction(context, name);
    if (mustCheck(context, name, asked)) return;
    send(context.response, 200, confirmPage(context.frame, { project: status, ...asked, now: now() }));
  }

  /** @param {Context} context @param {string} name */
  async function action(context, name) {
    const body = await readBody(context.request, MAX_FORM);
    if (body === null) return refuse(context, 413, 'Too big', 'That request is too big.', projectUrl(name));
    const form = new URLSearchParams(body);
    const status = await readProject(paths, name, now());
    const asked = checkAction(status, form.get('action'), form.get('value'), await readSitesUp(paths));
    if (!asked) return notAnAction(context, name);
    if (mustCheck(context, name, asked)) return;
    // A12: one request per project at a time.
    if (status.running) {
      return refuse(context, 409, 'Already running', `${status.running.action === 'updates' ? 'An install of the security updates' : `A ${(NAMES[status.running.action] ?? status.running.action).toLowerCase()} of ${inText(name)}`} is running. Try again when it has finished.`, projectUrl(name));
    }
    if (!(await writeRequest(paths, name, requestContent(asked.action, asked.value)))) {
      return refuse(context, 409, 'Already queued', `A request for ${inText(name)} is already queued.`, projectUrl(name));
    }
    redirect(context.response, projectUrl(name));
  }

  /** @param {Context} context */
  async function projectRoutes(context) {
    const { request, url } = context;
    const match = /^\/project\/([^/]+)(\/[a-z-]+)?$/.exec(url.pathname);
    // A12: the name is checked before it reaches a path or a command.
    let raw = '';
    try {
      raw = decodeURIComponent(match?.[1] ?? '');
    } catch {
      raw = '';
    }
    const name = match ? await knownName(paths, raw) : null;
    if (!match || !name) {
      request.resume();
      return refuse(context, 404, match ? 'No such project' : 'Not found', match ? 'That isn\'t a project on this server.' : 'There is no such page.');
    }
    const isPost = request.method === 'POST';
    if ((match[2] === '/action') !== isPost) {
      request.resume();
      return send(context.response, 405, messagePage(context.frame, 'Not allowed', 'Actions are posted from their confirm page.', projectUrl(name)), { Allow: isPost ? 'GET, HEAD' : 'POST' });
    }
    switch (match[2] ?? '') {
      case '': return project(context, name);
      case '/logs': return logs(context, name);
      case '/deploy-log': return deployLogRoute(context, name);
      case '/confirm': return confirm(context, name);
      case '/action': return action(context, name);
      default: return refuse(context, 404, 'Not found', 'There is no such page.');
    }
  }

  /** @param {Request} request @param {Response} response */
  async function route(request, response) {
    const hostName = request.headers.host ?? '';
    // A15: every request, before anything else. Nothing about the server is said to whoever fails it.
    if (!web && !TUNNEL_HOST.test(hostName)) {
      request.resume();
      return send(response, 403, messagePage(NO_FRAME, 'Refused', 'Open the admin page as http://localhost through the SSH tunnel.'));
    }
    const snapshot = await readSnapshot(paths, SERVER_NAME);
    const webOrigin = options.webOrigin ?? (snapshot?.domain ? `https://admin.${snapshot.domain}` : null);
    if (web && (!webOrigin || snapshot?.adminAccess === 'ssh' || hostName !== new URL(webOrigin).host)) {
      request.resume();
      return send(response, 403, messagePage(NO_FRAME, 'Refused', 'There is nothing here.'));
    }
    const method = request.method ?? '';
    if (!['GET', 'HEAD', 'POST'].includes(method)) {
      request.resume();
      return send(response, 405, messagePage(NO_FRAME, 'Not allowed', 'This page only answers GET, and POST from its own forms.'), { Allow: 'GET, HEAD, POST' });
    }
    if (method === 'POST' && !isFrom(request, web ? String(webOrigin) : `http://${hostName}`)) {
      request.resume();
      return send(response, 403, messagePage(NO_FRAME, 'Refused', 'An action needs an Origin header matching the page it came from.'));
    }
    if (!URL.canParse(request.url ?? '', 'http://this.invalid')) {
      request.resume();
      return send(response, 400, messagePage(NO_FRAME, 'Not an address', 'There is no such page.'));
    }
    const url = new URL(request.url ?? '', 'http://this.invalid');
    const file = method === 'POST' ? undefined : FILES[/** @type {keyof typeof FILES} */ (url.pathname)];
    if (file && (web || url.pathname !== '/js/Passkeys.js')) {
      return send(response, 200, await readFile(file.path), { 'Content-Type': file.type });
    }

    const session = web ? await access.find(request) : null;
    /** @type {Context} */
    const context = {
      request, response, url, session, origin: webOrigin, webOn: snapshot?.adminAccess !== 'ssh',
      frame: { environment: snapshot?.environment ?? null, domain: snapshot?.domain ?? null, web, signedIn: !web || session !== null },
    };
    if (web && await access.open(context)) return;
    if (web && !session) {
      // The same answer whatever was asked for, so nobody learns which projects there are.
      request.resume();
      if (method !== 'POST') return redirect(response, `/sign-in?next=${encodeURIComponent(url.pathname + url.search)}`);
      if (url.pathname.startsWith('/check')) return sendJson(response, 401, { error: 'You are signed out. Reload the page and sign in.' });
      return refuse(context, 401, 'Signed out', 'You are signed out, so nothing was done. Sign in and try again.');
    }
    if (await access.pages(context)) return;
    if (url.pathname === '/' && method !== 'POST') return overview(context);
    return projectRoutes(context);
  }

  return async (request, response) => {
    try {
      await route(request, response);
    } catch (error) {
      if (request.destroyed && !request.complete) return void response.destroy();
      console.error(error);
      if (!response.headersSent) {
        send(response, 500, messagePage(NO_FRAME, 'Something went wrong', 'The admin page hit an error; its log has the details.'));
      } else {
        response.end();
      }
    }
  };
}
