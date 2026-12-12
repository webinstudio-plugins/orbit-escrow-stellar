import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../docs/', import.meta.url));
const contentTypes = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.woff2': 'font/woff2', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.wasm': 'application/wasm', '.txt': 'text/plain',
};

export async function serve(port = 0) {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      const name = resolve(root, path === '/' ? 'index.html' : decodeURIComponent(path.slice(1)));
      const type = contentTypes[extname(name)];
      if (!name.startsWith(resolve(root) + sep) || !type || !['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(404).end();
        return;
      }
      const data = await readFile(name);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? null : data);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url } = await serve(4173);
  console.log('OrbitEscrow available at', url);
}
