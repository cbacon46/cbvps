// @ts-check
// Every absolute path the admin reads or writes, under a root folder (formats.md: CBVPS_ROOT in the engine and in the
// admin), so the tests and the preview never touch the real /etc or /var. On the server the root is empty.
import { join } from 'node:path';

/** Project names, as the engine checks them (host.md H19). */
export const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
/** cbvps itself: the server's own page (admin.md A13). */
export const SERVER_NAME = 'cbvps';
/** In place of a project: no default site (formats.md §3). No project's name can start with a dash. */
export const NO_SITE = '--none';

/**
 * @param {string} root '' on the server; a throwaway folder in the tests and the preview
 */
export function makePaths(root) {
  /** @param {string} absolute */
  const at = (absolute) => (root ? join(root, absolute) : absolute);
  return {
    /** For `statfs`: the disk the server runs from. */
    disk: at('/'),
    sites: at('/etc/cbvps/sites'),
    rebootRequired: at('/run/reboot-required'),
    spool: at('/var/spool/cbvps-admin'),
    /** What cbvps-monitor measured about the server itself (formats.md §4). */
    monitorServer: at('/var/lib/cbvps-monitor/server.json'),
    /** The passkeys and the one-time link (admin.md §3): the page's own folder, 700. */
    access: at('/var/lib/cbvps-admin'),
    /**
     * Only for a name already checked against NAME_PATTERN.
     * @param {string} name
     */
    status: (name) => at(`/var/lib/cbvps/status/${name}`),
    /** @param {string} name */
    monitor: (name) => at(`/var/lib/cbvps-monitor/${name}.json`),
    /** @param {string} name */
    logs: (name) => at(`/var/log/cbvps/${name}`),
    /** @param {string} name */
    request: (name) => at(`/var/spool/cbvps-admin/${name}`),
  };
}

/** @typedef {ReturnType<typeof makePaths>} Paths */
