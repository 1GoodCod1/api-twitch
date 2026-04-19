import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src', 'redis', 'lua-scripts');
const dest = path.join(root, 'dist', 'redis', 'lua-scripts');

if (!fs.existsSync(src)) {
  console.warn('copy-redis-lua: skip, missing', src);
  process.exit(0);
}

fs.mkdirSync(dest, { recursive: true });
for (const f of fs.readdirSync(src).filter((x) => x.endsWith('.lua'))) {
  fs.copyFileSync(path.join(src, f), path.join(dest, f));
}
console.log('copy-redis-lua: copied .lua →', dest);
