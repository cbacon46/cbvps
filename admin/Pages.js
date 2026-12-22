// @ts-check
// The pages (admin.md §2), as server-rendered HTML with no script and no inline style (A14). Every value goes through
// `html`, which escapes it (A15).
import { html, SafeHtml } from './Html.js';
import { SERVER_NAME } from './Paths.js';
import { entryNumber } from './Status.js';

/**
 * @typedef {import('./Status.js').ProjectStatus} ProjectStatus
 * @typedef {import('./Status.js').HistoryEntry} HistoryEntry
 * @typedef {import('./Status.js').RollbackChoice} RollbackChoice
 * @typedef {import('./System.js').ServiceState} ServiceState
 * @typedef {import('./System.js').Health} Health
 * @typedef {import('./System.js').HostNumbers} HostNumbers
 * @typedef {import('./System.js').RunResult} RunResult
 * @typedef {{ project: ProjectStatus, service: ServiceState | null, health: Health | null, site: string | null }} ProjectView
 * @typedef {'redeploy' | 'restart' | 'rollback' | 'deploy'} Action
 */

/** Seconds between reloads while a request is queued or running (A14). */
export const REFRESH_SECONDS = 5;
/** The log sizes (A18). */
export const LOG_SIZES = [100, 500, 2000];
/** What each project step does, for the confirm pages (A16, host.md §4). */
const STEPS = [
  'the backup hook',
  'the checkout',
  'the install hook',
  'the test hook',
  'the migrate hook',
  "installing the project's files",
];

// ---- Formatting ----------------------------------------------------------------------------------------------------

/** @param {string | null | undefined} hash */
const short = (hash) => (hash ? hash.slice(0, 7) : '');

/**
 * A time as `2026-12-19 10:05 UTC`, or the text as it came when it isn't one.
 * @param {string | number | null | undefined} value an ISO 8601 string or ms since the epoch
 */
export function formatTime(value) {
  if (value === null || value === undefined || value === '') return '';
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (Number.isNaN(ms)) return String(value);
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * @param {number} seconds
 */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  const days = Math.floor(s / 86400);
  return `${days} ${days === 1 ? 'day' : 'days'} ${Math.floor((s % 86400) / 3600)} h`;
}

/**
 * `5 min ago`, from a time and the clock.
 * @param {string | number | null | undefined} value
 * @param {number} now
 */
function ago(value, now) {
  if (value === null || value === undefined || value === '') return '';
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (Number.isNaN(ms)) return '';
  const seconds = (now - ms) / 1000;
  return seconds < 0 ? 'in the future' : `${formatDuration(seconds).replace(/ \d+ (s|min|h)$/, '')} ago`;
}

/**
 * A time with how long ago it was.
 * @param {string | number | null | undefined} value
 * @param {number} now
 */
function when(value, now) {
  const text = formatTime(value);
  if (!text) return html`<span class="muted">not known</span>`;
  const since = ago(value, now);
  return html`${text}${since ? html` <span class="muted">(${since})</span>` : ''}`;
}

/** @param {number} bytes */
function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}

/** @param {string} name @param {string} [rest] */
const projectUrl = (name, rest = '') => `/project/${name}${rest}`;

/**
 * @param {string} name
 * @param {string} unit
 * @param {number} [lines]
 */
const logsUrl = (name, unit, lines = LOG_SIZES[0]) =>
  projectUrl(name, `/logs?unit=${encodeURIComponent(unit)}&lines=${lines}`);

/** @param {string} name @param {HistoryEntry} entry @param {number} number which entry with that start (entryNumber) */
const deployLogUrl = (name, entry, number) =>
  projectUrl(name, `/deploy-log?at=${encodeURIComponent(entry.start)}&n=${number}`);

/**
 * What the page calls a project: its name, or `Server` for the server repo (A13).
 * @param {string} name
 */
const label = (name) => (name === SERVER_NAME ? 'Server' : name);

/**
 * The same inside a sentence.
 * @param {string} name
 */
export const inText = (name) => (name === SERVER_NAME ? 'the server' : name);

/** The unit whose log a project's page shows first (the contract: the main service, or the deploy for cbvps). */
export function defaultUnit(/** @type {string} */ name) {
  return name === SERVER_NAME ? 'cbvps-deploy.service' : `${name}.service`;
}

