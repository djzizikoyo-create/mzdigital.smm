import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_ORIGIN = 'https://mzdigital.my.id';
const indexHtmlTemplate = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.disable('x-powered-by');
app.set('trust proxy', true);

function resolvePublicOrigin(req) {
  const rawHost = String(req.get('x-forwarded-host') || req.get('host') || '')
    .split(',')[0]
    .trim();
  const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(rawHost);
  const isPrivateDev = /^ais-dev-/i.test(rawHost);
  if (rawHost && !isLocal && !isPrivateDev && /^[a-zA-Z0-9.-]+(:\d+)?$/.test(rawHost)) {
    const rawProto = String(req.get('x-forwarded-proto') || req.protocol || 'https')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
    return `${proto}://${rawHost}`;
  }
  return DEFAULT_ORIGIN;
}

function sendIndexHtml(req, res) {
  const origin = resolvePublicOrigin(req);
  const html =
    origin === DEFAULT_ORIGIN
      ? indexHtmlTemplate
      : indexHtmlTemplate.split(DEFAULT_ORIGIN).join(origin);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(html);
}

app.get('/admin.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'admin.js'));
});

app.get('/robots.txt', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'robots.txt'));
});

app.get('/sitemap.xml', (_req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'sitemap.xml'));
});

app.get('/og-mz-digital.jpg', (_req, res) => {
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'og-mz-digital.jpg'));
});

app.get('/og-banner.jpg', (_req, res) => {
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'og-banner.jpg'));
});

app.get('/favicon.ico', (_req, res) => {
  res.status(204).end();
});

app.get(['/', '/index.html'], sendIndexHtml);

app.use((req, res) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return sendIndexHtml(req, res);
  }
  return res.status(404).end();
});

app.listen(PORT, HOST, () => {
  console.log(`MZ DIGITAL server running on http://${HOST}:${PORT}`);
});
