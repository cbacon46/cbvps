// @ts-check
// A throwaway server for the engine's behaviour tests (host.md H16–H19): a root folder standing in for /, git repos
// standing in for GitHub, and stand-ins on PATH for systemctl, caddy, curl, setpriv, sudo, flock, getent and the
// commands add-site uses to make accounts. Every absolute path the engine and add-site use sits under CBVPS_ROOT, so nothing outside the
// folder is touched, even when the tests run as root on the VPS during the server repo's deploy.
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../../', import.meta.url));
export const ENGINE = join(REPO, 'engine', 'deploy.sh');
export const ADD_SITE = join(REPO, 'engine', 'add-site');
/** The start of a git SSH address that leads to the fake GitHub: `${FAKE_GITHUB}<name>.git`. */
export const FAKE_GITHUB = 'git@github.test:fake/';

// Each stand-in writes one line to the log per call, so tests can see what the engine asked for.
const STAND_INS = {
  systemctl: `echo "systemctl $*" >>"$CBVPS_TEST_LOG"`,
  // Fails validation when any Caddy file under the config's folder holds "invalid-directive".
  caddy: `echo "caddy $*" >>"$CBVPS_TEST_LOG"
if [ "$1" = validate ]; then
  while [ $# -gt 0 ]; do [ "$1" = --config ] && config=$2; shift; done
  if grep -rqs invalid-directive "$(dirname "$config")"; then echo "Error: unrecognized directive: invalid-directive" >&2; exit 1; fi
fi`,
  // Answers 200 unless the test made the health check fail. The URL is the last argument.
  curl: `for last; do :; done
echo "curl $last" >>"$CBVPS_TEST_LOG"
if [ -e "$CBVPS_TEST_STATE/health-fails" ]; then printf 000; else printf 200; fi`,
  // Runs the command as the test's own user, logging whom it was meant to run as.
  setpriv: `user=root
while [ $# -gt 0 ]; do
  case $1 in --reuid=*) user=\${1#--reuid=}; shift ;; --) shift; break ;; -*) shift ;; *) break ;; esac
done
echo "setpriv $user $1" >>"$CBVPS_TEST_LOG"
exec "$@"`,
  // The engine switches accounts with setpriv, so sudo is never expected; logged so a test can say so.
  sudo: `user=root
while [ $# -gt 0 ]; do
  case $1 in -u) user=$2; shift 2 ;; -H) shift ;; --) shift; break ;; *) break ;; esac
done
echo "sudo -u $user $1" >>"$CBVPS_TEST_LOG"
exec "$@"`,
  flock: `echo "flock $*" >>"$CBVPS_TEST_LOG"
if [ -e "$CBVPS_TEST_STATE/lock-busy" ] && [ "$1" = -n ]; then exit 1; fi`,
  sleep: ':',
  // Knows only the accounts a test made with addAccount().
  getent: `echo "getent $*" >>"$CBVPS_TEST_LOG"
if [ "$1" = passwd ] && [ -e "$CBVPS_TEST_STATE/account-$2" ]; then echo "$2:x:999:999::/nonexistent:/usr/sbin/nologin"; else exit 2; fi`,
  useradd: `echo "useradd $*" >>"$CBVPS_TEST_LOG"`,
  userdel: `echo "userdel $*" >>"$CBVPS_TEST_LOG"`,
  // Makes a key pair where -f says, or with -l prints a fingerprint.
  'ssh-keygen': `echo "ssh-keygen $*" >>"$CBVPS_TEST_LOG"
file= list=
while [ $# -gt 0 ]; do
  [ "$1" = -f ] && file=$2
  [ "$1" = -l ] && list=1
  shift
done
if [ -n "$list" ]; then
  echo "256 SHA256:stand-in (ED25519)"
elif [ -n "$file" ]; then
  echo "stand-in private key" >"$file"
  echo "ssh-ed25519 AAAASTANDIN" >"$file.pub"
fi`,
  'ssh-keyscan': `echo "ssh-keyscan $*" >>"$CBVPS_TEST_LOG"
echo "github.test ssh-ed25519 AAAASTANDIN"`,
};

/** @typedef {{ status: number | null, stdout: string, stderr: string, output: string, log: string[] }} Run */

