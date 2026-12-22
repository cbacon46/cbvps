// @ts-check
// A made-up server for the admin page (admin.md A20): a throwaway root folder with the files the engine and the
// monitor write (formats.md) for cbvps and a project in every state, and stand-ins for systemctl, journalctl, the
// health check and the host's numbers. `npm run preview:admin` serves it; test/Admin.test.js renders it.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * A made-up 40-hex commit hash.
 * @param {string} seed
 */
export function fakeHash(seed) {
  return createHash('sha1').update(seed).digest('hex');
}

/** @param {number} ms */
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** @param {number} ms */
const seconds = (ms) => Math.floor(ms / 1000);
/** The same numbers every time, so two screenshots can be compared. @param {string} seed */
const noise = (seed) => parseInt(fakeHash(seed).slice(0, 8), 16) / 2 ** 32;

/**
 * Writes one file under the root, making its folders.
 * @param {string} root
 * @param {string} path absolute, as on the server
 * @param {string} text
 */
export function writeRootFile(root, path, text) {
  const file = join(root, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

/** The name of a run's log (formats.md §2). @param {string} start @param {number} [number] */
export const logName = (start, number = 1) => `${start.replaceAll(/[-:]/g, '')}-${number}.log`;

/**
 * @typedef {object} StatusFiles
 * @property {Record<string, string | number>} [snapshot]
 * @property {Array<[string, string, string]>} [commits] hash, date, subject
 * @property {string[]} [units]
 * @property {Array<string[]>} [settings] name and set, empty, missing or default; and for one with choices, its value and those
 * @property {[string, string, string]} [backup] time, ok or failed, detail
 * @property {[string, string, string]} [updates] time, running, ok or failed, detail
 * @property {Array<Array<string | number>>} [history] oldest first, the ten fields of formats.md §1
 * @property {[string, string, string]} [running] action, trigger, start
 */

/**
 * Writes a status folder as the engine does (formats.md §1).
 * @param {string} root
 * @param {string} name
 * @param {StatusFiles} files
 */
export function writeStatus(root, name, files) {
  const folder = `/var/lib/cbvps/status/${name}`;
  mkdirSync(join(root, folder), { recursive: true });
  /** @param {string} file @param {Array<Array<string | number>> | undefined} lines */
  const table = (file, lines) => {
    if (lines) writeRootFile(root, `${folder}/${file}`, lines.map((line) => `${line.join('\t')}\n`).join(''));
  };
  if (files.snapshot) {
    writeRootFile(root, `${folder}/snapshot`, Object.entries(files.snapshot).map(([key, value]) => `${key}=${value}\n`).join(''));
  }
  table('commits', files.commits);
  table('units', files.units?.map((unit) => [unit]));
  table('settings', files.settings);
  table('backup', files.backup && [files.backup]);
  table('updates', files.updates && [files.updates]);
  table('history', files.history);
  table('running', files.running && [files.running]);
}

/**
 * What the monitor writes for a project (formats.md §4), made up around a clock.
 * @param {object} project
 * @param {string} project.name
 * @param {number} project.now
 * @param {string} [project.site]
 * @param {boolean} [project.down]
 * @param {number} [project.watched] days since the monitor first saw it
 * @param {number} [project.usual] ms
 * @param {number} [project.certificateDays]
 */
export function measured({ name, now, site = `${name}.example.org`, down = false, watched = 90, usual = 12, certificateDays = 62 }) {
  const downSince = now - 23 * MINUTE;
  const outages = [
    { start: seconds(now - 41 * DAY), end: seconds(now - 41 * DAY + 4 * MINUTE), detail: 'HTTP 502' },
    { start: seconds(now - 12 * DAY), end: seconds(now - 12 * DAY + 38 * MINUTE), detail: 'no answer in 5 s' },
  ].filter((outage) => outage.start * 1000 > now - watched * DAY);
  if (down) outages.push({ start: seconds(downSince), end: /** @type {any} */ (null), detail: 'ECONNREFUSED' });
  const days = Array.from({ length: watched }, (_, index) => {
    const at = now - (watched - 1 - index) * DAY;
    const day = iso(at).slice(0, 10);
    const checks = index === watched - 1 ? Math.max(30, Math.floor((now % DAY) / MINUTE)) : 1440;
    const missed = outages.filter((outage) => iso(outage.start * 1000).slice(0, 10) === day)
      .reduce((sum, outage) => sum + Math.round(((outage.end ?? seconds(now)) - outage.start) / 60), 0);
    return { day, checks, ok: Math.max(0, checks - missed), ms: usual };
  });
  const recent = Array.from({ length: 120 }, (_, index) => {
    const at = now - (119 - index) * MINUTE;
    const slow = noise(`${name}-slow-${index}`) > 0.95 ? 4 : 1;
    return [seconds(at), down && at >= downSince ? -1 : Math.round(usual * (0.8 + noise(`${name}-${index}`) * 0.6) * slow)];
  });
  return {
    checked: seconds(now - 20000), up: !down, since: seconds(down ? downSince : now - 12 * DAY + 38 * MINUTE),
    detail: down ? 'ECONNREFUSED' : '200', ms: down ? null : usual,
    service: {
      active: down ? 'failed' : 'active', sub: down ? 'failed' : 'running', since: seconds(down ? downSince : now - DAY),
      restarts: down ? 5 : 0, memory: down ? 0 : Math.round((60 + noise(name) * 90) * 1024 ** 2), cpu: down ? 0 : 0.004 + noise(`${name}cpu`) * 0.03,
    },
    certificate: { host: site, expires: seconds(now + certificateDays * DAY + HOUR), error: '' },
    recent, days, outages,
  };
}

/** @param {string} root @param {string} name a project, or `server` @param {object} data */
export function writeMeasured(root, name, data) {
  writeRootFile(root, `/var/lib/cbvps-monitor/${name}.json`, JSON.stringify(data));
}

/** The end of a log whose tests failed, as a hook prints it. */
const FAILED_LOG = `==> check
==> checkout: a new release
==> install
added 0 packages in 0.4s
==> test
$ node --test
✔ lists the notes, newest first (12.1ms)
✔ a note keeps its line breaks (3.4ms)
✔ an empty note is refused (1.9ms)
✖ search finds a word inside <mark> tags (18.6ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  2 !== 3

      at TestContext.<anonymous> (file:///srv/notes/releases/test/Search.test.js:41:10)
      at async Test.run (node:internal/test_runner/test:1054:7) {
    code: 'ERR_ASSERTION',
    actual: 2,
    expected: 3
  }
ℹ tests 38
ℹ pass 37
ℹ fail 1
The test hook failed (exit 1): the release from before is untouched.
`;
const HEALTH_LOG = `==> restart
==> health: http://127.0.0.1:3008/healthz
try 1: ECONNREFUSED
try 20: HTTP 500
No 200 in 10 seconds. Going back to the release from before.
==> restart
==> health
Healthy again.
`;
const GOOD_LOG = `==> check
==> checkout: a new release
==> install
==> test
ℹ pass 38
==> files
==> restart
==> health
Healthy.
`;

const SUBJECTS = [
  'Add the character sheet export',
  'Fix the spell slot <table> on small screens',
  'Update dependencies',
  'Show the level-up summary',
  'Tidy the save dialog & its "Cancel" button',
  'Speed up the first load',
  'Add a health check',
  'Start the project',
];

/**
 * A project's status files, made up around a clock.
 * @param {object} project
 * @param {string} project.root
 * @param {string} project.name
 * @param {string} project.state
 * @param {number} project.now
 * @param {number} project.port
 * @param {string} project.domain
 * @param {string} [project.branch]
 * @returns {StatusFiles}
 */
function projectFiles({ root, name, state, now, port, domain, branch = 'main' }) {
  const commits = SUBJECTS.map((subject, index) =>
    /** @type {[string, string, string]} */ ([fakeHash(`${name}-${index}`), iso(now - index * 1.4 * DAY - 2 * HOUR), subject]));
  const waiting = { waiting: 2, hold: 2, manual: 1, failed: 1, rolledBack: 1, running: 1 }[state] ?? 0;
  const [current, previous, older] = commits.slice(waiting).map(([hash]) => hash);
  /** @type {Array<Array<string | number>>} */
  const history = [];
  /** @param {number} at @param {Array<string | number>} fields trigger to note @param {string} [log] */
  const ran = (at, fields, log = GOOD_LOG) => {
    const start = iso(at);
    history.push([start, ...fields, logName(start)]);
    writeRootFile(root, `/var/log/cbvps/${name}/${logName(start)}`, log);
  };
  // From before the logs were kept: eight fields.
  history.push([iso(now - 30 * DAY), 'timer', 'deploy', older ?? '', previous ?? current, 'ok', '', 41]);
  ran(now - 9 * DAY, ['admin', 'restart', previous, previous, 'ok', '', 3, '']);
  ran(now - 1.2 * DAY, ['timer', 'deploy', previous, current, 'ok', '', 44, '']);
  if (state === 'hold') ran(now - 3 * HOUR, ['admin', 'rollback', commits[0][0], current, 'ok', '', 52, '']);
  if (state === 'failed') ran(now - 0.5 * HOUR, ['timer', 'deploy', current, commits[0][0], 'failed', 'test', 27, ''], FAILED_LOG);
  if (state === 'rolledBack') ran(now - 2 * HOUR, ['timer', 'deploy', current, commits[0][0], 'failed', 'health', 63, 'rolled-back'], HEALTH_LOG);
  if (state === 'parked') ran(now - 6 * DAY, ['hand', 'park', current, current, 'ok', '', 1, '']);
  const isStatic = state === 'static';
  return {
    snapshot: {
      NAME: name,
      TITLE: { dndsheets: 'D&D Sheets', shop: 'Shop', ledger: 'Household ledger' }[name] ?? name,
      COMMIT: current,
      COMMIT_DATE: iso(now - waiting * 1.4 * DAY - 2 * HOUR).replace('Z', '+00:00'),
      SUBJECT: commits[waiting][2],
      RELEASE: `${current}-${seconds(now - 1.2 * DAY)}`,
      BRANCH: branch,
      WAITING: waiting,
      PORT: isStatic ? '' : port,
      HEALTH_PATH: isStatic ? '' : '/healthz',
      STATIC: isStatic ? 1 : '',
      SITE: name === 'shop' ? 'shop.example.org' : `${name}.${domain}`,
      PRIVATE: name === 'ledger' ? 1 : '',
      REPO_URL: `https://github.com/example/${name}`,
      AUTO_UPDATE: state === 'manual' || state === 'waiting' ? 'off' : 'on',
      HOLD: state === 'hold' ? current : '',
      FAILED: state === 'failed' || state === 'rolledBack' ? commits[0][0] : '',
      PARKED: state === 'parked' ? iso(now - 6 * DAY) : '',
      NEEDS: '',
      DISK_KB: Math.round((20 + noise(`${name}disk`) * 400) * 1024),
      UPDATED: iso(now - 40000),
    },
    commits,
    units: isStatic ? [] : [`${name}.service`, `${name}-cleanup.service`, `${name}-cleanup.timer`],
    settings: isStatic ? [] : [['SESSION_SECRET', 'set'], ['SMTP_URL', name === 'photos' ? 'missing' : 'set'], ['SMTP_FROM', 'empty'],
      ...(name === 'dndsheets' ? [['AI_MODEL', 'set', 'claude-sonnet-5-6', 'claude-sonnet-5-6 claude-opus-5-6 claude-haiku-5-5'],
        ['AI_EFFORT', 'default', '', 'low medium high xhigh max'], ['AI_DAILY_LIMIT', 'default']] : [])],
    history,
  };
}

/**
 * @typedef {object} Demo
 * @property {import('../admin/System.js').Runner} run
 * @property {import('../admin/System.js').HealthCheck} health
 * @property {() => Promise<import('../admin/System.js').HostNumbers>} host
 * @property {string[]} projects the names in /etc/cbvps/sites
 */

/**
 * Builds the made-up server in an empty folder.
 * @param {string} root
 * @param {number} now ms
 * @param {{ production?: boolean, calm?: boolean }} [options] calm: nothing wrong and nothing running
 * @returns {Demo}
 */
export function buildDemo(root, now, { production = false, calm = false } = {}) {
  const domain = production ? 'example.org' : 'staging.example.org';
  // In every state the page has a face for.
  const projects = [
    { name: 'dndsheets', port: 3001, state: 'waiting' },
    { name: 'shop', port: 3002, state: 'up' },
    { name: 'recipes', port: 3009, state: 'hold', branch: 'vps' },
    { name: 'ledger', port: 3003, state: 'down' },
    { name: 'notes', port: 3004, state: 'failed' },
    { name: 'tracker', port: 3008, state: 'rolledBack' },
    { name: 'photos', port: 3005, state: 'queued' },
    { name: 'blog', port: 3006, state: 'running' },
    { name: 'docs', port: 0, state: 'static' },
    { name: 'oldsite', port: 3010, state: 'parked' },
    { name: 'wiki', port: 3011, state: 'needs' },
    { name: 'newsite', port: 3007, state: 'never' },
  ].filter(({ state }) => !calm || ['waiting', 'up', 'hold', 'static', 'parked'].includes(state));
  writeRootFile(root, '/etc/cbvps/sites', `# One project per line\n${projects.map((p) => p.name).join('\n')}\n`);
  mkdirSync(join(root, '/var/spool/cbvps-admin'), { recursive: true });

  for (const { name, port, state, branch } of projects) {
    if (state === 'never') continue;
    if (state === 'needs') {
      writeStatus(root, name, {
        snapshot: { NAME: name, BRANCH: 'main', WAITING: '', AUTO_UPDATE: 'on', NEEDS: 'deploy/app.conf is missing', REPO_URL: '', UPDATED: iso(now - 40000) },
      });
      continue;
    }
    const files = projectFiles({ root, name, state, now, port, domain, branch });
    if (state === 'running') {
      const start = iso(now - 12000);
      files.running = ['deploy', 'timer', start];
      writeRootFile(root, `/var/log/cbvps/${name}/${logName(start)}`, '==> check\n==> checkout: a new release\n==> install\n==> test\n$ node --test\n✔ renders a post (8.2ms)\n');
    }
    writeStatus(root, name, files);
    if (state === 'queued') writeRootFile(root, `/var/spool/cbvps-admin/${name}`, 'restart\n');
    if (state === 'static' || state === 'parked') continue;
    writeMeasured(root, name, measured({
      name, now, site: String(files.snapshot?.SITE), down: state === 'down', watched: name === 'photos' ? 9 : 90,
      usual: { shop: 84, notes: 31 }[name] ?? 12, certificateDays: name === 'recipes' && !calm ? 9 : 62,
    }));
  }

  // cbvps itself: its own page, with a newer version waiting and the server's numbers.
  const own = [0, 1, 2, 3].map((index) => fakeHash(`cbvps-${index}`));
  /** @type {Array<Array<string | number>>} */
  const history = [[iso(now - 40 * DAY), 'timer', 'deploy', own[3], own[2], 'ok', '', 64]];
  for (const [at, from, to] of /** @type {Array<[number, string, string]>} */ ([[20 * DAY, own[2], own[1]], [6 * DAY, own[1], own[0]]])) {
    const start = iso(now - at);
    history.push([start, 'admin', 'deploy', from, to, 'ok', '', 21, '', logName(start)]);
    writeRootFile(root, `/var/log/cbvps/cbvps/${logName(start)}`, 'Installing v2.0.1\nThe new engine checked itself.\n');
  }
  writeStatus(root, 'cbvps', {
    snapshot: {
      NAME: 'cbvps', COMMIT: own[0], COMMIT_DATE: iso(now - 6 * DAY).replace('Z', '+00:00'), SUBJECT: 'Release v2.0.1',
      BRANCH: 'master', WAITING: 0, AUTO_UPDATE: production ? 'off' : 'on', HOLD: '', FAILED: '', REPO_URL: 'https://github.com/example/cbvps',
      SITE: domain, DEFAULT_SITE: 'shop', DOMAIN_SITE: 'shop', UPDATED: iso(now - 40000), VERSION: 'v2.0.1', LATEST: calm ? '' : 'v2.1.0', CHANNEL: 'stable',
      ENVIRONMENT: production ? 'production' : 'staging', DOMAIN: domain, ADMIN_ACCESS: 'web', BACKUPS: 1, ALERTS: 1, SETUP_NEEDED: '',
    },
    commits: own.map((hash, index) => [hash, iso(now - (index + 1) * 6 * DAY), `Release v2.0.${1 - index}`]),
    units: ['cbvps-deploy.service', 'cbvps-monitor.service', 'cbvps-backup.service', 'cbvps-updates.service', 'cbvps-admin-run.service', 'cbvps-admin.service', 'cbvps-admin-web.service'],
    backup: calm ? [iso(now - 9 * HOUR), 'ok', '7 projects, 41 MB new'] : [iso(now - 9 * HOUR), 'failed', 'notes: the backup hook failed'],
    updates: [iso(now - 12 * DAY), 'ok', '4 installed'],
    history,
  });
  writeMeasured(root, 'server', {
    checked: seconds(now - 20000), disk: { total: 40 * 1024 ** 3, free: (calm ? 27.5 : 5.6) * 1024 ** 3 },
    memory: { total: 4 * 1024 ** 3, free: 2.6 * 1024 ** 3 }, securityUpdates: calm ? 0 : 3, rebootNeeded: !calm,
  });

  const downPorts = projects.filter(({ state }) => state === 'down').map(({ port }) => port);
  const downUnits = projects.filter(({ state }) => state === 'down').map(({ name }) => `${name}.service`);
  /** @type {import('../admin/System.js').Runner} */
  const run = async (command, args) => {
    if (command === 'systemctl' && args[0] === 'show') {
      const active = downUnits.includes(args[1]) ? 'failed' : 'active';
      return { ok: true, stdout: `ActiveState=${active}\nSubState=${active === 'active' ? 'running' : 'failed'}\nStateChangeTimestamp=@${seconds(now - DAY)}\nNRestarts=0\nMemoryCurrent=83886080\n`, error: '' };
    }
    if (command === 'journalctl') {
      const unit = args[args.indexOf('-u') + 1];
      const count = Number(args[args.indexOf('-n') + 1]) || 12;
      if (args.includes('cat')) {
        return { ok: true, stdout: 'Listening on 127.0.0.1:3003\nError: SQLITE_CORRUPT: database disk image is malformed\n    at Database.prepare (file:///srv/ledger/current/server/Store.js:18:22)\n    at main (file:///srv/ledger/current/server/Server.js:9:3)\nledger.service: Main process exited, code=exited, status=1/FAILURE\nledger.service: Start request repeated too quickly.\nFailed to start ledger.service.\n', error: '' };
      }
      const lines = [];
      for (let index = Math.min(count, 40); index > 0; index -= 1) {
        const at = iso(now - index * MINUTE).replace('Z', '+0000');
        lines.push(`${at} vps ${unit}[1234]: ${index % 7 === 0 ? 'GET /healthz <b>200</b> & "fine"' : `line ${index} of the made-up log`}`);
      }
      return { ok: true, stdout: `${lines.join('\n')}\n`, error: '' };
    }
    return { ok: false, stdout: '', error: `${command}: not in the preview` };
  };

  return {
    run,
    health: async (port) => (downPorts.includes(port) ? { ok: false, detail: 'ECONNREFUSED' } : { ok: true, detail: '200' }),
    host: async () => ({
      disk: { total: 40 * 1024 ** 3, free: 27.5 * 1024 ** 3 },
      memory: { total: 4 * 1024 ** 3, free: 2.6 * 1024 ** 3 },
      load: [0.12, 0.08, 0.05],
      uptime: 12 * 86400 + 5 * 3600,
      rebootPending: false,
    }),
    projects: projects.map((project) => project.name),
  };
}
