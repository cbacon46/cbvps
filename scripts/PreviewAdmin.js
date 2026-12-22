// @ts-check
// Serves the admin page on this computer with made-up projects in every state (admin.md A20): `npm run preview:admin`,
// then open the URL it prints. Everything it reads and writes is in a throwaway folder, removed when it stops;
// systemctl, journalctl, the health check and the host's numbers are stand-ins (scripts/AdminDemo.js). The buttons
// write request files into that folder, and nothing runs them. PORT changes the port. After `--`:
//   --web         as it is on the web, with passkeys, which browsers allow on localhost: it prints a link to add one
//   --production  a production server
//   --calm        nothing wrong and nothing running
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdmin, listenOnPort } from '../admin/Server.js';
import { makePaths } from '../admin/Paths.js';
import { passkeyStore } from '../admin/Passkeys.js';
import { buildDemo } from './AdminDemo.js';

const flags = process.argv.slice(2);
const unknown = flags.find((flag) => !['--web', '--production', '--calm'].includes(flag));
if (unknown) {
  console.error(`Not an option: ${unknown}. There are --web, --production and --calm.`);
  process.exit(2);
}
const web = flags.includes('--web');
const PORT = Number(process.env.PORT) || 8081;
const origin = `http://localhost:${PORT}`;
const root = mkdtempSync(join(tmpdir(), 'cbvps-admin-preview-'));
const demo = buildDemo(root, Date.now(), { production: flags.includes('--production'), calm: flags.includes('--calm') });
const server = createAdmin({ root, run: demo.run, health: demo.health, host: demo.host, web, webOrigin: origin });

function stop() {
  server.close();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

await listenOnPort(server, PORT);
console.log(`Previewing the admin page at ${origin} (made-up projects in ${root})`);
if (web) {
  const token = await passkeyStore(makePaths(root)).makeLink(Date.now());
  console.log(`Add this device first, within 15 minutes: ${origin}/enroll#${token}`);
}