/**
 * A commit as `abc1234 subject`, with its subject where one is known.
 * @param {string | null} hash
 * @param {string | null | undefined} subject
 */
function commitText(hash, subject) {
  if (!hash) return html`<span class="muted">not known</span>`;
  return html`<code>${short(hash)}</code>${subject ? html` ${subject}` : ''}`;
}

// ---- The frame -----------------------------------------------------------------------------------------------------

/**
 * @param {object} page
 * @param {string} page.title
 * @param {SafeHtml} page.body
 * @param {boolean} [page.refresh] reload every few seconds (A14)
 * @param {SafeHtml | string} [page.crumbs]
 */
export function layout({ title, body, refresh = false, crumbs = '' }) {
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="robots" content="noindex, nofollow">${refresh ? html`
  <meta http-equiv="refresh" content="${REFRESH_SECONDS}">` : ''}
  <title>${title} · cbvps admin</title>
  <link rel="icon" href="/Favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/css/Admin.css">
</head>
<body>
  <main class="page">
    <nav class="crumbs"><a href="/">cbvps admin</a>${crumbs}</nav>
${body}
  </main>
</body>
</html>
`.text;
}

/** @param {string} name */
const projectCrumb = (name) => html` <span class="sep">/</span> <a href="${projectUrl(name)}">${label(name)}</a>`;

/**
 * A short page for a refusal or a problem.
 * @param {string} title
 * @param {string} text
 * @param {string} [back] a link back
 */
export function messagePage(title, text, back = '/') {
  return layout({
    title,
    body: html`    <h1>${title}</h1>
    <p>${text}</p>
    <p><a href="${back}">Back</a></p>`,
  });
}

// ---- What a project is doing ---------------------------------------------------------------------------------------

/**
 * The badges for a project's state: what it is doing, its service and health, and its markers.
 * @param {ProjectView} view
 */
function badges({ project, service, health }) {
  /** @type {SafeHtml[]} */
  const out = [];
  /** @param {string} kind @param {string} text */
  const badge = (kind, text) => out.push(html`<span class="badge badge-${kind}">${text}</span>`);
  if (project.running) badge('busy', `${project.running.action} running`);
  else if (project.queued) badge('busy', 'queued');
  if (!project.snapshot) {
    badge('muted', 'no status yet');
  } else if (project.isServer) {
    badge(project.snapshot.failed ? 'bad' : 'ok', project.snapshot.failed ? 'newest master failed' : 'deployed');
  } else if (project.snapshot.parked) {
    badge('muted', 'parked');
  } else if (project.snapshot.isStatic) {
    badge('ok', 'static');
  } else if (service && service.active === 'active') {
    if (health?.ok) badge('ok', 'up');
    else badge('bad', 'unhealthy');
  } else if (service) {
    badge('bad', service.active ? `down (${service.active})` : 'state not known');
  }
  if (!project.isServer && project.snapshot?.hold) badge('warn', 'on hold');
  if (!project.isServer && project.snapshot?.failed) badge('bad', 'failed');
  return out;
}

/**
 * @param {ServiceState | null} service
 * @param {number} now
 */
function serviceText(service, now) {
  if (!service) return html`<span class="muted">not known</span>`;
  if (service.error) return html`<span class="muted">systemd didn't answer: ${service.error}</span>`;
  if (service.load === 'not-found') return html`<span class="bad">not installed</span>`;
  const state = `${service.active}${service.sub ? ` (${service.sub})` : ''}`;
  const since = service.since !== null ? when(service.since, now) : service.sinceText;
  return html`<span class="${service.active === 'active' ? 'ok' : 'bad'}">${state}</span>${
    since ? html` since ${since}` : ''}`;
}

/** @param {ProjectView} view */
function healthText({ project, health }) {
  if (!project.snapshot || project.snapshot.port === null || project.snapshot.healthPath === null) {
    return html`<span class="muted">not known (no port or health path in the snapshot)</span>`;
  }
  const target = `127.0.0.1:${project.snapshot.port}${project.snapshot.healthPath}`;
  if (!health) return html`<span class="muted">not checked</span> <code>${target}</code>`;
  return health.ok
    ? html`<span class="ok">healthy</span> <code>${target}</code>`
    : html`<span class="bad">failing: ${health.detail}</span> <code>${target}</code>`;
}

