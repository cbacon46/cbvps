// @ts-check
// Every absolute path the admin reads or writes, under a root folder (admin.md §3: CBVPS_ROOT in the engine and in
// the admin), so the tests and the preview never touch the real /etc or /var. On the server the root is empty.
import { join } from 'node:path';

/** Project names, as the engine checks them (host.md, admin.md §2). */
export const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
/** The server repo's own row (admin.md A13). */
export const SERVER_NAME = 'cbvps';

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
    statusRoot: at('/var/lib/cbvps/status'),
    /**
     * Only for a name already checked against NAME_PATTERN.
     * @param {string} name
     */
    status: (name) => at(`/var/lib/cbvps/status/${name}`),
    /** @param {string} name */
    request: (name) => at(`/var/spool/cbvps-admin/${name}`),
  };
}

/** @typedef {ReturnType<typeof makePaths>} Paths */
