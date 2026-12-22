// @ts-check
// Serves public/, the plain page, on this computer to look at it before deploying (plan.md §2): `npm run preview`, then
// open http://localhost:8080. The domain is made up, and the headers are the ones Caddy sends, so a change the security
// policy would block shows up here too. PORT changes the port.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex, nofollow',
};

const DOMAIN = 'example.org';

const server = createServer(async (request, response) => {
  let path;
  try {
    path = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
  } catch {
    return notFound(response);
  }
  const file = normalize(join(PUBLIC_DIR, path.endsWith('/') ? `${path}Index.html` : path));
  const type = TYPES[/** @type {keyof typeof TYPES} */ (extname(file))];
  // PUBLIC_DIR ends with a separator, so this also refuses a sibling folder whose name starts the same way
  if (!file.startsWith(PUBLIC_DIR) || !type) {
    return notFound(response);
  }
  try {
    const body = await readFile(file);
    response.writeHead(200, { ...HEADERS, 'Content-Type': type });
    response.end(path === '/' ? body.toString('utf8').replaceAll('{{DOMAIN}}', DOMAIN) : body);
  } catch {
    notFound(response);
  }
});

/** @param {import('node:http').ServerResponse} response */
function notFound(response) {
  response.writeHead(404, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
  response.end('Not found');
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Previewing public/ at http://localhost:${PORT}`);
});