/**
 * The queued or running state (A12), in place of the buttons.
 * @param {ProjectStatus} project
 * @param {number} now
 */
function busyText(project, now) {
  if (project.running) {
    const by = project.running.trigger ? ` by ${project.running.trigger}` : '';
    return html`<p class="busy"><strong>A ${project.running.action} is running</strong>, started${by} ${
      project.running.start ? when(project.running.start, now) : ''}. This page reloads every ${REFRESH_SECONDS} seconds until it finishes.</p>`;
  }
  if (project.queued) {
    return html`<p class="busy"><strong>A request is queued</strong>, waiting for the deploy lock. This page reloads every ${
      REFRESH_SECONDS} seconds until it finishes.</p>`;
  }
  return null;
}

/** @typedef {Array<[string, SafeHtml | string]>} Rows */

/**
 * Rows as a definition list.
 * @param {Rows} rows
 */
const factList = (rows) => html`<dl class="facts">${rows.map(([term, value]) => html`
      <dt>${term}</dt><dd>${value}</dd>`)}
    </dl>`;

/**
 * The facts for one project (A8).
 * @param {ProjectView} view
 * @param {number} now
 * @param {Rows} [hostRows] the server's numbers, shown after its site in the overview (A13)
 */
function facts(view, now, hostRows = []) {
  const { project } = view;
  const snapshot = project.snapshot;
  /** @type {Rows} */
  const rows = [];
  if (view.site) rows.push(['Site', html`<a href="https://${view.site}/">${view.site}</a>`]);
  rows.push(...hostRows);
  if (project.isServer) {
    rows.push(['Deploy timer', serviceText(view.service, now)]);
  } else if (snapshot?.parked) {
    rows.push(['Parked', html`<span class="warn">since ${when(snapshot.parked, now)}: its service, timers, cron files and Caddy site are off the server, and the timer leaves it alone, until it is deployed again</span>`]);
  } else if (snapshot?.isStatic) {
    rows.push(['Service', html`<span class="muted">none: a static project, whose files Caddy serves</span>`]);
  } else {
    rows.push(['Service', serviceText(view.service, now)]);
    rows.push(['Health', healthText(view)]);
  }
  if (!snapshot) {
    rows.push(['Status', html`<span class="muted">The engine hasn't written a status for ${inText(project.name)} yet. It does on its next pass, once the repo is cloned.</span>`]);
  } else {
    rows.push(['Commit', html`${commitText(snapshot.commit, snapshot.subject)}${
      snapshot.commitDate ? html` <span class="muted">${formatTime(snapshot.commitDate)}</span>` : ''}`]);
    rows.push(['Branch', html`${snapshot.branch ?? html`<span class="muted">not known</span>`}${
      snapshot.waiting !== null
        ? html` <span class="${snapshot.waiting > 0 ? 'warn' : 'muted'}">· ${snapshot.waiting} ${
          snapshot.waiting === 1 ? 'commit' : 'commits'} waiting</span>`
        : ''}`]);
    if (!project.isServer) {
      rows.push(['Hold', snapshot.hold
        ? html`<span class="warn">on hold at <code>${short(snapshot.hold)}</code>: automatic deploys are off until a fetch and deploy</span>`
        : html`<span class="muted">none</span>`]);
    }
    rows.push(['Failed', snapshot.failed
      ? html`<span class="bad"><code>${short(snapshot.failed)}</code> failed; the timer won't try it again until the branch moves</span>`
      : html`<span class="muted">none</span>`]);
    rows.push(['Status written', when(snapshot.updated, now)]);
  }
  return factList(rows);
}

/**
 * One history line, as text: `deploy ok`, `rollback failed at test`.
 * @param {HistoryEntry} entry
 */
function resultText(entry) {
  if (entry.result === 'ok') return html`<span class="ok">ok</span>`;
  return html`<span class="bad">failed${entry.step ? ` at ${entry.step}` : ''}</span>`;
}

