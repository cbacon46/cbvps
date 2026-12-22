// @ts-check
// What the pages say about what they read: how a project is doing, in one word, and what needs someone's attention.
import { isFresh } from './Monitor.js';
import { commitText, deployLogUrl, formatBytes, formatTime, plural, projectUrl, roughly } from './Format.js';
import { html } from './Html.js';
import { SERVER_NAME } from './Paths.js';

/**
 * @typedef {import('./Status.js').ProjectStatus} ProjectStatus
 * @typedef {import('./Status.js').HistoryEntry} HistoryEntry
 * @typedef {import('./Html.js').SafeHtml} SafeHtml
 *
 * What was found when it was last looked at: by the monitor, or by the page itself when the monitor is behind.
 * @typedef {object} Check
 * @property {boolean | null} up null when there is nothing to check, or it isn't known
 * @property {number | null} since ms
 * @property {string} detail
 * @property {number | null} ms
 * @property {import('./Monitor.js').Service | null} service
 * @property {boolean} live the page looked for itself
 *
 * @typedef {{ project: ProjectStatus, check: Check, measured: import('./Monitor.js').Measured | null }} ProjectView
 *
 * @typedef {object} ServerView
 * @property {ProjectStatus} project cbvps itself
 * @property {import('./System.js').HostNumbers} host
 * @property {import('./Monitor.js').ServerMeasured | null} measured
 *
 * @typedef {'bad' | 'warn' | 'info' | 'ok' | 'busy' | 'muted'} Kind
 * @typedef {'down' | 'failed' | 'attention' | 'healthy' | 'new' | 'parked'} Standing
 * @typedef {{ kind: 'bad' | 'warn' | 'info', word: string, title: string, text: SafeHtml | string, href: string }} Attention
 */

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
/** Backups run nightly: this long without one is a night missed. */
const BACKUP_STALE = 36 * HOUR;
/** Caddy renews a certificate with 30 days left; this close, renewing isn't working. */
const CERTIFICATE_WARN = 14 * DAY;
/** The engine writes the status every minute. */
const ENGINE_STALE = 10 * 60 * 1000;
const ORDER = { down: 0, failed: 1, attention: 2, healthy: 3, new: 4, parked: 5 };

/**
 * The deploy, rollback or restart that went wrong and hasn't been put right since: the last thing that ran, or the
 * run that marked the branch's commit failed. Null when all is well.
 * @param {ProjectStatus} project
 * @returns {HistoryEntry | null}
 */
export function lastFailure(project) {
  const last = project.history[0];
  if (last?.result === 'failed') return last;
  const failed = project.snapshot?.failed;
  if (!failed) return null;
  return project.history.find((entry) => entry.result === 'failed' && entry.to === failed) ?? null;
}

/** @param {ProjectStatus} project */
export const missingSettings = (project) => project.settings.filter((setting) => setting.state === 'missing').map(({ name }) => name);

/** @param {ProjectView} view @returns {Standing} */
export function standing({ project, check }) {
  const { snapshot } = project;
  if (!snapshot) return 'new';
  if (snapshot.parked) return 'parked';
  if (snapshot.needs) return 'attention';
  if (!snapshot.commit) return lastFailure(project) ? 'failed' : 'new';
  if (check.up === false) return 'down';
  if (snapshot.failed || lastFailure(project)) return 'failed';
  return missingSettings(project).length > 0 ? 'attention' : 'healthy';
}

/**
 * One project's state as a badge, with others for what else is true of it.
 * @param {ProjectView} view
 * @returns {Array<{ kind: Kind, text: string }>} the first is its state
 */
export function badges(view) {
  const { project, check } = view;
  const { snapshot } = project;
  /** @type {Array<{ kind: Kind, text: string }>} */
  const out = [];
  /** @param {Kind} kind @param {string} text */
  const add = (kind, text) => out.push({ kind, text });
  if (!snapshot) add('muted', 'No status yet');
  else if (snapshot.parked) add('muted', 'Parked');
  else if (snapshot.needs) add('warn', 'Needs setup');
  else if (!snapshot.commit) add('muted', 'Not deployed');
  else if (check.up === false) add('bad', 'Down');
  else if (snapshot.isStatic) add('ok', 'Static');
  else if (check.up) add('ok', 'Up');
  else add('muted', 'Not checked');
  if (project.running) add('busy', RUNNING[project.running.action] ?? 'Working');
  else if (project.queued) add('busy', 'Queued');
  const failure = lastFailure(project);
  if (failure?.note === 'rolled-back') add('warn', 'Rolled back');
  else if (failure || snapshot?.failed) add('bad', `${NAMES[failure?.action ?? 'deploy'] ?? 'Deploy'} failed`);
  if (snapshot?.hold) add('warn', 'On hold');
  return out;
}

/** @type {Record<string, string>} */
export const RUNNING = {
  deploy: 'Deploying', redeploy: 'Redeploying', rollback: 'Rolling back', restart: 'Restarting', park: 'Parking', restore: 'Restoring',
  settings: 'Changing settings',
  updates: 'Installing security updates',
};
/** @type {Record<string, string>} */
export const NAMES = {
  deploy: 'Deploy', redeploy: 'Redeploy', rollback: 'Rollback', restart: 'Restart', park: 'Park', restore: 'Restore',
  settings: 'Settings change',
};

