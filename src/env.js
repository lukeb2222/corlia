// Loads .env before anything else reads process.env. Import this first.
import fs from 'node:fs';
import path from 'node:path';

const file = path.resolve('.env');
if (fs.existsSync(file)) {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}

// On Render, the public URL is provided automatically.
if (!process.env.BASE_URL && process.env.RENDER_EXTERNAL_URL) process.env.BASE_URL = process.env.RENDER_EXTERNAL_URL;
