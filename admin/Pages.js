// @ts-check
// The pages that show things (admin.md §2): the overview, a project's page, the server's page, and logs. Server-
// rendered HTML; every value goes through `html`, which escapes it (A14).
import { html } from './Html.js';
import { NO_SITE, SERVER_NAME } from './Paths.js';
import { isDomainTaken } from './Status.js';
import { backLink, badge, factList, layout, REFRESH_SECONDS } from './Layout.js';
import { responseLine, uptimeBars } from './Charts.js';
import { uptimeOver } from './Monitor.js';
import {
  ago, commitText, confirmUrl, defaultUnit, deployLogUrl, formatBytes, formatDuration, formatMs, formatTime, formatUptime,
  hashText, inText, label, LOG_SIZES, logsUrl, plural, projectUrl, roughly, short,
} from './Format.js';
import {
  aftermath, badges, isBusy, lastFailure, NAMES, projectAttention, RUNNING, serverAttention, sortViews, standing, summary,
  updatesWaiting, usage, whyDown, worstFirst,
} from './State.js';

/**
 * @typedef {import('./Html.js').SafeHtml} SafeHtml
 * @typedef {import('./Layout.js').Frame} Frame
 * @typedef {import('./Status.js').ProjectStatus} ProjectStatus
 * @typedef {import('./Status.js').HistoryEntry} HistoryEntry
 * @typedef {import('./Status.js').RollbackChoice} RollbackChoice
 * @typedef {import('./State.js').ProjectView} ProjectView
 * @typedef {import('./State.js').ServerView} ServerView
 * @typedef {import('./State.js').Attention} Attention
 * @typedef {import('./System.js').RunResult} RunResult
 * @typedef {{ text: string, cut: boolean } | null} LogText
 */

/** How many rollback choices and outages are shown before the rest are folded away. */
const FEW = 5;

// ---- Pieces --------------------------------------------------------------------------------------------------------

/** @param {Attention[]} items */
const attentionList = (items) => html`<ul class="attention">${items.map((item) => html`
        <li class="is-${item.kind}">
          <span class="word">${item.word}</span>
          <span class="what"><a href="${item.href}">${item.title}</a>${item.text ? html` <span class="why">${item.text}</span>` : ''}</span>
        </li>`)}
      </ul>`;

/**
 * A number with what it is.
 * @param {string} name
 * @param {SafeHtml | string | null} value left out when null
 * @param {{ note?: SafeHtml | string | null, kind?: string, percent?: number }} [more]
 */
function stat(name, value, { note, kind = '', percent } = {}) {
  if (value === null) return '';
  return html`
        <div class="stat">
          <span class="stat-name">${name}</span>
          <span class="stat-value ${kind}">${value}</span>${percent !== undefined ? html`
          <svg class="meter ${kind}" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true"><rect class="meter-back" width="100" height="4"/><rect class="meter-fill" width="${Math.min(100, Math.max(0, percent))}" height="4"/></svg>` : ''}${note ? html`
          <span class="stat-note">${note}</span>` : ''}
        </div>`;
}

/** @param {number} percent */
const fullness = (percent) => (percent >= 90 ? 'bad' : percent >= 80 ? 'warn' : '');

/** @param {string} name @param {{ total: number, free: number } | null} space */
function spaceStat(name, space) {
  const used = usage(space);
  return used && stat(name, `${used.percent}%`, {
    percent: used.percent, kind: fullness(used.percent), note: `${formatBytes(used.used)} of ${formatBytes(used.total)}`,
  });
}

/** @param {HistoryEntry} entry */
function resultText(entry) {
  if (entry.result === 'ok') return html`<span class="ok">ok</span>`;
  return html`<span class="bad">failed${entry.step ? ` at ${entry.step}` : ''}</span>${
    entry.note === 'rolled-back' ? html`, <span class="warn">rolled back</span>` : entry.note === 'kept' ? html`, <span class="bad">still running</span>` : ''}`;
}

/** @param {HistoryEntry} entry @param {string | null} [repoUrl] */
function commitsMoved(entry, repoUrl) {
  if (!entry.to) return html`<span class="muted">not known</span>`;
  if (entry.from === entry.to || !entry.from) return hashText(entry.to, repoUrl);
  return html`${hashText(entry.from, repoUrl)} → ${hashText(entry.to, repoUrl)}`;
}

/** @type {Record<string, string>} */
const BY = { timer: 'the timer', hand: 'hand', admin: 'this page' };

/**
 * A log in a page.
 * @param {LogText} log
 * @param {string} [note] when lines are left out
 */
function logBlock(log, note = 'Earlier lines are left out.') {
  if (!log) return html`<p class="muted">The log can't be read: it may have been cleaned up.</p>`;
  if (!log.text) return html`<p class="muted">The log is empty.</p>`;
  return html`${log.cut && note ? html`<p class="muted small">${note}</p>` : ''}
      <pre class="log" tabindex="0">${log.text}</pre>`;
}

/**
 * The queued or running state (A12), in place of the buttons.
 * @param {ProjectStatus} project
 * @param {number} now
 * @param {{ file: string, log: LogText } | null} [running] the running deploy's log so far
 */