/**
 * Problems first, then as they are in /etc/cbvps/sites.
 * @param {ProjectView[]} views
 */
export const sortViews = (views) => [...views].sort((a, b) => ORDER[standing(a)] - ORDER[standing(b)]);

/**
 * `1 down, 1 failed, 6 healthy`.
 * @param {ProjectView[]} views
 * @returns {Array<{ kind: Kind, text: string }>}
 */
export function summary(views) {
  /** @param {Standing} which */
  const count = (which) => views.filter((view) => standing(view) === which).length;
  /** @type {Array<[Standing, Kind, (n: number) => string]>} */
  const parts = [
    ['down', 'bad', (n) => `${n} down`],
    ['failed', 'bad', (n) => `${n} failed`],
    ['attention', 'warn', (n) => `${n} ${n === 1 ? 'needs' : 'need'} setup`],
    ['healthy', 'ok', (n) => `${n} healthy`],
    ['new', 'muted', (n) => `${n} not deployed`],
    ['parked', 'muted', (n) => `${n} parked`],
  ];
  return parts.map(([which, kind, text]) => ({ kind, text: text(count(which)), n: count(which) })).filter(({ n }) => n > 0)
    .map(({ kind, text }) => ({ kind, text }));
}

/**
 * What a failed run left behind, in words.
 * @param {HistoryEntry} entry
 * @param {string} name
 */
export function aftermath(entry, name) {
  if (entry.action === 'settings') {
    return entry.note === 'rolled-back' ? `${name} didn't pass its health check with the new settings, so it went back to the ones from before by itself.` : 'Its settings are as they were.';
  }
  if (entry.note === 'rolled-back') return `The new release didn't pass its health check, so ${name} went back to the one before by itself.`;
  if (entry.note === 'kept') return `The new release didn't pass its health check and is still the one running: going back wasn't possible.`;
  if (entry.action === 'restart') return 'The service didn\'t come back healthy.';
  if (!entry.from) return `Nothing of ${name} is running yet.`;
  if (entry.step === 'restart' || entry.step === 'health') return 'It failed while switching to the new release.';
  return 'It stopped before anything was switched: the release from before is untouched and still running.';
}

/** @param {Check} check of a project that is down */
export function whyDown({ service, detail }) {
  if (service?.active === 'failed') return 'its service has failed';
  if (service?.active && service.active !== 'active') return `its service is ${service.active}`;
  return detail || 'it doesn\'t answer';
}

/**
 * What needs attention in one project, worst first.
 * @param {ProjectView} view
 * @param {number} now
 * @returns {Attention[]}
 */
export function projectAttention({ project, check, measured }, now) {
  const { name, snapshot } = project;
  /** @type {Attention[]} */
  const items = [];
  const href = projectUrl(name);
  if (!snapshot) return items;
  if (check.up === false) {
    items.push({
      kind: 'bad', word: 'Down', title: `${name} is down`, href,
      text: `${check.since !== null ? `For ${roughly((now - check.since) / 1000)}: ` : ''}${whyDown(check)}`,
    });
  }
  const failure = lastFailure(project);
  if (failure) {
    const rolledBack = failure.note === 'rolled-back';
    const subject = project.commits.find((commit) => commit.hash === failure.to)?.subject;
    items.push({
      kind: rolledBack ? 'warn' : 'bad', word: rolledBack ? 'Rolled back' : 'Failed',
      title: rolledBack
        ? `${name} went back to its last ${failure.action === 'settings' ? 'settings' : 'release'}`
        : `${name}: ${(NAMES[failure.action] ?? 'Deploy').toLowerCase()} failed${failure.step ? ` at ${failure.step}` : ''}`,
      text: commitText(failure.to, subject),
      href: failure.log ? deployLogUrl(name, failure.log) : href,
    });
  } else if (snapshot.failed) {
    items.push({ kind: 'bad', word: 'Failed', title: `${name}: a deploy failed`, text: commitText(snapshot.failed, null), href });
  }
  if (snapshot.needs) items.push({ kind: 'warn', word: 'Setup', title: `${name} can't be deployed yet`, text: snapshot.needs, href });
  const missing = missingSettings(project);
  if (missing.length > 0) {
    items.push({
      kind: 'warn', word: 'Settings', title: `${name} is missing ${plural(missing.length, 'setting')}`,
      text: missing.length > 4 ? `${missing.slice(0, 4).join(', ')} and ${missing.length - 4} more` : missing.join(', '), href: `${href}#settings`,
    });
  }
  const certificate = snapshot.parked ? null : measured?.certificate;
  if (certificate?.error) {
    items.push({ kind: 'bad', word: 'Certificate', title: `${name}'s certificate can't be checked`, text: certificate.error, href });
  } else if (certificate?.expires && certificate.expires - now < CERTIFICATE_WARN) {
    const left = certificate.expires - now;
    items.push({
      kind: left < 3 * DAY ? 'bad' : 'warn', word: 'Certificate', href,
      title: left <= 0 ? `${name}'s certificate has expired` : `${name}'s certificate ends in ${roughly(left / 1000)}`,
      text: `${certificate.host || snapshot.site || ''}: Caddy should have renewed it by now`,
    });
  }
  return items;
}

