// @ts-check
// Serves the admin page on this computer with made-up projects in every state (admin.md A20): `npm run preview:admin`,
// then open the URL it prints. The status files are in a throwaway folder, removed when the preview stops; systemctl,
// journalctl, the health check and the host's numbers are stand-ins (scripts/AdminDemo.js). The buttons write request
// files into that folder, and nothing runs them. PORT changes the port.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdmin, listenOnPort } from '../admin/Server.js';
import { buildDemo } from './AdminDemo.js';

const PORT = Number(process.env.PORT) || 8081;
const root = mkdtempSync(join(tmpdir(), 'cbvps-admin-preview-'));
const demo = buildDemo(root, Date.now());
const server = createAdmin({ root, run: demo.run, health: demo.health, host: demo.host });

function stop() {
  server.close();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

const port = await listenOnPort(server, PORT);
console.log(`Previewing the admin page at http://localhost:${port} (made-up projects in ${root})`);
