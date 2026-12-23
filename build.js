import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const distDir = path.join(__dirname, 'dist');
const staticFiles = ['index.html', 'admin.js', 'og-mz-digital.jpg', 'og-banner.jpg', 'robots.txt', 'sitemap.xml'];

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

for (const file of staticFiles) {
  const src = path.join(__dirname, file);
  const dest = path.join(distDir, file);
  if (!fs.existsSync(src)) {
    throw new Error(`Required static asset missing: ${file}`);
  }
  fs.copyFileSync(src, dest);
}

console.log(`Built static output in dist/: ${staticFiles.join(', ')}`);