export class FakeServer {
  constructor() {
    this.base = mkdtempSync(join(tmpdir(), 'cbvps-test-'));
    this.root = join(this.base, 'root');
    this.bin = join(this.base, 'bin');
    this.state = join(this.base, 'state');
    this.logFile = join(this.base, 'log');
    for (const dir of [this.root, this.bin, this.state, join(this.root, 'etc', 'cbvps')]) mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(STAND_INS)) {
      const file = join(this.bin, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
    }
    writeFileSync(join(this.root, 'etc', 'cbvps', 'sites'), '');
    writeFileSync(this.logFile, '');
  }

  remove() {
    rmSync(this.base, { recursive: true, force: true });
  }

  /** A path under the fake server's root, e.g. at('etc/caddy/Caddyfile'). @param {string} path */
  at(path) {
    return join(this.root, path);
  }

  /** @param {string} path */
  read(path) {
    return readFileSync(this.at(path), 'utf8');
  }

  /** @param {string} path */
  exists(path) {
    return existsSync(this.at(path));
  }

  /** @param {string} path @param {string} content */
  write(path, content) {
    mkdirSync(dirname(this.at(path)), { recursive: true });
    writeFileSync(this.at(path), content);
  }

  /** Makes later health checks fail (or pass again). @param {boolean} fails */
  healthFails(fails) {
    const file = join(this.state, 'health-fails');
    if (fails) writeFileSync(file, '');
    else rmSync(file, { force: true });
  }

  /** Makes the lock look taken by another deploy. */
  lockBusy() {
    writeFileSync(join(this.state, 'lock-busy'), '');
  }

  /** Uses this computer's own flock and sleep in place of the stand-ins, to test what really holds the lock. */
  realLock() {
    for (const name of ['flock', 'sleep']) rmSync(join(this.bin, name), { force: true });
  }

  /** Makes an account exist, as far as getent can tell. @param {string} name */
  addAccount(name) {
    writeFileSync(join(this.state, `account-${name}`), '');
  }

  /** The user the tests run as, named as `stat -c %U` names a file's owner. */
  get user() {
    const file = this.logFile.replaceAll('\\', '/');
    const result = spawnSync('bash', ['-c', 'stat -c %U -- "$1"', 'user', file], { encoding: 'utf8' });
    return result.stdout.trim();
  }

  /**
   * Leaves a request from the admin page in its spool folder (admin.md §3.3).
   * @param {string} name @param {string} content
   */
  request(name, content) {
    this.write(`var/spool/cbvps-admin/${name}`, content);
  }

  /** A status folder's snapshot (admin.md §3.1) as an object. @param {string} name @returns {Record<string, string>} */
  snapshot(name) {
    const lines = this.read(`var/lib/cbvps/status/${name}/snapshot`).split('\n').filter(Boolean);
    return Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  }

  /**
   * A project's history (admin.md §3.2), oldest first, each line as its fields.
   * @param {string} name
   * @returns {{ start: string, trigger: string, action: string, from: string, to: string, result: string, step: string, seconds: string }[]}
   */
  history(name) {
    if (!this.exists(`var/lib/cbvps/status/${name}/history`)) return [];
    return this.read(`var/lib/cbvps/status/${name}/history`).split('\n').filter(Boolean).map((line) => {
      const [start, trigger, action, from, to, result, step, seconds] = line.split('\t');
      return { start, trigger, action, from, to, result, step, seconds };
    });
  }

