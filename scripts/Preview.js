// @ts-check
// Serves public/ on this computer to look at the page before deploying (plan.md §4): `npm run preview`, then open
// http://localhost:8080. Made-up projects stand in for the list the engine fills in (engine/lib/render.sh), and the
// headers are the ones Caddy sends, so a change the security policy would block shows up here too. PORT changes the port.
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
const PROJECTS = [
  { name: 'shop', title: 'Shop', text: 'Orders and stock' },
  { name: 'dice', title: 'Dice', text: '' },
];

/** The page as the engine writes it. @param {string} page */
function fillIn(page) {
  const cards = PROJECTS.map(({ name, title, text }) => `
      <li>
        <a class="project" href="https://${name}.${DOMAIN}/">
          <span class="project-name">${title}</span>${text && `
          <span class="project-text">${text}</span>`}
          <span class="project-host">${name}.${DOMAIN}</span>
        </a>
      </li>`).join('');
  return page.replaceAll('{{DOMAIN}}', DOMAIN).replace('<!-- projects -->', cards.trim());
}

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
    response.end(path === '/' ? fillIn(body.toString('utf8')) : body);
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
