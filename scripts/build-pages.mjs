// Builds the static GitHub Pages edition into pages-dist/.
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { FONT_FILES } from '../src/pdfCore.js';

const OUT = path.resolve('pages-dist');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'vendor'), { recursive: true });

const rel = (s) => s
  .replaceAll('href="/styles.css"', 'href="styles.css"')
  .replaceAll('href="/favicon.svg"', 'href="favicon.svg"')
  .replaceAll('href="/fonts/', 'href="fonts/')
  .replaceAll("url('/fonts/", "url('fonts/");

// JS bundles
await build({
  entryPoints: { app: 'pages/app-entry.js', start: 'pages/start.js' },
  outdir: OUT,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
});

// CSS, icon, fonts, PDF engine
fs.writeFileSync(path.join(OUT, 'styles.css'), rel(fs.readFileSync('public/styles.css', 'utf8')));
fs.copyFileSync('public/favicon.svg', path.join(OUT, 'favicon.svg'));
const fontFiles = new Set(Object.values(FONT_FILES));
for (const css of fs.readFileSync('public/styles.css', 'utf8').matchAll(/\/fonts\/([^']+\.woff2)/g)) fontFiles.add(css[1]);
for (const f of fontFiles) {
  const dest = path.join(OUT, 'fonts', f);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join('node_modules/@fontsource', f), dest);
}
fs.copyFileSync('node_modules/pdfkit/js/pdfkit.standalone.js', path.join(OUT, 'vendor/pdfkit.standalone.js'));

// HTML
const dash = rel(fs.readFileSync('public/dashboard.html', 'utf8'))
  .replace('<a class="brand" href="/">', '<a class="brand" href="index.html">')
  .replace('<script type="module" src="/dashboard.js"></script>',
    '<script src="https://accounts.google.com/gsi/client" async></script>\n  <script type="module" src="app.js"></script>');
fs.writeFileSync(path.join(OUT, 'app.html'), dash);

const login = rel(fs.readFileSync('public/login.html', 'utf8'))
  .replace('<title>Corlia — sign in</title>', '<title>Corlia — all your homework, one list</title>')
  .replace('<a class="brand rise" href="/login"', '<a class="brand rise" href="index.html"')
  .replace('<script type="module" src="/login.js"></script>', '<script type="module" src="start.js"></script>')
  .replace('<span>Blackbaud</span><span>Google Classroom</span><span>Printable checklists</span>',
    '<span>Blackbaud</span><span>Google Classroom</span><span>Printable checklists</span><span>Private: stays in your browser</span>');
fs.writeFileSync(path.join(OUT, 'index.html'), login);
fs.writeFileSync(path.join(OUT, '404.html'), '<!doctype html><meta http-equiv="refresh" content="0; url=./">');
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');

const size = (f) => (fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0) + ' KB';
console.log(`Built pages-dist/  app.js ${size('app.js')} · start.js ${size('start.js')} · pdfkit ${size('vendor/pdfkit.standalone.js')}`);