/** @param {HistoryEntry} entry */
function commitsMoved(entry) {
  if (entry.from === entry.to || !entry.from) return html`<code>${short(entry.to)}</code>`;
  return html`<code>${short(entry.from)}</code> → <code>${short(entry.to)}</code>`;
}

// ---- The overview (GET /) ------------------------------------------------------------------------------------------

/**
 * The server's own numbers (A8).
 * @param {HostNumbers} host
 * @param {number} now
 * @returns {Rows}
 */
function hostFacts(host, now) {
  /** @param {{ total: number, free: number } | null} numbers */
  const used = (numbers) => {
    if (!numbers || numbers.total <= 0) return html`<span class="muted">not known</span>`;
    const usedBytes = numbers.total - numbers.free;
    const percent = Math.round((usedBytes / numbers.total) * 100);
    return html`<span class="${percent >= 90 ? 'bad' : percent >= 75 ? 'warn' : ''}">${formatBytes(usedBytes)} of ${
      formatBytes(numbers.total)} used (${percent}%)</span>`;
  };
  return [
    ['Disk', used(host.disk)],
    ['Memory', used(host.memory)],
    ['Load', host.load ? host.load.map((value) => value.toFixed(2)).join(' · ') : html`<span class="muted">not known</span>`],
    ['Up', host.uptime !== null ? formatDuration(host.uptime) : html`<span class="muted">not known</span>`],
    ['Reboot', host.rebootPending === null
      ? html`<span class="muted">not known</span>`
      : host.rebootPending ? html`<span class="warn">pending</span>` : html`<span class="muted">not needed</span>`],
    ['Deploy timer last ran', host.timerLastRun !== null ? when(host.timerLastRun, now) : html`<span class="muted">${host.timerText}</span>`],
  ];
}

/**
 * One project's card, or the server's, which has the host's numbers too (A13).
 * @param {ProjectView} view
 * @param {number} now
 * @param {HostNumbers} host
 */
function projectCard(view, now, host) {
  const { project } = view;
  const last = project.history[0];
  return html`
    <section class="card">
      <div class="card-head">
        <h2><a href="${projectUrl(project.name)}">${label(project.name)}</a></h2>
        <div class="badges">${badges(view)}</div>
      </div>
      ${busyText(project, now)}
      ${facts(view, now, project.isServer ? hostFacts(host, now) : [])}
      <p class="last">Last: ${last
        ? html`${last.action} ${resultText(last)} ${commitsMoved(last)} by ${last.trigger}, ${when(last.start, now)}`
        : html`<span class="muted">no history yet</span>`}</p>
      <p class="links"><a href="${projectUrl(project.name)}">Details and actions</a> · <a href="${
        logsUrl(project.name, defaultUnit(project.name))}">Logs</a></p>
    </section>`;
}

/**
 * @param {{ host: HostNumbers, views: ProjectView[], now: number }} data the server repo first, then the projects
 */
export function overviewPage({ host, views, now }) {
  const busy = views.some(({ project }) => project.running || project.queued);
  return layout({
    title: 'Overview',
    refresh: busy,
    body: html`${views.map((view) => projectCard(view, now, host))}`,
  });
}

// ---- A project's page (GET /project/<name>) ------------------------------------------------------------------------

/**
 * @param {ProjectStatus} project
 * @param {number} now
 */
function historyTable(project, now) {
  if (project.history.length === 0) return html`<p class="muted">No history yet.</p>`;
  return html`<div class="scroll"><table class="history">
        <thead><tr><th>Started</th><th>By</th><th>Action</th><th>Commits</th><th>Result</th><th>Took</th><th>Log</th></tr></thead>
        <tbody>${project.history.map((entry, index) => html`
          <tr>
            <td>${when(entry.start, now)}</td>
            <td>${entry.trigger}</td>
            <td>${entry.action}</td>
            <td>${commitsMoved(entry)}</td>
            <td>${resultText(entry)}</td>
            <td>${formatDuration(entry.seconds)}</td>
            <td>${entry.trigger === 'hand'
              ? html`<span class="muted">by hand: printed to its terminal, not the journal</span>`
              : html`<a href="${deployLogUrl(project.name, entry, entryNumber(project.history, index))}">Deploy log</a>`}</td>
          </tr>`)}
        </tbody>
      </table></div>`;
}

