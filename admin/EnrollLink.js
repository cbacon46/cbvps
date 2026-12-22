// @ts-check
// Prints a one-time link that adds a device to the admin page (admin.md §3.1): `sudo cbvps admin-link` runs it as
// root. Only the link's hash and when it runs out are written, to /var/lib/cbvps-admin.
import { makePaths, SERVER_NAME } from './Paths.js';
import { LINK_MS, passkeyStore } from './Passkeys.js';
import { readSnapshot } from './Status.js';

const ACCOUNT = 'cbvps-admin';

/**
 * Becomes the account the folder belongs to. That account could put a link to anywhere in there, and root would
 * follow it; the account itself gets nowhere it couldn't already go.
 */
function dropPrivileges() {
  if (process.getuid?.() !== 0) return;
  try {
    process.setgroups?.([ACCOUNT]);
    process.setgid?.(ACCOUNT);
    process.setuid?.(ACCOUNT);
  } catch {
    throw new Error(`There is no ${ACCOUNT} account yet. Run: sudo cbvps-setup`);
  }
}

async function main() {
  const root = process.env.CBVPS_ROOT ?? '';
  // The tests' throwaway root has no such account, and nothing of the real server's in it.
  if (!root) dropPrivileges();
  const paths = makePaths(root);
  const snapshot = await readSnapshot(paths, SERVER_NAME);
  if (!snapshot?.domain) throw new Error('The server\'s domain isn\'t known yet: the engine writes it on its first pass. Try again in a minute.');
  if (snapshot.adminAccess === 'ssh') throw new Error('The web page is off: ADMIN_ACCESS=ssh in /etc/cbvps/host.conf.');
  const token = await passkeyStore(paths).makeLink(Date.now()).catch((error) => {
    throw new Error(`Can't write to ${paths.access} (${/** @type {NodeJS.ErrnoException} */ (error).code}). Run: sudo cbvps-setup`);
  });
  console.log(`https://admin.${snapshot.domain}/enroll#${token}`);
  console.error(`Open it on the device you want to use. It works once, for ${LINK_MS / 60000} minutes; anyone who has it can add theirs.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
