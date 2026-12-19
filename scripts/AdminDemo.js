// @ts-check
// A made-up server for the admin page (admin.md A20): a throwaway root folder with the files the engine writes
// (§3.1, §3.2) for the server repo and a project in every state, and stand-ins for systemctl, journalctl, the health
// check and the host's numbers. `npm run preview:admin` serves it; test/Admin.test.js renders it.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A made-up 40-hex commit hash.
 * @param {string} seed
 */
export function fakeHash(seed) {
  return createHash('sha1').update(seed).digest('hex');
}

/** @param {number} ms */
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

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

/**
 * @typedef {object} StatusFiles
 * @property {Record<string, string | number>} [snapshot]
 * @property {Array<[string, string, string]>} [commits] hash, date, subject
 * @property {string[]} [units]
 * @property {Array<Array<string | number>>} [history] oldest first, the eight fields of §3.2
 * @property {[string, string, string]} [running] action, trigger, start
 */

/**
 * Writes a status folder as the engine does (§3.1, §3.2).
 * @param {string} root
 * @param {string} name
 * @param {StatusFiles} files
 */
export function writeStatus(root, name, files) {
  const folder = `/var/lib/cbvps/status/${name}`;
  mkdirSync(join(root, folder), { recursive: true });
  if (files.snapshot) {
    const text = Object.entries(files.snapshot).map(([key, value]) => `${key}=${value}\n`).join('');
    writeRootFile(root, `${folder}/snapshot`, text);
  }
  if (files.commits) writeRootFile(root, `${folder}/commits`, files.commits.map((line) => `${line.join('\t')}\n`).join(''));
  if (files.units) writeRootFile(root, `${folder}/units`, files.units.map((unit) => `${unit}\n`).join(''));
  if (files.history) writeRootFile(root, `${folder}/history`, files.history.map((line) => `${line.join('\t')}\n`).join(''));
  if (files.running) writeRootFile(root, `${folder}/running`, `${files.running.join('\t')}\n`);
}

/**
 * A project's status files, made up around a clock.
 * @param {object} project
 * @param {string} project.name
 * @param {number} project.now
 * @param {number} project.port
 * @param {string} [project.branch]
 * @param {number} [project.deployed] how many of its commits are deployed (the rest are waiting)
 * @param {'hold' | 'failed'} [project.marker]
 * @returns {StatusFiles}
 */