/**
 * The buttons (A9), or the queued or running state (A12).
 * @param {ProjectStatus} project
 * @param {number} now
 */
function actionsSection(project, now) {
  const busy = busyText(project, now);
  const confirm = (/** @type {Action} */ action) => projectUrl(project.name, `/confirm?action=${action}`);
  // No restart for a static or parked project: neither has a service running.
  const noService = project.snapshot?.isStatic || project.snapshot?.parked;
  const buttons = project.isServer
    ? html`<a class="button" href="${confirm('deploy')}">Fetch and deploy</a>`
    : html`<a class="button" href="${confirm('deploy')}">Fetch and deploy</a> <a class="button" href="${confirm('redeploy')}">Redeploy current commit</a>${noService ? '' : html` <a class="button" href="${confirm('restart')}">Restart</a>`}`;
  return html`<section class="card">
      <h2>Actions</h2>
      ${busy ?? html`<p class="buttons">${buttons}</p>
      <p class="muted">${project.isServer
        ? 'Fetches and deploys the newest master, then the projects as the timer does. No rollback: revert on master.'
        : 'Fetch and deploy gets the newest commit of the branch from GitHub; redeploying stays on the commit it is on. Each goes through a page saying what will run. Roll back from the list below.'}</p>`}
    </section>`;
}

/**
 * The rollback list (A17): the history's commits, then the branch's.
 * @param {ProjectStatus} project
 * @param {RollbackChoice[]} choices
 * @param {boolean} busy no links while a request is queued or running
 */
function rollbackSection(project, choices, busy) {
  if (project.isServer) return '';
  /** @param {'history' | 'branch'} source */
  const list = (source) => {
    const items = choices.filter((choice) => choice.source === source);
    if (items.length === 0) return html`<p class="muted">None.</p>`;
    return html`<ul class="commits">${items.map((choice) => html`
          <li>${commitText(choice.hash, choice.subject ?? '')}${choice.subject === null
            ? html` <span class="muted">(subject not in the last 20 commits)</span>` : ''}
            <span class="muted">${choice.note} ${formatTime(choice.at)}</span>${
            choice.hash === project.snapshot?.commit ? html` <span class="badge badge-muted">deployed now</span>` : ''}${
            busy ? '' : html` <a href="${projectUrl(project.name, `/confirm?action=rollback&commit=${choice.hash}`)}">Roll back to this</a>`}</li>`)}
        </ul>`;
  };
  return html`<section class="card">
      <h2>Roll back</h2>
      <p class="muted">A rollback holds automatic deploys of ${project.name} at that commit until a fetch and deploy.</p>
      <h3>From the history</h3>
      ${list('history')}
      <h3>The branch's last commits${project.snapshot?.branch ? html` (${project.snapshot.branch})` : ''}</h3>
      ${list('branch')}
    </section>`;
}

/** @param {ProjectStatus} project */
function unitsSection(project) {
  const units = project.units.length > 0 ? project.units : [defaultUnit(project.name)];
  return html`<section class="card">
      <h2>Units and logs</h2>
      <ul class="units">${units.map((unit) => html`
        <li><code>${unit}</code> <a href="${logsUrl(project.name, unit)}">Log</a></li>`)}
      </ul>${project.units.length === 0 ? html`
      <p class="muted">The engine hasn't listed this project's units yet.</p>` : ''}
    </section>`;
}

/**
 * @param {{ view: ProjectView, choices: RollbackChoice[], now: number }} data
 */
export function projectPage({ view, choices, now }) {
  const { project } = view;
  const busy = Boolean(project.running || project.queued);
  return layout({
    title: label(project.name),
    refresh: busy,
    crumbs: projectCrumb(project.name),
    body: html`    <header class="title">
      <h1>${label(project.name)}</h1>
      <div class="badges">${badges(view)}</div>
    </header>
    <section class="card">
      ${facts(view, now)}
    </section>
    ${actionsSection(project, now)}
    <section class="card">
      <h2>History</h2>
      ${historyTable(project, now)}
    </section>
    ${rollbackSection(project, choices, busy)}
    ${unitsSection(project)}`,
  });
}