export function busyPanel(project, now, running = null) {
  if (project.running) {
    const { action, trigger, start } = project.running;
    return html`
    <section class="card panel is-busy" role="status">
      <h2><span class="spinner" aria-hidden="true"></span> ${RUNNING[action] ?? 'Working'}</h2>
      <p>Started${trigger ? ` by ${BY[trigger] ?? trigger}` : ''}${start ? html` ${ago(start, now)}` : ''}. This page reloads every ${REFRESH_SECONDS} seconds until it finishes.</p>${
        running?.log?.text ? logBlock(running.log, '') : ''}
    </section>`;
  }
  if (project.queued) {
    return html`
    <section class="card panel is-busy" role="status">
      <h2><span class="spinner" aria-hidden="true"></span> Queued</h2>
      <p>The request starts in a moment, or when the deploy that is running now has finished. This page reloads every ${REFRESH_SECONDS} seconds.</p>
    </section>`;
  }
  return null;
}

/**
 * What went wrong last, with the end of its log.
 * @param {ProjectStatus} project
 * @param {HistoryEntry} entry
 * @param {LogText} log
 * @param {number} now
 */
function failurePanel(project, entry, log, now) {
  const subject = project.commits.find((commit) => commit.hash === entry.to)?.subject;
  const repoUrl = project.snapshot?.repoUrl;
  const rolledBack = entry.note === 'rolled-back';
  return html`
    <section class="card panel ${rolledBack ? 'is-warn' : 'is-bad'}">
      <h2>${project.isServer ? 'Upgrade' : NAMES[entry.action] ?? 'Deploy'} failed${entry.step ? html` at <code>${entry.step}</code>` : ''}${rolledBack ? ' and was rolled back' : ''}</h2>
      <p>${commitText(entry.to, subject, repoUrl)} <span class="muted">· ${ago(entry.start, now)}, after ${formatDuration(entry.seconds)}</span></p>
      <p>${project.isServer ? 'The version from before is still installed.' : aftermath(entry, project.name)}${
        project.snapshot?.failed === entry.to ? ' The timer won\'t try this commit again: push a fix, or deploy it again here.' : ''}</p>${entry.log ? html`
      ${logBlock(log, 'The last lines of its log:')}
      <p><a href="${deployLogUrl(project.name, entry.log)}">The whole log</a></p>` : ''}
    </section>`;
}

/**
 * A project that is down: since when, why, and what its service said last.
 * @param {ProjectView} view
 * @param {LogText} log
 * @param {number} now
 */
function downPanel({ project, check }, log, now) {
  const why = whyDown(check);
  return html`
    <section class="card panel is-bad">
      <h2>Down${check.since !== null ? html` for ${roughly((now - check.since) / 1000)}` : ''}</h2>
      <p>${why[0].toUpperCase()}${why.slice(1)}.${check.since !== null ? html` <span class="muted">Since ${formatTime(check.since)}</span>` : ''}</p>${log?.text ? html`
      ${logBlock(log, 'The last lines of its service\'s log:')}
      <p><a href="${logsUrl(project.name, defaultUnit(project.name))}">More of the log</a></p>` : ''}
    </section>`;
}

/**
 * @param {ProjectStatus} project
 * @param {number} now
 */
function historySection(project, now) {
  const repoUrl = project.snapshot?.repoUrl;
  return html`
    <section class="card">
      <h2>History</h2>${project.history.length === 0 ? html`
      <p class="muted">Nothing has run yet.</p>` : html`
      <table class="stacks history">
        <thead><tr><th>When</th><th>What</th><th>Result</th><th>Commit</th><th>Took</th><th>By</th><th>Log</th></tr></thead>
        <tbody>${project.history.map((entry) => html`
          <tr>
            <td data-name="When">${ago(entry.start, now)} <span class="muted small">${formatTime(entry.start)}</span></td>
            <td data-name="What">${project.isServer && entry.action === 'deploy' ? 'Upgrade' : NAMES[entry.action] ?? entry.action}</td>
            <td data-name="Result">${resultText(entry)}</td>
            <td data-name="Commit">${commitsMoved(entry, repoUrl)}</td>
            <td data-name="Took">${formatDuration(entry.seconds)}</td>
            <td data-name="By">${BY[entry.trigger]}</td>
            <td data-name="Log">${entry.log ? html`<a href="${deployLogUrl(project.name, entry.log)}">Log</a>` : html`<span class="muted">not kept</span>`}</td>
          </tr>`)}
        </tbody>
      </table>`}
    </section>`;
}

/** @param {ProjectStatus} project */
function logsSection(project) {
  const units = project.units.length > 0 ? project.units : [defaultUnit(project.name)];
  return html`
    <section class="card">
      <h2>Logs</h2>
      <ul class="units">${units.map((unit) => html`
        <li><a href="${logsUrl(project.name, unit)}">${unit}</a></li>`)}
      </ul>
    </section>`;
}

/**
 * The commits that aren't deployed yet, with a link to see them on GitHub.
 * @param {ProjectStatus} project
 * @param {number} now
 */