  get env() {
    const env = { ...process.env };
    // Under `node --test`, a nested `node --test` (a project's or the server repo's tests) would report to this run.
    delete env.NODE_TEST_CONTEXT;
    // On the server these tests run inside the engine's own deploy, which exports CBVPS_TRIGGER and CBVPS_LOCK_HELD:
    // the engine under test must not inherit them, or every deploy it makes looks like the timer's.
    for (const key of Object.keys(env)) {
      if (key.startsWith('CBVPS_')) delete env[key];
    }
    // Forward slashes, for Git Bash when these run on Windows.
    const slashes = (/** @type {string} */ path) => path.replaceAll('\\', '/');
    return {
      ...env,
      PATH: `${this.bin}${delimiter}${process.env.PATH}`,
      CBVPS_ROOT: slashes(this.root),
      CBVPS_TEST_LOG: slashes(this.logFile),
      CBVPS_TEST_STATE: slashes(this.state),
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      // add-site takes only SSH addresses: git reads this one from the fake GitHub's folder (FAKE_GITHUB).
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${slashes(join(this.base, 'origins'))}/.insteadOf`,
      GIT_CONFIG_VALUE_0: FAKE_GITHUB,
    };
  }

  /**
   * Runs a script with bash and returns its output, plus the stand-ins' log lines from this run only.
   * @param {string} script @param {string[]} args @param {{ input?: string, env?: Record<string, string> }} [options]
   * @returns {Run}
   */
  runScript(script, args, options = {}) {
    writeFileSync(this.logFile, '');
    const result = spawnSync('bash', [script, ...args], {
      env: { ...this.env, ...options.env },
      encoding: 'utf8',
      input: options.input ?? '',
      timeout: 120_000,
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      output: result.stdout + result.stderr,
      log: readFileSync(this.logFile, 'utf8').split('\n').filter(Boolean),
    };
  }

  /** Runs the engine: deploy.sh with these arguments. @param {string[]} args */
  deploy(...args) {
    return this.runScript(ENGINE, args);
  }

  /**
   * Runs the engine with more environment, e.g. CBVPS_TEST_ADMIN_ACCOUNT for the request handler.
   * @param {Record<string, string>} env @param {string[]} args
   */
  deployWith(env, ...args) {
    return this.runScript(ENGINE, args, { env });
  }

  /** @param {string} cwd @param {string[]} args */
  git(cwd, ...args) {
    const result = spawnSync('git', ['-c', 'init.defaultBranch=master', ...args], { cwd, env: this.env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`);
    return result.stdout.trim();
  }

  /**
   * Makes a project as add-site would leave it: a repo on the fake GitHub with a deploy/ folder (host.md §3), cloned to
   * /srv/<name>, its env file and state folder, and its name in /etc/cbvps/sites.
   * A static project (H24) has no port, no service and no hooks.
   * @param {string} name
   * @param {{ port?: number, envPort?: number, files?: Record<string, string | null>, static?: boolean }} [options]
   */
  addProject(name, { port = 3101, envPort = port, files = {}, static: isStatic = false } = {}) {
    this.addOrigin(name, { port, files, static: isStatic });
    this.git(this.base, 'clone', '-q', join(this.base, 'origins', `${name}.git`), this.at(`srv/${name}`));
    this.write(`etc/${name}/env`, isStatic ? '' : `PORT=${envPort}\nHOST=127.0.0.1\nGREETING=hello from the env file\n`);
    mkdirSync(this.at(`var/lib/${name}/deploy`), { recursive: true });
    this.write('etc/cbvps/sites', `${this.read('etc/cbvps/sites')}${name}\n`);
    return this.head(name);
  }

  /**
   * Makes only a project's repo on the fake GitHub, for add-site to clone from `${FAKE_GITHUB}<name>.git`.
   * @param {string} name
   * @param {{ port?: number, files?: Record<string, string | null>, static?: boolean }} [options]
   */
  addOrigin(name, { port = 3101, files = {}, static: isStatic = false } = {}) {
    const work = this.#newOrigin(name);
    this.#writeFiles(work, { ...(isStatic ? staticFiles(name) : projectFiles(name, port)), ...files });
    this.git(work, 'add', '-A');
    this.git(work, 'commit', '-q', '-m', 'First commit');
    this.git(work, 'push', '-q', 'origin', 'master');
  }

  /** Installs this repo's engine where add-site runs it for a project's first deploy. */
  installEngine() {
    this.write('usr/local/lib/cbvps/deploy.sh', readFileSync(ENGINE, 'utf8'));
  }