// ---- Logs ----------------------------------------------------------------------------------------------------------

/**
 * @param {RunResult} result
 */
function logBlock(result) {
  if (!result.ok) return html`<p class="bad">journalctl failed: ${result.error}</p>`;
  const text = result.stdout.trimEnd();
  return text ? html`<pre class="log">${text}</pre>` : html`<p class="muted">No lines.</p>`;
}

/**
 * A18: one unit's last lines.
 * @param {{ project: ProjectStatus, unit: string, units: string[], lines: number, result: RunResult }} data
 */
export function logsPage({ project, unit, units, lines, result }) {
  return layout({
    title: `${unit} log`,
    crumbs: html`${projectCrumb(project.name)} <span class="sep">/</span> logs`,
    body: html`    <header class="title">
      <h1><code>${unit}</code></h1>
    </header>
    <p class="choices">Unit: ${units.map((other) => other === unit
      ? html`<strong>${other}</strong> `
      : html`<a href="${logsUrl(project.name, other, lines)}">${other}</a> `)}</p>
    <p class="choices">Lines: ${LOG_SIZES.map((size) => size === lines
      ? html`<strong>${size}</strong> `
      : html`<a href="${logsUrl(project.name, unit, size)}">${size}</a> `)}· <a href="${logsUrl(project.name, unit, lines)}">Refresh</a></p>
    ${logBlock(result)}`,
  });
}

/**
 * §3.4: the deploy journal for one history entry, or why there is none.
 * @param {{ project: ProjectStatus, entry: HistoryEntry, result: RunResult | null, now: number }} data
 */
export function deployLogPage({ project, entry, result, now }) {
  return layout({
    title: `${label(project.name)} ${entry.action} log`,
    crumbs: html`${projectCrumb(project.name)} <span class="sep">/</span> deploy log`,
    body: html`    <header class="title">
      <h1>${entry.action} ${resultText(entry)}</h1>
    </header>
    <p>${commitsMoved(entry)} by ${entry.trigger}, started ${when(entry.start, now)}, took ${formatDuration(entry.seconds)}.</p>
    ${result
      ? logBlock(result)
      : html`<p>This ran by hand (<code>deploy</code> in a terminal), so its output went to that terminal and isn't in the journal.</p>`}`,
  });
}

// ---- Confirm pages (A16) -------------------------------------------------------------------------------------------

/**
 * @param {object} data
 * @param {ProjectStatus} data.project
 * @param {Action} data.action
 * @param {RollbackChoice | null} data.choice for a rollback
 * @param {number} data.now
 */
