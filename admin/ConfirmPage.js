// @ts-check
// The page between a button and what it does (admin.md A16): which commit goes where, what will run, and one button
// that posts it. On a production server it says so again, by name.
import { html } from './Html.js';
import { NO_SITE, SERVER_NAME } from './Paths.js';
import { backLink, factList, layout } from './Layout.js';
import { ago, commitText, formatTime, inText, label, plural, projectUrl, short } from './Format.js';
import { busyPanel } from './Pages.js';
import { isBusy } from './State.js';

/**
 * @typedef {import('./Html.js').SafeHtml} SafeHtml
 * @typedef {import('./Status.js').ProjectStatus} ProjectStatus
 * @typedef {import('./Status.js').RollbackChoice} RollbackChoice
 * @typedef {import('./Requests.js').Action} Action
 * @typedef {{ title: string, command: string, button: string, kind?: 'bad', body: SafeHtml }} Confirm
 */

/**
 * The warning on a production server's confirm pages.
 * @param {import('./Layout.js').Frame} frame
 */
export const productionNote = (frame) => (frame.environment === 'production' ? html`
      <p class="note note-bad"><strong>This is production${frame.domain ? `: ${frame.domain}` : ''}.</strong> It takes effect for real users.</p>` : '');

/** What a deploy or a rollback goes through (host.md §3). @param {ProjectStatus} project */
function steps(project) {
  const isStatic = project.snapshot?.isStatic;
  return html`
      <ol class="steps">
        <li>The commit goes into a new folder of its own, where it is installed and tested. What runs now is untouched, and stays if any of this fails.</li>
        <li>Its data is backed up and migrated, if the project has hooks for that.</li>
        <li>${isStatic ? 'Caddy serves the new release. There is no service to restart.' : html`The server switches to the new release, restarts <code>${project.name}.service</code> and checks its health. If that fails it goes back to the release from before, unless the data was migrated.`}</li>
      </ol>`;
}

/**
 * @param {ProjectStatus} project
 * @param {number} now
 * @returns {Record<Action, (value: string | null, choice: RollbackChoice | null) => Confirm>}
 */
