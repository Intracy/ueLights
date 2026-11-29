// Lokale Vorschau des Twitch-Panels mit nachgebautem Twitch: http://localhost:8790
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const port = Number(process.env.PORT ?? 8790);
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

http
  .createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    if (p === '/') p = '/dev/preview.html';
    const file = path.join(dir, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end('Nicht gefunden');
    }
    let body = fs.readFileSync(file);
    // Echten Twitch-Helper gegen den Nachbau tauschen
    if (file.endsWith('.html') && !file.includes(`${path.sep}dev${path.sep}`)) {
      body = Buffer.from(body.toString().replace('https://extension-files.twitch.tv/helper/v1/twitch-ext.min.js', '/dev/mock-twitch.js'));
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  })
  .listen(port, () => console.log(`Panel-Vorschau: http://localhost:${port}`));