function projectFiles({ name, now, port, branch = 'master', deployed = 6, marker }) {
  const subjects = [
    'Add the character sheet export',
    'Fix the spell slot <table> on small screens',
    'Update dependencies',
    'Show the level-up summary',
    'Tidy the save dialog & its "Cancel" button',
    'Speed up the first load',
    'Add a health check',
    'Start the project',
  ];
  const commits = subjects.map((subject, index) => {
    const hash = fakeHash(`${name}-${index}`);
    return /** @type {[string, string, string]} */ ([hash, iso(now - (index + 1) * 86400000), subject]);
  });
  const waiting = commits.length - deployed;
  const current = commits[waiting];
  const previous = commits[waiting + 1] ?? current;
  const older = commits[waiting + 2] ?? previous;
  /** @type {Array<Array<string | number>>} */
  const history = [
    [iso(now - 5 * 86400000), 'timer', 'deploy', older[0], previous[0], 'ok', '', 41],
    [iso(now - 3 * 86400000), 'hand', 'deploy', previous[0], previous[0], 'ok', '', 38],
    [iso(now - 2 * 86400000), 'admin', 'restart', previous[0], previous[0], 'ok', '', 3],
    [iso(now - 86400000), 'timer', 'deploy', previous[0], current[0], 'ok', '', 44],
  ];
  let hold = '';
  let failed = '';
  if (marker === 'hold') {
    hold = current[0];
    history.push([iso(now - 3600000), 'admin', 'rollback', commits[0][0], current[0], 'ok', '', 52]);
  }
  if (marker === 'failed') {
    failed = commits[0][0];
    history.push([iso(now - 1800000), 'timer', 'deploy', current[0], commits[0][0], 'failed', 'test', 27]);
  }
  return {
    snapshot: {
      NAME: name,
      COMMIT: current[0],
      COMMIT_DATE: current[1].replace('Z', '+00:00'),
      SUBJECT: current[2],
      BRANCH: branch,
      PORT: port,
      HEALTH_PATH: '/healthz',
      WAITING: waiting,
      HOLD: hold,
      FAILED: failed,
      UPDATED: iso(now - 40000),
    },
    commits,
    units: [`${name}.service`, `${name}-backup.service`, `${name}-backup.timer`],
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
 * @returns {Demo}
 */
export function buildDemo(root, now) {
  // In every state the preview shows (admin.md §5): up, down, on hold, failed, never deployed, queued, running.
  const projects = [
    { name: 'dndsheets', port: 3001, state: 'up' },
    { name: 'finnequipment', port: 3002, state: 'hold', branch: 'vps' },
    { name: 'ledger', port: 3003, state: 'down' },
    { name: 'notes', port: 3004, state: 'failed' },
    { name: 'photos', port: 3005, state: 'queued' },
    { name: 'blog', port: 3006, state: 'running' },
    { name: 'newsite', port: 3007, state: 'never' },
  ];
  writeRootFile(root, '/etc/cbvps/sites', `# One project per line\n${projects.map((p) => p.name).join('\n')}\n`);
  mkdirSync(join(root, '/var/spool/cbvps-admin'), { recursive: true });
  /** @type {Record<string, string>} unit: ActiveState */
  const services = {};
  /** @type {Record<number, import('../admin/System.js').Health>} */
  const healthByPort = {};

  for (const project of projects) {
    services[`${project.name}.service`] = project.state === 'down' ? 'failed' : 'active';
    healthByPort[project.port] = project.state === 'down'
      ? { ok: false, detail: 'ECONNREFUSED' }
      : { ok: true, detail: '200' };
    if (project.state === 'never') continue;
    const files = projectFiles({
      name: project.name,
      now,
      port: project.port,
      branch: project.branch,
      deployed: project.state === 'up' ? 8 : 6,
      marker: project.state === 'hold' ? 'hold' : project.state === 'failed' ? 'failed' : undefined,
    });
    if (project.state === 'running') files.running = ['deploy', 'timer', iso(now - 12000)];
    writeStatus(root, project.name, files);
    if (project.state === 'queued') writeRootFile(root, `/var/spool/cbvps-admin/${project.name}`, 'restart\n');
  }

  // The server repo (A13): its own commit, history and the deploy's units.
  const server = [0, 1, 2, 3].map((index) => fakeHash(`cbvps-${index}`));
  writeStatus(root, 'cbvps', {
    snapshot: {
      NAME: 'cbvps',
      COMMIT: server[0],
      COMMIT_DATE: iso(now - 7200000).replace('Z', '+00:00'),
      SUBJECT: 'Add the admin page',
      BRANCH: 'master',
      WAITING: 0,
      FAILED: '',
      UPDATED: iso(now - 40000),
    },
    commits: server.map((hash, index) => [hash, iso(now - (index + 1) * 7200000), `Server change ${4 - index}`]),
    units: ['cbvps-deploy.service', 'cbvps-deploy.timer', 'cbvps-admin.service', 'cbvps-admin-run.path', 'cbvps-admin-run.service'],
    history: [
      [iso(now - 30000000), 'timer', 'deploy', server[3], server[2], 'ok', '', 64],
      [iso(now - 20000000), 'timer', 'deploy', server[2], server[1], 'failed', 'test', 58],
      [iso(now - 7000000), 'hand', 'deploy', server[2], server[0], 'ok', '', 71],
    ],
  });
  services['cbvps-deploy.timer'] = 'active';

  /** @type {import('../admin/System.js').Runner} */
  const run = async (command, args) => {
    if (command === 'systemctl' && args[0] === 'show') {
      const unit = args[1];
      if (unit === 'cbvps-deploy.timer' && args.includes('--property=LastTriggerUSec')) {
        return { ok: true, stdout: `LastTriggerUSec=@${Math.floor((now - 20000) / 1000)}\n`, error: '' };
      }
      const active = services[unit];
      const stdout = active
        ? `LoadState=loaded\nActiveState=${active}\nSubState=${active === 'active' ? 'running' : 'failed'}\nStateChangeTimestamp=@${Math.floor((now - 86400000) / 1000)}\n`
        : 'LoadState=not-found\nActiveState=inactive\nSubState=dead\nStateChangeTimestamp=\n';
      return { ok: true, stdout, error: '' };
    }
    if (command === 'journalctl') {
      const unitIndex = args.indexOf('-u');
      const unit = args[unitIndex + 1];
      const count = Number(args[args.indexOf('-n') + 1]) || 12;
      const lines = [];
      for (let index = Math.min(count, 40); index > 0; index -= 1) {
        const at = iso(now - index * 60000).replace('Z', '+0000');
        lines.push(`${at} vps ${unit}[1234]: ${index % 7 === 0 ? 'GET /healthz <b>200</b> & "fine"' : `line ${index} of the made-up log`}`);
      }
      return { ok: true, stdout: `${lines.join('\n')}\n`, error: '' };
    }
    return { ok: false, stdout: '', error: `${command}: not in the preview` };
  };

  return {
    run,
    health: async (port) => healthByPort[port] ?? { ok: false, detail: 'ECONNREFUSED' },
    host: async () => ({
      disk: { total: 40 * 1024 ** 3, free: 27.5 * 1024 ** 3 },
      memory: { total: 4 * 1024 ** 3, free: 2.6 * 1024 ** 3 },
      load: [0.12, 0.08, 0.05],
      uptime: 12 * 86400 + 5 * 3600,
      rebootPending: true,
      timerLastRun: now - 20000,
      timerText: '',
    }),
    projects: projects.map((project) => project.name),
  };
}