function confirms(project, now) {
  const { name, snapshot, commits } = project;
  const from = commitText(snapshot?.commit ?? null, snapshot?.subject);
  const newest = commits[0];
  const waiting = commits.slice(0, snapshot?.waiting ?? 0);
  const parked = snapshot?.parked ? html`
      <p class="note">${name} is parked: this puts its service, jobs and site back.</p>` : '';
  const branch = html`<code>${snapshot?.branch ?? 'its branch'}</code>`;
  return {
    deploy: () => (project.isServer ? {
      title: snapshot?.latest ? `Upgrade cbvps to ${snapshot.latest}?` : 'Upgrade cbvps?',
      command: 'deploy cbvps',
      button: snapshot?.latest ? `Upgrade to ${snapshot.latest}` : 'Upgrade',
      body: html`${factList([
        ['From', snapshot?.version ? html`${snapshot.version} <span class="muted">${from}</span>` : from],
        ['To', snapshot?.latest ?? (newest && waiting.length > 0 ? commitText(newest.hash, newest.subject) : `the newest its channel${snapshot?.channel ? ` (${snapshot.channel})` : ''} offers`)],
      ])}
      <p>The new engine checks itself after it is installed, and everything goes back if that fails. The projects keep running. This page may be away for a few seconds.</p>`,
    } : {
      title: `Deploy ${name}?`,
      command: `deploy ${name}`,
      button: `Deploy ${name}`,
      body: html`${factList([
        snapshot?.commit ? ['From', from] : null,
        ['To', newest ? commitText(newest.hash, newest.subject) : html`the newest commit of ${branch}`],
      ])}${waiting.length > 1 ? html`
      <h3>${plural(snapshot?.waiting ?? 0, 'commit')} go out</h3>
      <ul class="commits">${waiting.map((commit) => html`
        <li><code class="hash">${short(commit.hash)}</code> <span>${commit.subject}</span></li>`)}
      </ul>` : ''}${newest && newest.hash === snapshot?.commit ? html`
      <p class="note">That is already deployed: unless ${branch} has moved, the same commit is deployed again.</p>` : ''}
      <p class="muted">It fetches ${branch} first, so anything pushed in the meantime goes out too.</p>${parked}${snapshot?.hold ? html`
      <p class="note">It releases the hold at <code>${short(snapshot.hold)}</code>${snapshot.autoUpdate === false ? '. Auto update is off, so later commits still wait' : ': new commits deploy by themselves again'}.</p>` : ''}
      ${steps(project)}`,
    }),
    redeploy: () => ({
      title: `Redeploy ${name}?`,
      command: `deploy ${name} --current`,
      button: `Redeploy ${short(snapshot?.commit) || name}`,
      body: html`${factList([['Commit', from]])}
      <p>The same commit again, into a new release: for a changed setting, or packages to install afresh. It fetches nothing.</p>${parked}${snapshot?.hold ? html`
      <p class="note">The hold at <code>${short(snapshot.hold)}</code> stays.</p>` : ''}
      ${steps(project)}`,
    }),
    restart: () => ({
      title: `Restart ${name}?`,
      command: `deploy ${name} --restart`,
      button: `Restart ${name}`,
      body: html`<p>It restarts <code>${name}.service</code> and checks its health. ${name} is away for a moment and stays on ${from}.</p>`,
    }),
    rollback: (value, choice) => ({
      title: `Roll ${name} back?`,
      command: `deploy ${name} ${value}`,
      button: `Go to ${short(value)}`,
      body: html`${factList([['From', from], ['To', commitText(value, choice?.subject)]])}
      <p class="note">${name} is then on hold there: nothing deploys by itself until you deploy the newest commit again.</p>
      <p class="note">Its data isn't rolled back. If a commit since then migrated it, the older code may not understand it.</p>${parked}
      ${steps(project)}`,
    }),
    set: (value) => ({
      title: `Change ${name}'s settings?`,
      command: `deploy ${name} --set ${value}`,
      button: 'Change them',
      body: html`${factList((value ?? '').split(' ').map((change) => {
        const [key, wanted] = change.split('=');
        const current = project.settings.find((setting) => setting.name === key);
        return [key, html`<span class="muted">${current?.value ?? (current?.state === 'set' ? 'something else' : 'not set')} →</span> <strong>${wanted}</strong>`];
      }))}
      <p>${snapshot?.isStatic ? 'Its jobs get them from their next run on.' : html`It restarts <code>${name}.service</code> and checks its health: ${name} is away for a moment. If it isn't healthy, the settings from before come back.`}</p>`,
    }),
    park: () => ({
      title: `Park ${name}?`,
      command: `deploy ${name} --park`,
      button: `Park ${name}`,
      kind: 'bad',
      body: html`<p>It stops <code>${name}.service</code> and its jobs, and takes ${snapshot?.site ? html`<strong>${snapshot.site}</strong>` : 'its site'} down. Visitors get an error until it is deployed again.</p>
      <p>Its data, settings and releases are kept, and any deploy brings it back.</p>`,
    }),
    'auto-update': (value) => ({
      title: `Turn auto update ${value} for ${inText(name)}?`,
      command: `deploy ${name} --auto-update ${value}`,
      button: `Turn it ${value}`,
      body: value === 'on' ? html`<p>${project.isServer ? 'New versions of cbvps install' : html`New commits on ${branch} deploy`} by themselves, within a minute.</p>${(snapshot?.waiting ?? 0) > 0 && !snapshot?.hold ? html`
      <p class="note">${plural(snapshot?.waiting ?? 0, 'commit')} waiting now go out on the next pass.</p>` : ''}${snapshot?.hold ? html`
      <p class="note">The hold at <code>${short(snapshot.hold)}</code> stays until you deploy the newest commit.</p>` : ''}`
        : html`<p>${project.isServer ? 'New versions of cbvps' : html`New commits on ${branch}`} are still fetched and shown here, and wait until someone deploys them. It stays off through deploys by hand${project.isServer ? '' : ', unlike a hold, which the next deploy releases'}.</p>`,
    }),
    'default-site': (value) => {
      const domain = html`<strong>${snapshot?.domain ?? 'The bare domain'}</strong>`;
      const none = html`<span class="muted">none</span>`;
      return {
        title: value === NO_SITE ? 'Have no default site?' : `Make ${value} the default site?`,
        command: `cbvps default-site ${value}`,
        button: value === NO_SITE ? 'Have none' : `Show ${value}`,
        body: html`${factList([['From', snapshot?.defaultSite ?? none], ['To', value === NO_SITE ? none : value]])}
      <p>${value === NO_SITE
        ? html`${domain} shows no project then: a plain page, or nothing with <code>LANDING_PAGE=no</code> in <code>/etc/cbvps/host.conf</code>.`
        : html`${domain} shows ${value} within a few seconds, at that address. If ${value} asks for a password, it asks there too.`}</p>
      <p class="muted">Every project's own address keeps working.</p>`,
      };
    },
    updates: () => ({
      title: 'Install the security updates now?',
      command: 'cbvps updates',
      button: 'Install them now',
      body: html`<p>It fetches Ubuntu's newest list, then installs what Ubuntu would install by itself within a day.</p>
      <p class="note">Services that use what is replaced restart: a project may be away for a moment, and this page may ask you to sign in again. The server doesn't reboot.</p>`,
    }),
    backup: () => ({
      title: 'Back up now?',
      command: 'cbvps backup',
      button: 'Back up now',
      body: html`<p>It runs each project's <code>backup</code> hook, then copies every project's data and settings off this server, encrypted. The nightly backup still runs.</p>${project.backup ? html`
      <p class="muted">The last one was ${ago(project.backup.at, now)} (${formatTime(project.backup.at)}).</p>` : ''}`,
    }),
  };
}

/**
 * @param {import('./Layout.js').Frame} frame
 * @param {object} data
 * @param {ProjectStatus} data.project
 * @param {Action} data.action
 * @param {string | null} data.value the commit, on or off, a project or NO_SITE, or NAME=value …
 * @param {RollbackChoice | null} data.choice for a rollback
 * @param {number} data.now
 */
export function confirmPage(frame, { project, action, value, choice, now }) {
  const page = confirms(project, now)[action](value, choice);
  const back = projectUrl(project.name);
  return layout(frame, {
    title: page.title,
    narrow: true,
    here: project.name === SERVER_NAME ? 'server' : undefined,
    body: html`    ${backLink(back, label(project.name))}
    <section class="card">
      <h1>${page.title}</h1>${productionNote(frame)}
      ${page.body}${isBusy(project) ? '' : html`
      <form method="post" action="${projectUrl(project.name, '/action')}" class="buttons">
        <input type="hidden" name="action" value="${action}">${value ? html`
        <input type="hidden" name="value" value="${value}">` : ''}
        <button type="submit" class="button${page.kind ? ` button-${page.kind}` : ''}">${page.button}</button>
        <a href="${back}">Cancel</a>
      </form>`}
      <p class="muted small">The same as <code>sudo ${page.command}</code> on the server.</p>
    </section>${busyPanel(project, now) ?? ''}`,
  });
}
