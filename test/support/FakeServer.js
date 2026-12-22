// @ts-check
// A throwaway server for the engine's behaviour tests: a root folder standing in for /, git repos standing in for
// GitHub, and stand-ins on PATH for systemctl, caddy, curl, setpriv, sudo, flock, getent, restic and the commands that
// make and delete accounts and keys. Every absolute path the engine and add-site use sits under CBVPS_ROOT, so nothing
// outside the folder is touched, even when the tests run as root.
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync,
} from 'node:fs';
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
  // Caddy's reload fails like the real one when its API isn't where the new Caddyfile says; a restart moves it there.
  systemctl: `echo "systemctl $*" >>"$CBVPS_TEST_LOG"
api=\${CBVPS_ROOT:?}/run/caddy/admin.sock
case $* in
  # Runs the unit when a test says so (updatesUnitRuns), and forgets about it, as after a restart of systemd.
  'start --no-block cbvps-updates.service')
    if [ -e "$CBVPS_TEST_STATE/updates-unit" ]; then bash "$CBVPS_ROOT/usr/local/lib/cbvps/deploy.sh" --install-updates || true; fi ;;
  'restart caddy'|'reload caddy'|'reload-or-restart caddy')
    wanted=; has=
    if grep -qs 'admin unix//run/caddy/admin.sock' "$CBVPS_ROOT/etc/caddy/Caddyfile"; then wanted=1; fi
    if [ -e "$api" ]; then has=1; fi
    if [ "$wanted" != "$has" ]; then
      if [ "$1" != restart ]; then echo 'Caddy: connection refused' >&2; exit 1; fi
      if [ -n "$wanted" ]; then mkdir -p "\${api%/*}" && : >"$api"; else rm -f "$api"; fi
    fi ;;
esac`,
  // Fails validation when any Caddy file under the config's folder holds "invalid-directive".
  caddy: `echo "caddy $*" >>"$CBVPS_TEST_LOG"
if [ "$1" = validate ]; then
  while [ $# -gt 0 ]; do [ "$1" = --config ] && config=$2; shift; done
  if grep -rqs invalid-directive "$(dirname "$config")"; then echo "Error: unrecognized directive: invalid-directive" >&2; exit 1; fi
fi
if [ "$1" = hash-password ]; then echo '$2a$14$standin.hash'; fi`,
  // Answers 200 unless the test made the health check fail. The URL is the last argument.
  curl: `for last; do :; done
echo "curl $last" >>"$CBVPS_TEST_LOG"
if [ -e "$CBVPS_TEST_STATE/health-fails" ]; then printf 000; exit; fi
# health-fails-for holds a commit: only a release of it is unhealthy.
if [ -e "$CBVPS_TEST_STATE/health-fails-for" ] && readlink "$CBVPS_ROOT"/srv/*/current | grep -q "$(cat "$CBVPS_TEST_STATE/health-fails-for")"; then printf 000; else printf 200; fi`,
  // Takes every calendar time that doesn't say nonsense.
  'systemd-analyze': `case "$*" in *nonsense*) exit 1 ;; esac`,
  // The ports something listens on, one per line in the state folder's listening file.
  ss: `[ -e "$CBVPS_TEST_STATE/listening" ] && sed 's/^/LISTEN 0 511 127.0.0.1:/; s/$/ 0.0.0.0:*/' "$CBVPS_TEST_STATE/listening" || true`,
  // The updates waiting are the lines of the state folder's updates file; unattended-upgrade installs them all, unless
  // updates-held says how many it leaves, or updates-fail that it fails.
  'apt-get': `echo "apt-get $*" >>"$CBVPS_TEST_LOG"
case " $* " in
  *' dist-upgrade '*) cat "$CBVPS_TEST_STATE/updates" 2>/dev/null || true ;;
  *) [ ! -e "$CBVPS_TEST_STATE/lists-fail" ] ;;
esac`,
  'unattended-upgrade': `echo "unattended-upgrade $*" >>"$CBVPS_TEST_LOG"
[ -e "$CBVPS_TEST_STATE/updates-fail" ] && exit 1
left=$(tail -n "$(cat "$CBVPS_TEST_STATE/updates-held" 2>/dev/null || echo 0)" "$CBVPS_TEST_STATE/updates" 2>/dev/null)
printf '%s' "\${left:+$left
}" >"$CBVPS_TEST_STATE/updates"`,
  // Keeps each tag's newest backup as a plain copy, in the folder RESTIC_REPOSITORY names.
  restic: `echo "restic $* password=$RESTIC_PASSWORD" >>"$CBVPS_TEST_LOG"
[ "$1" = --quiet ] && shift
command=$1; shift
[ -e "$CBVPS_TEST_STATE/restic-fails" ] && [ "$command" != init ] && exit 1
case $command in
  cat) test -e "$RESTIC_REPOSITORY/config" ;;
  init) mkdir -p "$RESTIC_REPOSITORY" && touch "$RESTIC_REPOSITORY/config" ;;
  backup)
    while [ $# -gt 0 ]; do
      case $1 in
        --tag) tag=$2; shift 2; rm -rf "$RESTIC_REPOSITORY/$tag"; mkdir -p "$RESTIC_REPOSITORY/$tag" ;;
        --exclude) shift 2 ;;
        *) mkdir -p "$RESTIC_REPOSITORY/$tag$(dirname "$1")" && cp -a "$1" "$RESTIC_REPOSITORY/$tag$1"; shift ;;
      esac
    done ;;
  restore)
    while [ $# -gt 0 ]; do
      case $1 in --tag) tag=$2; shift ;; --target) target=$2; shift ;; esac
      shift
    done
    test -e "$RESTIC_REPOSITORY/$tag" && mkdir -p "$target" && cp -a "$RESTIC_REPOSITORY/$tag/." "$target/" ;;
esac`,
  // Runs the command as the test's own user, logging whom it was meant to run as.
  setpriv: `user=root
while [ $# -gt 0 ]; do
  case $1 in --reuid=*) user=\${1#--reuid=}; shift ;; --) shift; break ;; -*) shift ;; *) break ;; esac
done
echo "setpriv $user $1" >>"$CBVPS_TEST_LOG"
exec "$@"`,
  // Runs a hook as its unit would, for as long as it says. What a hook leaves running, only the real one ends.
  'systemd-run': `dir=/ limit=60
echo "systemd-run $*" | head -n 1 >>"$CBVPS_TEST_LOG"
while [ $# -gt 0 ]; do
  case $1 in
    -p) case $2 in WorkingDirectory=*) dir=\${2#*=} ;; RuntimeMaxSec=*) limit=\${2#*=} ;; esac; shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
cd "$dir" && exec timeout --kill-after=10 "$limit" "$@"`,
  pkill: `echo "pkill $*" >>"$CBVPS_TEST_LOG"; exit 1`,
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
  // Checking a signature (-Y) is the real one's job.
  'ssh-keygen': `case " $* " in *" -Y "*) PATH=\${PATH#*:} exec ssh-keygen "$@" ;; esac
echo "ssh-keygen $*" >>"$CBVPS_TEST_LOG"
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
    writeFileSync(join(this.root, 'etc', 'cbvps', 'setup-version'), '2\n');
    this.hostConf();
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

  /**
   * Writes /etc/cbvps/host.conf, with these settings changed or added.
   * @param {Record<string, string>} [changes]
   */
  hostConf(changes = {}) {
    const conf = { ADMIN_USER: 'me', DOMAIN: 'example.org', CERT_EMAIL: 'me@example.org', CHANNEL: 'edge', ...changes };
    this.write('etc/cbvps/host.conf', Object.entries(conf).map(([key, value]) => `${key}=${value}\n`).join(''));
  }

  /** Makes health checks fail only while a release of this commit is the current one. @param {string} commit */
  healthFailsFor(commit) {
    writeFileSync(join(this.state, 'health-fails-for'), commit);
  }

  /** Makes later health checks fail (or pass again). @param {boolean} fails */
  healthFails(fails) {
    const file = join(this.state, 'health-fails');
    if (fails) writeFileSync(file, '');
    else rmSync(file, { force: true });
  }

  /** Has systemctl run the updates unit when it is started. */
  updatesUnitRuns() {
    writeFileSync(join(this.state, 'updates-unit'), '');
  }

  /**
   * Makes security updates wait, and says what installing them does.
   * @param {number} count @param {{ held?: number, fails?: boolean, listsFail?: boolean }} [how]
   */
  securityUpdates(count, { held = 0, fails = false, listsFail = false } = {}) {
    const line = (/** @type {number} */ index) => `Inst lib${index} [1] (2 Ubuntu:26.04/resolute-updates, Ubuntu:26.04/resolute-security [amd64])\n`;
    writeFileSync(join(this.state, 'updates'), `Inst other [1] (2 Ubuntu:26.04/resolute-updates [amd64])\n${Array.from({ length: count }, (_, index) => line(index)).join('')}`);
    writeFileSync(join(this.state, 'updates-held'), String(held));
    for (const [file, on] of /** @type {[string, boolean][]} */ ([['updates-fail', fails], ['lists-fail', listsFail]])) {
      if (on) writeFileSync(join(this.state, file), '');
      else rmSync(join(this.state, file), { force: true });
    }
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
   * @returns {{ start: string, trigger: string, action: string, from: string, to: string, result: string, step: string, seconds: string, note: string, log: string }[]}
   */
  history(name) {
    if (!this.exists(`var/lib/cbvps/status/${name}/history`)) return [];
    return this.read(`var/lib/cbvps/status/${name}/history`).split('\n').filter(Boolean).map((line) => {
      const [start, trigger, action, from, to, result, step, seconds, note, log] = line.split('\t');
      return { start, trigger, action, from, to, result, step, seconds, note, log };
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
      // Not the git settings of whoever runs the tests.
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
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
   * Makes a project as add-site would leave it before its first deploy: a repo on the fake GitHub, its settings and
   * data folder, and its name in /etc/cbvps/sites. Then deploys it, unless deploy is false. Returns its commit.
   * @param {string} name
   * @param {{ port?: number, env?: string, files?: Record<string, string | null>, static?: boolean, deploy?: boolean,
   *   settings?: Record<string, string> }} [options]
   */
  addProject(name, { port = 3101, env = 'GREETING=hello from the env file\n', files = {}, static: isStatic = false, deploy = true, settings = {} } = {}) {
    this.addOrigin(name, { files, static: isStatic });
    this.write(`etc/${name}/env`, env);
    mkdirSync(this.at(`var/lib/${name}`), { recursive: true });
    const conf = { REPO: join(this.base, 'origins', `${name}.git`), BRANCH: 'master', PORT: String(port), ...settings };
    this.write(`etc/cbvps/projects/${name}.conf`, Object.entries(conf).map(([key, value]) => `${key}=${value}\n`).join(''));
    this.write('etc/cbvps/sites', `${this.read('etc/cbvps/sites')}${name}\n`);
    const commit = this.git(join(this.base, 'work', name), 'rev-parse', 'HEAD');
    if (deploy) {
      const run = this.deploy(name);
      if (run.status !== 0) throw new Error(`The first deploy of ${name} failed:\n${run.output}`);
    }
    return commit;
  }

  /**
   * Makes only a project's repo on the fake GitHub, for add-site to clone from `${FAKE_GITHUB}<name>.git`.
   * @param {string} name
   * @param {{ files?: Record<string, string | null>, static?: boolean }} [options]
   */
  addOrigin(name, { files = {}, static: isStatic = false } = {}) {
    const work = this.#newOrigin(name);
    this.#writeFiles(work, { ...(isStatic ? staticFiles(name) : projectFiles(name)), ...files });
    this.git(work, 'add', '-A');
    this.git(work, 'commit', '-q', '-m', 'First commit');
    this.git(work, 'push', '-q', 'origin', 'master');
  }

  /** Installs this repo's engine and commands, where the commands look for them. */
  installEngine() {
    const files = readFileSync(join(REPO, 'engine', 'files'), 'utf8').split('\n').filter((line) => /^(engine|host)\//.test(line));
    for (const line of files) {
      const [source, destination] = line.split(' ');
      if (destination.startsWith('usr/')) this.write(destination, readFileSync(join(REPO, source), 'utf8'));
    }
  }

  /**
   * Makes cbvps's own repo on the fake GitHub from this repo's files, and clones it to /srv/cbvps. Returns the commit.
   */
  addServerRepo() {
    const work = this.#newOrigin('cbvps');
    for (const path of ['engine', 'host', 'public', '.gitattributes']) cpSync(join(REPO, path), join(work, path), { recursive: true });
    this.git(work, 'add', '-A');
    this.git(work, 'commit', '-q', '-m', 'First commit');
    this.git(work, 'push', '-q', 'origin', 'master');
    this.git(this.base, 'clone', '-q', join(this.base, 'origins', 'cbvps.git'), this.at('srv/cbvps'));
    return this.serverHead();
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

  /** The commit a project runs, from its `current` link, or '' when nothing is deployed. @param {string} name */
  head(name) {
    return this.current(name).split('-')[0];
  }

  /** The release folder `current` leads to, or ''. @param {string} name */
  current(name) {
    try {
      return readlinkSync(this.at(`srv/${name}/current`)).replace('releases/', '');
    } catch {
      return '';
    }
  }

  /** The release folders there are, oldest first. @param {string} name */
  releases(name) {
    return readdirSync(this.at(`srv/${name}/releases`)).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]));
  }

  /** Makes a signing key for this test. @param {string} name @returns {string} its public half */
  signingKey(name) {
    const file = join(this.base, name);
    const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', file], { encoding: 'utf8' });
    if (made.status !== 0) throw new Error(made.stderr);
    return readFileSync(`${file}.pub`, 'utf8').trim();
  }

  /**
   * Tags the newest commit of cbvps's repo and pushes the tag. Without a key it is an ordinary tag.
   * @param {string} version @param {string} [key] a name given to signingKey
   */
  tagVersion(version, key) {
    const work = join(this.base, 'work', 'cbvps');
    const how = key ? ['-c', 'gpg.format=ssh', '-c', `user.signingKey=${join(this.base, key)}`, 'tag', '-s'] : ['tag', '-a'];
    // This computer's own ssh-keygen signs, not the stand-in.
    const result = spawnSync('git', [...how, version, '-m', version], { cwd: work, env: { ...this.env, PATH: process.env.PATH }, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    this.git(work, 'push', '-q', 'origin', `refs/tags/${version}`);
  }

  /** The commit of cbvps that is installed. */
  serverHead() {
    return this.git(this.at('srv/cbvps'), 'rev-parse', 'HEAD');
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
 * A small project (docs/projects.md). Its hooks log what they see; its tests fail while a file named tests-fail exists.
 * @param {string} name
 * @returns {Record<string, string>}
 */
function projectFiles(name) {
  const logHook = (/** @type {string} */ hook) =>
    `echo "hook ${hook} in $(basename "$PWD" | cut -c1-7) from=\${DEPLOY_FROM:0:7} to=\${DEPLOY_TO:0:7} keep=$KEEP_BACKUPS port=$PORT" >>"$CBVPS_TEST_LOG"\n`;
  return {
    'package.json': '{ "engines": { "node": ">=18" } }\n',
    'deploy/app.conf': `NAME=${name}\nTITLE=The ${name}\nSTART=node server.js\nKEEP_BACKUPS=3\n`,
    'deploy/hooks/backup': logHook('backup'),
    'deploy/hooks/install': logHook('install'),
    'deploy/hooks/test': `${logHook('test')}test ! -e tests-fail\n`,
    'server.js': '// The app\n',
  };
}

/**
 * A static project (H24): no START and no hooks. Caddy serves public/.
 * @param {string} name
 * @returns {Record<string, string>}
 */
function staticFiles(name) {
  return {
    'deploy/app.conf': `NAME=${name}\nTITLE=The ${name}\n`,
    'public/index.html': '<!DOCTYPE html>\n<title>Static</title>\n',
  };
}