  /**
   * Makes the server repo at /srv/cbvps from this repo's engine and host files, with one test of its own, so its
   * deploy doesn't run these tests again.
   */
  addServerRepo() {
    const work = this.#newOrigin('cbvps');
    for (const path of ['engine', 'host', '.gitattributes']) cpSync(join(REPO, path), join(work, path), { recursive: true });
    this.#writeFiles(work, {
      'package.json': '{ "type": "module" }\n',
      'test/Ok.test.js': "import { test } from 'node:test';\ntest('ok', () => {});\n",
    });
    this.git(work, 'add', '-A');
    this.git(work, 'commit', '-q', '-m', 'First commit');
    this.git(work, 'push', '-q', 'origin', 'master');
    this.git(this.base, 'clone', '-q', join(this.base, 'origins', 'cbvps.git'), this.at('srv/cbvps'));
    return this.head('cbvps');
  }

  /**
   * Gives the server repo the admin page's three units and their engine/files lines (admin.md A21), as stand-ins for
   * any this repo doesn't have yet, in a new commit, so the timer deploys it. Returns the commit.
   */
  addAdminUnits() {
    const work = join(this.base, 'work', 'cbvps');
    let manifest = readFileSync(join(work, 'engine', 'files'), 'utf8');
    /** @type {Record<string, string>} */
    const files = {};
    for (const unit of ['cbvps-admin.service', 'cbvps-admin-run.path', 'cbvps-admin-run.service']) {
      if (!existsSync(join(work, 'engine', unit))) files[`engine/${unit}`] = `[Unit]\nDescription=Stand-in for ${unit}\n`;
      if (!manifest.includes(`engine/${unit} `)) manifest += `engine/${unit} etc/systemd/system/${unit} 644\n`;
    }
    files['engine/files'] = manifest;
    // Once this repo has the real units, addServerRepo copied them already; the commit still moves master.
    files['docs/admin.md'] = '# The admin page\n';
    return this.commit('cbvps', files, 'Add the admin page\'s units');
  }

  /**
   * Commits to a repo on the fake GitHub; null deletes a file. Returns the new commit.
   * @param {string} name @param {Record<string, string | null>} files @param {string} [message]
   */
  commit(name, files, message = 'Change') {
    const work = join(this.base, 'work', name);
    this.#writeFiles(work, files);
    this.git(work, 'add', '-A');
    this.git(work, 'commit', '-q', '-m', message);
    this.git(work, 'push', '-q', 'origin', 'master');
    return this.git(work, 'rev-parse', 'HEAD');
  }

  /** The commit checked out on the server. @param {string} name */
  head(name) {
    return this.git(this.at(`srv/${name}`), 'rev-parse', 'HEAD');
  }

  /** @param {string} name */
  #newOrigin(name) {
    const origin = join(this.base, 'origins', `${name}.git`);
    const work = join(this.base, 'work', name);
    mkdirSync(origin, { recursive: true });
    this.git(origin, 'init', '-q', '--bare');
    this.git(this.base, 'clone', '-q', origin, work);
    return work;
  }

  /** @param {string} dir @param {Record<string, string | null>} files */
  #writeFiles(dir, files) {
    for (const [path, content] of Object.entries(files)) {
      const file = join(dir, path);
      if (content === null) {
        rmSync(file, { force: true });
      } else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
    }
  }
}

/**
 * A small project meeting the contract. Its hooks log what they see; its tests fail while a file named tests-fail
 * exists. @param {string} name @param {number} port
 * @returns {Record<string, string>}
 */
function projectFiles(name, port) {
  const logHook = (hook) =>
    `echo "hook ${hook} in $(basename "$PWD") from=\${DEPLOY_FROM:0:7} to=\${DEPLOY_TO:0:7} keep=$KEEP_BACKUPS port=$PORT" >>"$CBVPS_TEST_LOG"\n`;
  return {
    'package.json': '{ "engines": { "node": ">=18" } }\n',
    'deploy/site.conf': `NAME=${name}\nBRANCH=master\nPORT=${port}\nHEALTH_PATH=/healthz\nKEEP_BACKUPS=3\n`,
    'deploy/hooks/backup': logHook('backup'),
    'deploy/hooks/install': logHook('install'),
    'deploy/hooks/test': `${logHook('test')}test ! -e tests-fail\n`,
    'deploy/hooks/migrate': logHook('migrate'),
    [`deploy/files/etc/systemd/system/${name}.service`]: `[Service]\nExecStart=/usr/bin/node server.js\n\n[Install]\nWantedBy=multi-user.target\n`,
    [`deploy/files/etc/caddy/sites/${name}.caddy`]: `${name}.example.com {\n\timport common\n\treverse_proxy 127.0.0.1:${port}\n}\n`,
  };
}

/**
 * A static project (H24): no PORT or HEALTH_PATH, no service and no hooks; its Caddy site file serves public/.
 * @param {string} name
 * @returns {Record<string, string>}
 */
function staticFiles(name) {
  return {
    'deploy/site.conf': `NAME=${name}\nBRANCH=master\n`,
    [`deploy/files/etc/caddy/sites/${name}.caddy`]: `${name}.example.com {\n\timport common\n\troot * /srv/${name}/public\n\tfile_server\n}\n`,
    'public/Index.html': '<!DOCTYPE html>\n<title>Static</title>\n',
  };
}