function waitingList(project, now) {
  const { snapshot, commits } = project;
  if (!snapshot?.waiting) return '';
  const waiting = commits.slice(0, snapshot.waiting);
  const more = snapshot.waiting - waiting.length;
  const compare = snapshot.repoUrl && snapshot.commit && waiting[0]
    ? html` <a href="${snapshot.repoUrl}/compare/${snapshot.commit}...${waiting[0].hash}" rel="noreferrer">Compare on GitHub</a>` : '';
  return html`
      <h3>${plural(snapshot.waiting, 'commit')} waiting${compare}</h3>
      <ul class="commits">${waiting.map((commit) => html`
        <li>${hashText(commit.hash, snapshot.repoUrl)} <span>${commit.subject}</span> <span class="muted">${ago(commit.date, now)}</span></li>`)}${more > 0 ? html`
        <li class="muted">and ${more} more</li>` : ''}
      </ul>`;
}

/**
 * The switch (host.md H33), with what it does and how a hold differs.
 * @param {ProjectStatus} project
 * @param {boolean} busy
 */
function autoUpdate(project, busy) {
  const on = project.snapshot?.autoUpdate;
  const what = project.isServer ? 'New versions are installed' : 'New commits deploy';
  const wait = project.isServer ? 'New versions' : 'New commits';
  const held = on && project.snapshot?.hold;
  return html`
      <div class="switch">
        <div>
          <h3>Auto update is ${on === true ? html`<span class="ok">on</span>` : on === false ? html`<span class="warn">off</span>` : html`<span class="muted">not known</span>`}</h3>
          <p class="muted">${on === false
            ? html`${wait} wait here until someone deploys them. That stays so through deploys by hand${project.isServer ? '' : ', unlike a hold, which the next deploy releases'}.`
            : held ? 'It starts working again once the hold is released, by deploying the newest commit.'
            : html`${what} by themselves within a minute. Off, they wait here until you deploy them${project.isServer ? '' : '; unlike a hold, that lasts through deploys by hand'}.`}</p>
        </div>${busy ? '' : html`
        <a class="button button-quiet" href="${confirmUrl(project.name, 'auto-update', on ? 'off' : 'on')}">Turn ${on ? 'off' : 'on'}</a>`}
      </div>`;
}

// ---- The overview (GET /) ------------------------------------------------------------------------------------------

/**
 * One project in the overview's list.
 * @param {ProjectView} view
 * @param {number} now
 */
function projectRow(view, now) {
  const { project, check, measured } = view;
  const { snapshot } = project;
  const [state, ...others] = badges(view);
  const deployed = project.history.find((entry) => entry.result === 'ok' && entry.to === snapshot?.commit && !['restart', 'park', 'settings'].includes(entry.action));
  const uptime = snapshot?.parked || snapshot?.isStatic ? null : formatUptime(uptimeOver(measured, 30, now));
  const memory = check.service?.memory;
  const waiting = snapshot?.waiting ?? 0;
  const failedAlready = Boolean(snapshot?.failed) && snapshot?.failed === project.commits[0]?.hash;
  /** @type {Array<SafeHtml | string>} */
  const line = [];
  if (deployed) line.push(html`deployed ${ago(deployed.start, now)}`);
  if (waiting > 0) line.push(html`<strong class="busy">${waiting} waiting</strong>`);
  if (snapshot && !snapshot.parked && snapshot.autoUpdate !== null) line.push(`auto update ${snapshot.autoUpdate ? 'on' : 'off'}`);
  return html`
          <tr class="row row-${standing(view)}">
            <td class="cell-name">
              <a class="name" href="${projectUrl(project.name)}">${project.name}</a>
              ${badge(state)}${others.map((other) => html` ${badge(other)}`)}${snapshot?.site && snapshot.commit && !snapshot.parked ? html`
              <a class="site" href="https://${snapshot.site}/" rel="noreferrer">${snapshot.site}</a>` : ''}
            </td>
            <td class="cell-commit">${snapshot?.needs ? html`
              <span class="subject">${snapshot.needs}</span>` : snapshot?.commit ? html`
              <span class="subject">${commitText(snapshot.commit, snapshot.subject)}</span>` : html`
              <span class="subject muted">${snapshot ? 'Nothing deployed yet' : 'The engine hasn\'t got to it yet'}</span>`}
              <span class="line">${line.map((part, index) => html`${index > 0 ? ' · ' : ''}${part}`)}</span>
            </td>
            <td class="cell-number" data-name="Uptime">${uptime ?? ''}</td>
            <td class="cell-number" data-name="Response">${check.up && check.ms !== null ? formatMs(check.ms) : ''}</td>
            <td class="cell-number" data-name="Memory">${memory ? formatBytes(memory) : ''}</td>
            <td class="cell-action">${!isBusy(project) && waiting > 0 && !snapshot?.needs ? html`<a class="button button-small${failedAlready ? ' button-quiet' : ''}" href="${confirmUrl(project.name, 'deploy')}">${failedAlready ? 'Try again' : 'Deploy'}</a>` : ''}</td>
          </tr>`;
}

/** The server's numbers. @param {ServerView} server @param {number} now */
function serverStats({ project, host }, now) {
  const { snapshot, backup } = project;
  return html`<div class="stats">${spaceStat('Disk', host.disk)}${spaceStat('Memory', host.memory)}${
    stat('Load', host.load ? host.load[0].toFixed(2) : null, { note: 'last minute' })}${
    stat('Up for', host.uptime !== null ? roughly(host.uptime) : null)}${
    stat('cbvps', snapshot?.version ?? (snapshot?.commit ? short(snapshot.commit) : null), {
      note: snapshot?.latest ? html`<span class="busy">${snapshot.latest} is out</span>` : snapshot?.channel ?? null,
    })}${
    snapshot?.backups || backup ? stat('Last backup', backup ? ago(backup.at, now) : 'none yet', { kind: backup && !backup.ok ? 'bad' : '', note: backup && !backup.ok ? 'failed' : null }) : ''}
      </div>`;
}