/**
 * @param {{ total: number, free: number } | null} space
 */
export function usage(space) {
  if (!space || space.total <= 0) return null;
  const used = space.total - space.free;
  return { used, total: space.total, percent: Math.round((used / space.total) * 100) };
}

/**
 * How many security updates are waiting, or null when that isn't known: also right after installing them, until the
 * monitor has counted again.
 * @param {Pick<ServerView, 'project' | 'measured'>} server
 */
export function updatesWaiting({ project: { updates }, measured }) {
  if (!measured || (updates?.result === 'ok' && Date.parse(updates.at) >= measured.checked)) return null;
  return measured.securityUpdates;
}

/**
 * What needs attention on the server itself, worst first.
 * @param {ServerView} server
 * @param {number} now
 * @returns {Attention[]}
 */
export function serverAttention({ project, host, measured }, now) {
  const { snapshot, backup } = project;
  const href = projectUrl(SERVER_NAME);
  /** @type {Attention[]} */
  const items = [];
  const disk = usage(host.disk);
  if (disk && disk.percent >= 80) {
    items.push({
      kind: disk.percent >= 90 ? 'bad' : 'warn', word: 'Disk', href,
      title: disk.percent >= 90 ? 'The disk is nearly full' : 'The disk is filling up',
      text: `${disk.percent}% of ${formatBytes(disk.total)} used, ${formatBytes(disk.total - disk.used)} left`,
    });
  }
  const failure = lastFailure(project);
  if (failure || snapshot?.failed) {
    items.push({
      kind: 'bad', word: 'Failed', title: `Upgrading cbvps failed${failure?.step ? ` at ${failure.step}` : ''}`,
      text: commitText(failure?.to || (snapshot?.failed ?? null), project.commits.find((commit) => commit.hash === (failure?.to || snapshot?.failed))?.subject),
      href: failure?.log ? deployLogUrl(SERVER_NAME, failure.log) : href,
    });
  }
  if (backup && !backup.ok) {
    items.push({ kind: 'bad', word: 'Backup', title: 'The last backup failed', text: `${formatTime(backup.at)}${backup.detail ? `: ${backup.detail}` : ''}`, href });
  } else if (snapshot?.backups && backup && now - Date.parse(backup.at) > BACKUP_STALE) {
    items.push({ kind: 'bad', word: 'Backup', title: `No backup for ${roughly((now - Date.parse(backup.at)) / 1000)}`, text: `The last one was ${formatTime(backup.at)}`, href });
  } else if (snapshot && !snapshot.backups && snapshot.environment === 'production') {
    items.push({ kind: 'bad', word: 'Backup', title: 'This production server has no backups', text: 'BACKUP_TARGET isn\'t set in host.conf', href });
  }
  const written = Date.parse(snapshot?.updated ?? '');
  if (!project.running && !Number.isNaN(written) && now - written > ENGINE_STALE) {
    items.push({ kind: 'bad', word: 'Engine', title: 'The deploy timer has stopped', text: `Nothing here has been brought up to date for ${roughly((now - written) / 1000)}`, href });
  }
  if (measured && !isFresh(measured, now)) {
    items.push({ kind: 'warn', word: 'Monitor', title: 'The monitor has stopped', text: `Its last pass was ${roughly((now - measured.checked) / 1000)} ago. No alerts are sent while it is off`, href });
  }
  if (snapshot?.setupNeeded) {
    items.push({ kind: 'warn', word: 'Setup', title: 'Setup needs to run again', text: html`Run <code>sudo cbvps-setup</code> on the server: this version has parts that stay off until then`, href });
  }
  if (host.rebootPending) items.push({ kind: 'warn', word: 'Reboot', title: 'The server needs a reboot', text: 'An update that is installed takes effect after one', href });
  const waiting = updatesWaiting({ project, measured });
  if (waiting && project.running?.action !== 'updates') {
    items.push({ kind: 'warn', word: 'Updates', title: `${plural(waiting, 'security update')} waiting`, text: 'They are installed by themselves within a day, or now from the Server page', href: `${href}#updates` });
  }
  if (snapshot?.latest) {
    items.push({ kind: 'info', word: 'Version', title: `cbvps ${snapshot.latest} is out`, text: snapshot.version ? `This server runs ${snapshot.version}` : '', href });
  }
  return items;
}

/** What is down now, then the rest by how bad it is. @param {Attention[]} items */
export function worstFirst(items) {
  const order = { bad: 1, warn: 2, info: 3 };
  /** @param {Attention} item */
  const rank = (item) => (item.word === 'Down' ? 0 : order[item.kind]);
  return [...items].sort((a, b) => rank(a) - rank(b));
}

/** @param {ProjectStatus} project */
export const isBusy = (project) => Boolean(project.running || project.queued);
