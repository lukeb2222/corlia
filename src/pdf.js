// Server-side wrapper: pdfkit + fonts from node_modules.
import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { drawChecklistPdf, FONT_FILES } from './pdfCore.js';

export { BRAND, SOURCE_LABEL, drawLogo } from './pdfCore.js';

const FONT_DIR = path.resolve('node_modules/@fontsource');
const FONTS = Object.fromEntries(
  Object.entries(FONT_FILES).map(([k, f]) => [k, path.join(FONT_DIR, f)]).filter(([, p]) => fs.existsSync(p)),
);

export function renderChecklistPdf(opts) {
  return drawChecklistPdf(PDFDocument, FONTS, opts);
}