/**
 * @param {Frame} frame
 * @param {{ server: ServerView, views: ProjectView[], now: number }} data
 */
export function overviewPage(frame, { server, views, now }) {
  const items = worstFirst([...serverAttention(server, now), ...views.flatMap((view) => projectAttention(view, now))]);
  const counts = summary(views);
  return layout(frame, {
    title: 'Overview',
    here: 'overview',
    refresh: views.some(({ project }) => isBusy(project)) || isBusy(server.project),
    body: html`    <h1 class="summary">${counts.length > 0
      ? counts.map(({ kind, text }, index) => html`${index > 0 ? html`<span class="muted">, </span>` : ''}<span class="is-${kind}">${text}</span>`)
      : 'No projects yet'}</h1>${items.length > 0 ? html`
    <section class="card card-attention">
      <h2>Needs attention</h2>
      ${attentionList(items)}
    </section>` : ''}
    <section class="card card-list">
      <h2 class="hidden">Projects</h2>${views.length === 0 ? html`
      <p class="empty">Add the first one on the server: <code>sudo add-site &lt;name&gt; &lt;git-url&gt;</code></p>` : html`
      <table class="projects">
        <thead><tr><th>Project</th><th>Deployed</th><th class="cell-number">Uptime <span class="small">30 days</span></th><th class="cell-number">Response</th><th class="cell-number">Memory</th><th></th></tr></thead>
        <tbody>${sortViews(views).map((view) => projectRow(view, now))}
        </tbody>
      </table>`}
    </section>
    <section class="card">
      <div class="card-head"><h2>Server${isBusy(server.project) ? html` ${badge({ kind: 'busy', text: server.project.running ? server.project.running.action === 'updates' ? RUNNING.updates : 'Upgrading' : 'Queued' })}` : ''}</h2> <a href="${projectUrl(SERVER_NAME)}">Versions, backups and settings</a></div>
      ${serverStats(server, now)}
    </section>`,
  });
}

// ---- A project's page (GET /project/<name>) ------------------------------------------------------------------------

/** @param {ProjectView} view @param {number} now */
function projectStats({ project, check, measured }, now) {
  const { snapshot } = project;
  const watched = !snapshot?.isStatic && !snapshot?.parked;
  const month = uptimeOver(measured, 30, now);
  const { service } = check;
  const days = measured?.certificate?.expires ? Math.floor((measured.certificate.expires - now) / 86400000) : null;
  const tiles = [
    watched ? stat('Uptime', formatUptime(month), { note: '30 days', kind: month && month.ok / month.checks < 0.99 ? 'warn' : '' }) : '',
    watched && check.up ? stat('Response', check.ms === null ? null : formatMs(check.ms), { note: 'last check' }) : '',
    watched && service?.memory ? stat('Memory', formatBytes(service.memory)) : '',
    watched && check.up && service && service.cpu !== null ? stat('CPU', `${Math.round(service.cpu * 100)}%`, { note: 'of one core' }) : '',
    watched && service?.restarts ? stat('Restarts', String(service.restarts), { note: service.since ? html`last ${ago(service.since, now)}` : null, kind: 'warn' }) : '',
    stat('On disk', snapshot?.disk ? formatBytes(snapshot.disk) : null),
    days !== null && !snapshot?.parked ? stat('Certificate', plural(Math.max(0, days), 'day'), { note: 'left', kind: days < 14 ? 'bad' : '' }) : '',
  ].filter((tile) => tile);
  return tiles.length > 0 ? html`
    <section class="card"><h2 class="hidden">Numbers</h2><div class="stats">${tiles}
    </div></section>` : '';
}