export function confirmPage({ project, action, choice, now }) {
  const name = project.name;
  const snapshot = project.snapshot;
  const from = commitText(snapshot?.commit ?? null, snapshot?.subject);
  const newest = project.commits[0];
  const newestText = newest
    ? html`${commitText(newest.hash, newest.subject)}, the newest commit of <code>origin/${snapshot?.branch ?? 'BRANCH'}</code> when the status was written${
      snapshot?.updated ? html` (${formatTime(snapshot.updated)})` : ''}; if the branch has moved since, its newer head`
    : html`the newest commit of the branch, which the engine fetches first`;
  const sameCommit = newest && snapshot?.commit === newest.hash;
  // A redeploy stays on its commit, so it checks nothing out.
  const steps = STEPS.filter((step) => action !== 'redeploy' || step !== 'the checkout').join(', ');
  // What ends a deploy or a rollback: a static project has no service to restart (host.md H24).
  const ending = snapshot?.isStatic
    ? html`It runs ${steps}. ${name} is static, so nothing is restarted: Caddy serves the files as soon as they are checked out. A failure puts ${name} back on the commit it was on.`
    : html`It runs ${steps}, then restarts <code>${name}.service</code> and runs the health check. A failure before the restart puts ${name} back on the commit it was on and restarts nothing.`;
  /** @type {{ title: string, command: string, button: string, body: SafeHtml }} */
  let page;
  if (action === 'deploy' && project.isServer) {
    page = {
      title: `Fetch and deploy the server repo?`,
      command: 'deploy cbvps',
      button: 'Fetch and deploy the server repo',
      body: html`<dl class="facts">
        <dt>From</dt><dd>${from}</dd>
        <dt>To</dt><dd>${newestText}</dd>
      </dl>
      <p>It fetches <code>master</code> and runs the repo's tests on a copy before installing anything. If they pass, it checks out the new commit and installs the server's files (<code>engine/files</code>), then deploys each project as the timer would. If the tests fail, nothing is installed and the commit is marked failed.</p>
      <p>There is no rollback for the server repo: to undo a change, revert it on <code>master</code>.</p>`,
    };
  } else if (action === 'restart') {
    page = {
      title: `Restart ${name}?`,
      command: `deploy ${name} --restart`,
      button: `Restart ${name}`,
      body: html`<p>It waits for the deploy lock, restarts <code>${name}.service</code> only (not the project's other units), and runs the health check. No hooks, no checkout, and the hold and failed markers stay as they are. ${name} stays on ${from}.</p>`,
    };
  } else if (action === 'rollback' && choice) {
    page = {
      title: `Roll ${name} back?`,
      command: `deploy ${name} ${choice.hash}`,
      button: `Roll back to ${short(choice.hash)}`,
      body: html`<dl class="facts">
        <dt>From</dt><dd>${from}</dd>
        <dt>To</dt><dd>${commitText(choice.hash, choice.subject)}</dd>
      </dl>
      <p>${ending}</p>${snapshot?.parked ? html`
      <p class="warn">${name} is parked: this installs its files again and brings it back.</p>` : ''}
      <p class="warn">It holds automatic deploys of ${name} at <code>${short(choice.hash)}</code> until a fetch and deploy.</p>`,
    };
  } else if (action === 'redeploy') {
    page = {
      title: `Redeploy ${name} on its current commit?`,
      command: `deploy ${name} --current`,
      button: `Redeploy ${short(snapshot?.commit) || name}`,
      body: html`<dl class="facts">
        <dt>Commit</dt><dd>${from}</dd>
      </dl>
      <p>It fetches nothing from GitHub and stays on the commit that is checked out when it runs. ${ending}</p>${snapshot?.parked ? html`
      <p class="warn">${name} is parked: this installs its files again and brings it back.</p>` : ''}${snapshot?.hold ? html`
      <p class="warn">The hold at <code>${short(snapshot.hold)}</code> stays: automatic deploys of ${name} are still off.</p>` : html`
      <p class="muted">There is no hold, so the timer still deploys the branch's next new commit.</p>`}`,
    };
  } else {
    page = {
      title: `Fetch and deploy ${name}?`,
      command: `deploy ${name}`,
      button: `Fetch and deploy ${name}`,
      body: html`<dl class="facts">
        <dt>From</dt><dd>${from}</dd>
        <dt>To</dt><dd>${newestText}</dd>
      </dl>${sameCommit ? html`
      <p class="muted">That is the commit already deployed: unless the branch has moved, the same steps run again on it.</p>` : ''}
      <p>It fetches <code>${snapshot?.branch ?? 'the branch'}</code> from GitHub first. ${ending}</p>${snapshot?.parked ? html`
      <p class="warn">${name} is parked: this installs its files again and brings it back.</p>` : ''}${
        snapshot?.hold ? html`
      <p class="warn">It releases the hold at <code>${short(snapshot.hold)}</code>: automatic deploys of ${name} start again.</p>` : ''}`,
    };
  }
  const busy = busyText(project, now);
  return layout({
    title: page.title,
    crumbs: projectCrumb(name),
    body: html`    <h1>${page.title}</h1>
    <section class="card">
      <p>This runs <code>${page.command}</code> as root, as it would in a terminal, recorded as started by <code>admin</code>. It waits for any deploy that is running.</p>
      ${page.body}
      ${busy ?? html`<form method="post" action="${projectUrl(name, '/action')}" class="buttons">
        <input type="hidden" name="action" value="${action}">${choice ? html`
        <input type="hidden" name="commit" value="${choice.hash}">` : ''}
        <button type="submit" class="button">${page.button}</button>
        <a href="${projectUrl(name)}">Cancel</a>
      </form>`}
    </section>`,
  });
}