/** What is deployed, what waits, and the buttons (A9). @param {ProjectStatus} project @param {number} now */
function deploySection(project, now) {
  const { name, snapshot } = project;
  if (!snapshot) {
    return html`
    <section class="card">
      <h2>Nothing is known about ${name} yet</h2>
      <p>The engine writes its status on its next pass, within a minute of the project being added.</p>
    </section>`;
  }
  const busy = isBusy(project);
  const { waiting } = snapshot;
  // The one thing to do next stands out; the rest are there.
  const next = Boolean(waiting) || !snapshot.commit || Boolean(snapshot.hold) || Boolean(snapshot.parked);
  /** @param {import('./Requests.js').Action} action @param {string} text @param {boolean} [first] */
  const button = (action, text, first = false) => html`
        <a class="button${first ? '' : ' button-quiet'}" href="${confirmUrl(name, action)}">${text}</a>`;
  return html`
    <section class="card">
      <h2>${snapshot.commit ? 'Deployed' : 'Not deployed yet'}</h2>${snapshot.commit ? html`
      <p class="deployed">${commitText(snapshot.commit, snapshot.subject, snapshot.repoUrl)}</p>` : ''}
      <p class="muted">${snapshot.branch ? html`Follows <code>${snapshot.branch}</code>` : ''}${
        snapshot.commit && snapshot.commitDate ? html`${snapshot.branch ? ' · ' : ''}committed ${ago(snapshot.commitDate, now)}` : ''}${
        snapshot.commit && waiting === 0 ? ' · nothing newer' : ''}</p>${snapshot.needs ? html`
      <p class="warn">It can't be deployed: ${snapshot.needs}</p>` : ''}${snapshot.parked ? html`
      <p class="warn">Parked ${ago(snapshot.parked, now)}: its service, jobs and site are off the server. Its data is kept, and a deploy brings it back.</p>` : ''}${snapshot.hold ? html`
      <p class="warn">On hold at <code>${short(snapshot.hold)}</code> since a rollback: nothing deploys by itself until you deploy the newest commit.</p>` : ''}${waitingList(project, now)}${busy ? '' : html`
      <p class="buttons">${button('deploy', snapshot.parked ? 'Bring it back' : waiting ? `Deploy ${plural(waiting, 'commit')}` : 'Deploy', next)}${
        snapshot.commit ? button('redeploy', 'Redeploy') : ''}${
        snapshot.commit && !snapshot.isStatic && !snapshot.parked ? button('restart', 'Restart') : ''}
      </p>`}${autoUpdate(project, busy)}
    </section>`;
}

/** @param {ProjectView} view @param {number} now */
function uptimeSection({ project, check, measured }, now) {
  const { snapshot } = project;
  if (!measured || !snapshot || snapshot.isStatic || snapshot.parked) return '';
  if (measured.days.length === 0 && measured.recent.length === 0) return '';
  /** @param {import('./Monitor.js').Outage} outage */
  const line = (outage) => html`
        <li><span>${formatTime(outage.start)}</span> <span>${outage.end === null
          ? html`<strong class="bad">still down</strong>, ${formatDuration((now - outage.start) / 1000)} so far`
          : formatDuration((outage.end - outage.start) / 1000)}</span> <span class="muted">${outage.detail}</span></li>`;
  const { outages } = measured;
  const spans = /** @type {Array<[string, number]>} */ ([['Today', 1], ['7 days', 7], ['30 days', 30], ['90 days', 90]])
    .map(([name, count]) => ({ name, text: formatUptime(uptimeOver(measured, count, now)) })).filter(({ text }) => text);
  return html`
    <section class="card">
      <div class="card-head"><h2>Uptime</h2>${check.up && check.since !== null ? html` <span class="muted">up since ${formatTime(check.since)}</span>` : ''}</div>
      ${uptimeBars(measured, now)}
      <p class="spans">${spans.map(({ name, text }) => html`<span><span class="muted">${name}</span> ${text}</span> `)}</p>
      <h3>Response time</h3>
      ${responseLine(measured, now) || html`<p class="muted">Not enough checks yet.</p>`}
      <h3>${outages.length > 0 ? 'Outages' : 'No outages recorded'}</h3>${outages.length > 0 ? html`
      <ul class="outages">${outages.slice(0, FEW).map(line)}
      </ul>${outages.length > FEW ? html`
      <details><summary>${outages.length - FEW} more</summary><ul class="outages">${outages.slice(FEW).map(line)}
      </ul></details>` : ''}` : ''}
    </section>`;
}

/**
 * By name, without values, but for those with choices (A11): those say which one it is, and can be changed.
 * @param {ProjectStatus} project
 */
function settingsSection(project) {
  if (project.settings.length === 0) return '';
  /** @type {Record<string, [string, string]>} */
  const words = { set: ['ok', 'set'], empty: ['muted', 'empty'], missing: ['warn', 'missing'], default: ['muted', 'default'] };
  const order = ['missing', 'empty', 'set', 'default'];
  /** @param {import('./Status.js').Setting} setting */
  const word = ({ state }) => html`<span class="${words[state][0]}">${words[state][1]}</span>`;
  const withChoices = project.settings.filter(({ choices }) => choices.length > 0);
  const canChange = Boolean(project.snapshot?.commit) && !project.snapshot?.parked && !isBusy(project);
  const settings = project.settings.filter(({ choices }) => choices.length === 0).sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
  return html`
    <section class="card" id="settings">
      <h2>Settings</h2>${withChoices.length > 0 ? html`
      <form method="get" action="${projectUrl(project.name, '/confirm')}" class="choices-form">
        <input type="hidden" name="action" value="set">
        <ul class="settings">${withChoices.map((setting) => html`
          <li><label for="set-${setting.name}"><code>${setting.name}</code></label> ${word(setting)} ${canChange ? html`<select id="set-${setting.name}" name="${setting.name}">${setting.value === null ? html`
            <option value="" selected>${setting.state === 'set' ? 'something else' : 'not set'}</option>` : ''}${setting.choices.map((choice) => html`
            <option value="${choice}"${choice === setting.value ? html` selected` : ''}>${choice}</option>`)}
          </select>` : setting.value ? html`<span>${setting.value}</span>` : ''}</li>`)}
        </ul>${canChange ? html`
        <p class="buttons"><button type="submit" class="button button-quiet">Change</button></p>` : ''}
      </form>` : ''}${settings.length > 0 ? html`
      <ul class="settings">${settings.map((setting) => html`
        <li><code>${setting.name}</code> ${word(setting)}</li>`)}
      </ul>` : ''}
      <p class="muted small">${withChoices.length > 0 ? 'No other values are' : 'Values aren\'t'} shown here. Change them on the server: <code>sudo cbvps settings ${project.name}</code></p>
    </section>`;
}

/**
 * The rollback list (A17), the likeliest first.
 * @param {ProjectStatus} project
 * @param {RollbackChoice[]} choices
 * @param {number} now
 */
function rollbackSection(project, choices, now) {
  const others = choices.filter((choice) => choice.hash !== project.snapshot?.commit);
  if (others.length === 0 || !project.snapshot?.commit) return '';
  const busy = isBusy(project);
  const waiting = new Set(project.commits.slice(0, project.snapshot.waiting ?? 0).map((commit) => commit.hash));
  /** @param {RollbackChoice} choice */
  const note = ({ hash, entry, left }) => {
    if (entry && left) return html`ran until ${ago(entry.start, now)}`;
    if (entry?.result === 'ok') return html`deployed ${ago(entry.start, now)}`;
    if (entry) return html`<span class="bad">failed${entry.step ? ` at ${entry.step}` : ''}</span> ${ago(entry.start, now)}`;
    return waiting.has(hash) ? 'newer, waiting' : 'never deployed here';
  };
  /** @param {RollbackChoice} choice */
  const line = (choice) => html`
        <li>${hashText(choice.hash, project.snapshot?.repoUrl)} <span>${choice.subject ?? html`<span class="muted">older than the last 20 commits</span>`}</span>
          <span class="muted">${note(choice)}</span>${busy ? '' : html` <a href="${confirmUrl(project.name, 'rollback', choice.hash)}">Go to this</a>`}</li>`;
  // What ran here and worked comes first.
  const rank = (/** @type {RollbackChoice} */ { entry, left }) => (entry && (left || entry.result === 'ok') ? 0 : entry ? 2 : 1);
  const sorted = [...others].sort((a, b) => rank(a) - rank(b));
  return html`
    <section class="card">
      <h2>Roll back</h2>
      <p class="muted">Puts another commit in place and holds ${project.name} there: nothing deploys by itself until you deploy the newest commit again.</p>
      <ul class="commits">${sorted.slice(0, FEW).map(line)}
      </ul>${sorted.length > FEW ? html`
      <details><summary>${sorted.length - FEW} more</summary><ul class="commits">${sorted.slice(FEW).map(line)}
      </ul></details>` : ''}
    </section>`;
}

/**
 * @param {Frame} frame
 * @param {object} data
 * @param {ProjectView} data.view
 * @param {RollbackChoice[]} data.choices
 * @param {LogText} data.serviceLog the end of its service's log, when it is down
 * @param {LogText} data.failureLog the end of the last failure's log
 * @param {{ file: string, log: LogText } | null} data.running the log of what is running
 * @param {number} data.now
 */
export function projectPage(frame, { view, choices, serviceLog, failureLog, running, now }) {
  const { project } = view;
  const { snapshot, name } = project;
  const busy = busyPanel(project, now, running);
  const failure = lastFailure(project);
  // Being down and the last failure have panels of their own, and what is missing in app.conf is said where it stops the deploy.
  const items = worstFirst(projectAttention(view, now).filter(({ word }) => !['Down', 'Failed', 'Rolled back', 'Setup'].includes(word)));
  return layout(frame, {
    title: name,
    refresh: isBusy(project),
    body: html`    <header class="title">
      <h1>${name}</h1> ${badges(view).map((one) => html`${badge(one)} `)}
      <p class="subtitle">${snapshot?.title && snapshot.title !== name ? html`${snapshot.title} · ` : ''}${snapshot?.site && snapshot.commit && !snapshot.parked
        ? html`<a href="https://${snapshot.site}/" rel="noreferrer">${snapshot.site}</a>` : ''}${snapshot?.isPrivate ? html` · behind a password` : ''}</p>
    </header>${busy ?? ''}${view.check.up === false ? downPanel(view, serviceLog, now) : ''}${failure && !project.running ? failurePanel(project, failure, failureLog, now) : ''}${items.length > 0 ? html`
    <section class="card card-attention"><h2 class="hidden">Needs attention</h2>
      ${attentionList(items)}
    </section>` : ''}${projectStats(view, now)}${deploySection(project, now)}${uptimeSection(view, now)}${settingsSection(project)}${
      historySection(project, now)}${rollbackSection(project, choices, now)}${logsSection(project)}${
      snapshot?.commit && !snapshot.parked && !isBusy(project) ? html`
    <section class="card quiet">
      <div class="switch">
        <div><h2>Park</h2><p class="muted">Takes ${name}'s service, jobs and site off the server and keeps its data. A deploy brings it back.</p></div>
        <a class="button button-quiet button-bad" href="${confirmUrl(name, 'park')}">Park ${name}</a>
      </div>
    </section>` : ''}`,
  });
}

// ---- The server's page (GET /project/cbvps) ------------------------------------------------------------------------

/**
 * The project the bare domain shows (host.md H42), and the list to choose another from.
 * @param {ProjectStatus} project cbvps itself
 * @param {string[]} sitesUp
 */
function defaultSiteSection(project, sitesUp) {
  const { snapshot } = project;
  if (!snapshot?.domain) return '';
  const { defaultSite, domainSite } = snapshot;
  const domain = html`<strong>${snapshot.domain}</strong>`;
  const link = (/** @type {string} */ name) => html`<a href="${projectUrl(name)}">${name}</a>`;
  const taken = isDomainTaken(snapshot);
  // One that is chosen but isn't up is still the one chosen.
  const names = defaultSite && !sitesUp.includes(defaultSite) ? [defaultSite, ...sitesUp] : sitesUp;
  return html`<section class="card" id="default-site">
      <h2>Default site</h2>
      <p>${taken && domainSite ? html`${domain} is one of ${link(domainSite)}'s own host names, so it always shows that. To choose here instead, take it out of them with <code>sudo cbvps settings ${domainSite} --hosts "…"</code>, and deploy ${domainSite}.`
        : domainSite ? html`${domain} shows ${link(domainSite)}.`
        : defaultSite ? html`<span class="warn">${link(defaultSite)} is chosen, but it isn't up.</span> ${domain} shows a plain page until it is.`
        : snapshot.site ? html`None is chosen, so ${domain} shows a plain page.`
        : html`None is chosen, so nothing answers at ${domain}.`}</p>${taken || isBusy(project) ? '' : names.length === 0 ? html`
      <p class="muted">A project can be chosen once it is deployed.</p>` : html`
      <form method="get" action="${projectUrl(SERVER_NAME, '/confirm')}" class="choices-form">
        <input type="hidden" name="action" value="default-site">
        <ul class="settings">
          <li><label for="default-site-choice">Project to show there</label> <select id="default-site-choice" name="value">
            <option value="${NO_SITE}"${defaultSite ? '' : html` selected`}>none</option>${names.map((name) => html`
            <option value="${name}"${name === defaultSite ? html` selected` : ''}>${name}</option>`)}
          </select></li>
        </ul>
        <p class="buttons"><button type="submit" class="button button-quiet">Change</button></p>
      </form>`}
    </section>`;
}

/** The unit that installs security updates; its log is the journal's. */
const UPDATES_UNIT = 'cbvps-updates.service';

/** Ubuntu's security updates (host.md H5): how many wait, and how the last install asked for here went. @param {ServerView} server @param {number} now */
function updatesSection(server, now) {
  const { project } = server;
  const { updates } = project;
  const waiting = updatesWaiting(server);
  const log = html`<a href="${logsUrl(SERVER_NAME, UPDATES_UNIT, 100)}">Its log</a>`;
  return html`<section class="card" id="updates">
      <h2>Security updates</h2>
      <p>${waiting === null ? html`<span class="muted">How many are waiting isn't known right now.</span>` : waiting > 0
        ? html`<span class="warn">${plural(waiting, 'update')} waiting.</span>` : html`<span class="ok">None waiting.</span>`}</p>${updates?.result === 'running' ? html`
      <p>Installing them now · ${log}</p>` : updates ? html`
      <p>${updates.result === 'ok' ? html`<span class="ok">The last install from here went well` : html`<span class="bad">The last install from here failed`}</span>, ${ago(updates.at, now)}${
        updates.detail ? html` <span class="muted">${updates.detail}</span>` : ''} · ${log}</p>` : ''}
      <p class="muted">Ubuntu installs them by itself every day. The server never reboots by itself: when an update needs that, it is said at the top of this page.</p>${isBusy(project) ? '' : html`
      <p class="buttons"><a class="button${waiting ? '' : ' button-quiet'}" href="${confirmUrl(SERVER_NAME, 'updates')}">Install them now</a></p>`}
    </section>`;
}

/**
 * @param {Frame} frame
 * @param {object} data
 * @param {ServerView} data.server
 * @param {string[]} data.sitesUp the projects that can be the default site
 * @param {LogText} data.failureLog
 * @param {{ file: string, log: LogText } | null} data.running
 * @param {number} data.now
 */
export function serverPage(frame, { server, sitesUp, failureLog, running, now }) {
  const { project } = server;
  const { snapshot, backup } = project;
  const busy = isBusy(project);
  const failure = lastFailure(project);
  const items = worstFirst(serverAttention(server, now).filter(({ word }) => word !== 'Failed' && word !== 'Version'));
  const newer = snapshot?.latest || Boolean(snapshot?.waiting);
  return layout(frame, {
    title: 'Server',
    here: 'server',
    refresh: busy,
    body: html`    <header class="title">
      <h1>Server</h1>${snapshot?.environment ? html` ${badge({ kind: snapshot.environment === 'production' ? 'production' : 'muted', text: snapshot.environment === 'production' ? 'PRODUCTION' : 'Staging' })}` : ''}
      <p class="subtitle">${snapshot?.site ? html`<a href="https://${snapshot.site}/" rel="noreferrer">${snapshot.site}</a>` : ''}</p>
    </header>${busyPanel(project, now, running) ?? ''}${failure && !project.running ? failurePanel(project, failure, failureLog, now) : ''}${items.length > 0 ? html`
    <section class="card card-attention"><h2 class="hidden">Needs attention</h2>
      ${attentionList(items)}
    </section>` : ''}
    <section class="card"><h2 class="hidden">Numbers</h2>${serverStats(server, now)}</section>
    <section class="card">
      <h2>cbvps ${snapshot?.version ?? ''}</h2>${snapshot?.latest ? html`
      <p><strong class="busy">${snapshot.latest} is out.</strong></p>` : ''}${snapshot ? html`
      <p class="muted">${snapshot.commit ? html`${commitText(snapshot.commit, snapshot.subject, snapshot.repoUrl)}${snapshot.commitDate ? html` · ${ago(snapshot.commitDate, now)}` : ''}` : 'Not installed by the engine yet'}</p>` : html`
      <p class="muted">The engine hasn't written the server's status yet.</p>`}${waitingList(project, now)}${busy ? '' : html`
      <p class="buttons"><a class="button${newer ? '' : ' button-quiet'}" href="${confirmUrl(SERVER_NAME, 'deploy')}">${snapshot?.latest ? `Upgrade to ${snapshot.latest}` : 'Upgrade'}</a></p>`}${autoUpdate(project, busy)}
    </section>
    ${defaultSiteSection(project, sitesUp)}
    ${updatesSection(server, now)}
    <section class="card">
      <h2>Backups</h2>${snapshot?.backups ? html`
      <p>${backup ? html`<span class="${backup.ok ? 'ok' : 'bad'}">${backup.ok ? 'The last one went well' : 'The last one failed'}</span>, ${ago(backup.at, now)}${backup.detail ? html` <span class="muted">${backup.detail}</span>` : ''}` : 'None has run yet.'}</p>
      <p class="muted">Every night, each project's data and settings are copied off this server, encrypted.</p>${busy ? '' : html`
      <p class="buttons"><a class="button button-quiet" href="${confirmUrl(SERVER_NAME, 'backup')}">Back up now</a></p>`}` : html`
      <p class="${snapshot?.environment === 'production' ? 'bad' : 'muted'}">Not set up. Put a <code>BACKUP_TARGET</code> in <code>/etc/cbvps/host.conf</code> and run <code>sudo cbvps-setup</code>.</p>`}
    </section>
    <section class="card">
      <h2>About this server</h2>
      ${factList([
        snapshot?.environment ? ['Environment', snapshot.environment] : null,
        snapshot?.domain ? ['Domain', snapshot.domain] : null,
        snapshot?.channel ? ['Channel', snapshot.channel === 'stable' ? 'stable: the newest signed release' : snapshot.channel === 'edge' ? 'edge: every commit on master' : `stays on ${snapshot.channel}`] : null,
        ['Alerts', snapshot?.alerts ? 'on' : html`<span class="muted">off: no <code>ALERT_URL</code></span>`],
        snapshot?.adminAccess ? ['This page', snapshot.adminAccess === 'web' ? 'on the web, with passkeys, and over SSH' : 'over SSH only'] : null,
        ['Node', process.version],
        snapshot?.updated ? ['Last engine pass', ago(snapshot.updated, now)] : null,
      ])}
    </section>${historySection(project, now)}${logsSection(project)}`,
  });
}

// ---- Logs ----------------------------------------------------------------------------------------------------------

/**
 * A18: one unit's last lines.
 * @param {Frame} frame
 * @param {{ project: ProjectStatus, unit: string, units: string[], lines: number, result: RunResult }} data
 */
export function logsPage(frame, { project, unit, units, lines, result }) {
  return layout(frame, {
    title: `${unit} log`,
    body: html`    ${backLink(projectUrl(project.name), label(project.name))}
    <h1 class="unit">${unit}</h1>
    <div class="choices">
      ${units.length > 1 ? html`<p><span class="muted">Unit</span> ${units.map((other) => (other === unit
        ? html`<strong aria-current="true">${other}</strong> ` : html`<a href="${logsUrl(project.name, other, lines)}">${other}</a> `))}</p>` : ''}
      <p><span class="muted">Lines</span> ${LOG_SIZES.map((size) => (size === lines
        ? html`<strong aria-current="true">${size}</strong> ` : html`<a href="${logsUrl(project.name, unit, size)}">${size}</a> `))}
        <a class="button button-quiet button-small" href="${logsUrl(project.name, unit, lines)}">Refresh</a></p>
    </div>
    ${result.ok ? logBlock({ text: result.stdout.trimEnd(), cut: false }) : html`<p class="bad">journalctl failed: ${result.error}</p>`}`,
  });
}

/**
 * The log of one deploy (formats.md §2).
 * @param {Frame} frame
 * @param {{ project: ProjectStatus, entry: HistoryEntry, log: LogText, now: number }} data
 */
export function deployLogPage(frame, { project, entry, log, now }) {
  const subject = project.commits.find((commit) => commit.hash === entry.to)?.subject;
  return layout(frame, {
    title: `${label(project.name)} ${entry.action} log`,
    body: html`    ${backLink(projectUrl(project.name), label(project.name))}
    <h1>${NAMES[entry.action] ?? entry.action} of ${inText(project.name)}: ${resultText(entry)}</h1>
    <p>${commitsMoved(entry, project.snapshot?.repoUrl)}${subject ? html` ${subject}` : ''} <span class="muted">· by ${BY[entry.trigger]}, ${formatTime(entry.start)} (${ago(entry.start, now)}), took ${formatDuration(entry.seconds)}</span></p>
    ${logBlock(log)}`,
  });
}
