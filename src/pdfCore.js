// Branded Corlia checklist PDF drawing. No Node dependencies: the caller passes
// the PDFDocument class and font data (shared by the server and the static edition).

export const BRAND = {
  ink: '#1B2233',
  ink2: '#4A5163',
  muted: '#8A8578',
  paper: '#F4EFE6',
  paper2: '#EBE4D8',
  line: '#DDD5C7',
  vermilion: '#D9573B',
  sage: '#5B8A6E',
};

export const SOURCE_LABEL = {
  google: 'Google Classroom',
  blackbaud: 'Blackbaud',
  student: 'Added by student',
  parent: 'Added by parent',
};

export const FONT_FILES = {
  serif: 'instrument-serif/files/instrument-serif-latin-400-normal.woff',
  serifItalic: 'instrument-serif/files/instrument-serif-latin-400-italic.woff',
  sans: 'geist-sans/files/geist-sans-latin-400-normal.woff',
  sansMedium: 'geist-sans/files/geist-sans-latin-500-normal.woff',
  sansBold: 'geist-sans/files/geist-sans-latin-600-normal.woff',
  mono: 'geist-mono/files/geist-mono-latin-500-normal.woff',
};
const FALLBACK = { serif: 'Times-Roman', serifItalic: 'Times-Italic', sans: 'Helvetica', sansMedium: 'Helvetica', sansBold: 'Helvetica-Bold', mono: 'Courier' };

/** fonts: { name: path or font bytes }. Missing fonts fall back to the PDF standard fonts. */
function registerFonts(doc, fonts = {}) {
  const f = {};
  for (const name of Object.keys(FONT_FILES)) {
    if (fonts[name]) {
      try { doc.registerFont(name, fonts[name]); f[name] = name; continue; } catch { /* fall back */ }
    }
    f[name] = FALLBACK[name];
  }
  return f;
}

/** Corlia mark: ink rounded square, vermilion arc, paper-colored check. */
export function drawLogo(doc, x, y, size = 28, { onDark = false } = {}) {
  const s = size / 32;
  doc.save();
  doc.roundedRect(x, y, size, size, 9 * s).fill(onDark ? BRAND.paper : BRAND.ink);
  doc.lineWidth(3 * s).lineCap('round').strokeColor(BRAND.vermilion);
  doc.path(`M ${x + 23.5 * s} ${y + 9.5 * s} A ${9.5 * s} ${9.5 * s} 0 1 0 ${x + 23.5 * s} ${y + 22.5 * s}`).stroke();
  doc.lineWidth(2.8 * s).lineJoin('round').strokeColor(onDark ? BRAND.ink : BRAND.paper);
  doc.moveTo(x + 11.5 * s, y + 16.5 * s).lineTo(x + 15 * s, y + 20 * s).lineTo(x + 21.5 * s, y + 12.5 * s).stroke();
  doc.restore();
}

const fmtTime = (iso) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const fmtShort = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const fmtLong = (d) => new Date(d).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const RANGE_LABEL = { today: 'Today', week: 'This week', all: 'All upcoming' };

/**
 * @param {Function} PDFDocument pdfkit's class
 * @param {object} fonts { name: path or bytes } (see FONT_FILES)
 * @param {{student:{name:string,grade?:string,school?:string}, checklist:object, audience:'student'|'parent'}} opts
 * @returns PDFDocument (already ended; pipe it to a response)
 */
export function drawChecklistPdf(PDFDocument, fonts, { student, checklist, audience }) {
  const doc = new PDFDocument({
    size: 'LETTER',
    margins: { top: 54, bottom: 64, left: 56, right: 56 },
    bufferPages: true,
    info: { Title: `Homework Checklist — ${student.name}`, Author: 'Corlia', Creator: 'Corlia' },
  });
  const F = registerFonts(doc, fonts);
  const W = doc.page.width, L = doc.page.margins.left, R = W - doc.page.margins.right, CW = R - L;
  const BOTTOM = () => doc.page.height - doc.page.margins.bottom;

  const paintPaper = () => doc.rect(0, 0, W, doc.page.height).fill(BRAND.paper);

  const firstHeader = () => {
    paintPaper();
    drawLogo(doc, L, 48, 26);
    doc.font(F.serif).fontSize(22).fillColor(BRAND.ink).text('Corlia', L + 34, 48, { lineBreak: false });
    doc.font(F.mono).fontSize(7.5).fillColor(BRAND.muted)
      .text(`${(RANGE_LABEL[checklist.range] || '').toUpperCase()} · PRINTED ${fmtShort(checklist.generatedAt).toUpperCase()}`, L, 56, { width: CW, align: 'right', characterSpacing: 1 });

    doc.font(F.serif).fontSize(34).fillColor(BRAND.ink).text('Homework checklist', L, 100, { width: CW });
    doc.font(F.serifItalic).fontSize(16).fillColor(BRAND.ink2)
      .text(`for ${student.name}${student.grade ? `, grade ${student.grade}` : ''}`, L, 140, { width: CW });
    doc.font(F.sans).fontSize(9).fillColor(BRAND.muted)
      .text([student.school, fmtLong(checklist.generatedAt)].filter(Boolean).join('  ·  '), L, 164, { width: CW });

    // stat strip
    const s = checklist.stats;
    const stats = [[s.total - s.done, 'Still to do'], [s.overdue, 'Overdue'], [s.dueToday, 'Due today'], [s.done, 'Finished']];
    const y = 192, colW = CW / stats.length;
    doc.lineWidth(0.8).strokeColor(BRAND.ink).moveTo(L, y).lineTo(R, y).stroke();
    stats.forEach(([n, label], i) => {
      const x = L + i * colW;
      if (i) doc.lineWidth(0.5).strokeColor(BRAND.line).moveTo(x, y + 8).lineTo(x, y + 48).stroke();
      doc.font(F.serif).fontSize(26).fillColor(label === 'Overdue' && n ? BRAND.vermilion : BRAND.ink).text(String(n), x + (i ? 12 : 0), y + 8, { lineBreak: false });
      doc.font(F.mono).fontSize(7).fillColor(BRAND.muted).text(label.toUpperCase(), x + (i ? 12 : 0), y + 40, { characterSpacing: 1, lineBreak: false });
    });
    doc.lineWidth(0.5).strokeColor(BRAND.line).moveTo(L, y + 58).lineTo(R, y + 58).stroke();
    doc.y = y + 70;
  };

  const runningHeader = () => {
    paintPaper();
    drawLogo(doc, L, 30, 16);
    doc.font(F.serif).fontSize(13).fillColor(BRAND.ink).text('Corlia', L + 22, 30, { lineBreak: false });
    doc.font(F.mono).fontSize(7.5).fillColor(BRAND.muted)
      .text(`${student.name.toUpperCase()} · CONTINUED`, L, 35, { width: CW, align: 'right', characterSpacing: 1 });
    doc.lineWidth(0.5).strokeColor(BRAND.line).moveTo(L, 56).lineTo(R, 56).stroke();
    doc.y = 70;
  };

  const ensure = (h) => {
    if (doc.y + h > BOTTOM()) { doc.addPage(); runningHeader(); }
  };

  firstHeader();

  if (!checklist.groups.length) {
    doc.font(F.serifItalic).fontSize(18).fillColor(BRAND.ink2)
      .text('Nothing on the list. Enjoy the evening.', L, doc.y + 30, { width: CW, align: 'center' });
  }

  for (const g of checklist.groups) {
    ensure(70);
    const tone = g.key === 'a-overdue' ? BRAND.vermilion : g.key === 'a0-recent' ? BRAND.sage : BRAND.ink;
    doc.y += 10;
    const gy = doc.y;
    doc.font(F.serif).fontSize(17).fillColor(tone).text(g.label, L, gy, { lineBreak: false });
    const left = g.items.filter((i) => !i.done).length;
    doc.font(F.mono).fontSize(7.5).fillColor(BRAND.muted)
      .text(left ? `${left} OF ${g.items.length} LEFT` : 'ALL DONE', L, gy + 7, { width: CW, align: 'right', characterSpacing: 1 });
    doc.lineWidth(0.8).strokeColor(tone).moveTo(L, gy + 24).lineTo(R, gy + 24).stroke();
    doc.y = gy + 34;

    for (const it of g.items) {
      const titleX = L + 26;
      const rightW = audience === 'parent' ? 118 : 70;
      const titleW = CW - 26 - rightW - 10;
      doc.font(F.sansMedium).fontSize(10.5);
      const titleH = doc.heightOfString(it.title, { width: titleW });
      const rowH = Math.max(30, titleH + 18);
      ensure(rowH + 8);
      const y = doc.y;

      // checkbox
      if (it.done) {
        doc.roundedRect(L + 1, y + 1, 13, 13, 3).fill(BRAND.sage);
        doc.lineWidth(1.8).lineCap('round').lineJoin('round').strokeColor(BRAND.paper)
          .moveTo(L + 4.3, y + 7.8).lineTo(L + 6.9, y + 10.4).lineTo(L + 11, y + 5).stroke();
      } else {
        doc.lineWidth(1).roundedRect(L + 1, y + 1, 13, 13, 3).strokeColor(BRAND.ink).stroke();
      }

      doc.font(F.sansMedium).fontSize(10.5).fillColor(it.done ? BRAND.muted : BRAND.ink).text(it.title, titleX, y, { width: titleW });
      if (it.done) {
        const w = Math.min(doc.widthOfString(it.title), titleW);
        doc.lineWidth(0.7).strokeColor(BRAND.muted).moveTo(titleX, y + 6.5).lineTo(titleX + w, y + 6.5).stroke();
      }
      const meta = [it.course, it.sources.map((s) => SOURCE_LABEL[s] || s).join(' + ')].filter(Boolean).join('  ·  ');
      doc.font(F.sans).fontSize(8.5).fillColor(BRAND.muted)
        .text(meta, titleX, y + titleH + 3, { width: titleW, lineBreak: false, ellipsis: true });

      const rx = R - rightW;
      if (it.dueAt) {
        const late = !it.done && new Date(it.dueAt) < new Date(checklist.generatedAt);
        const when = g.key.startsWith('b-') ? fmtTime(it.dueAt) : fmtShort(it.dueAt);
        doc.font(F.mono).fontSize(8.5).fillColor(late ? BRAND.vermilion : BRAND.ink2).text(when.toUpperCase(), rx, y + 1, { width: rightW, align: 'right' });
      }
      if (audience === 'parent') {
        doc.font(F.sans).fontSize(7.5).fillColor(it.parentReviewed ? BRAND.sage : BRAND.muted)
          .text(it.parentReviewed ? 'Reviewed by parent' : 'Initials ________', rx, y + 15, { width: rightW, align: 'right' });
      }
      doc.lineWidth(0.4).strokeColor(BRAND.line).moveTo(titleX, y + rowH).lineTo(R, y + rowH).stroke();
      doc.y = y + rowH + 8;
    }
  }

  // Notes lines (handy on paper) and parent sign-off
  ensure(audience === 'parent' ? 150 : 90);
  doc.y += 18;
  doc.font(F.mono).fontSize(7.5).fillColor(BRAND.muted).text('NOTES', L, doc.y, { characterSpacing: 1 });
  let ny = doc.y + 18;
  for (let i = 0; i < 3; i++, ny += 20) doc.lineWidth(0.4).strokeColor(BRAND.line).moveTo(L, ny).lineTo(R, ny).stroke();
  doc.y = ny;
  if (audience === 'parent') {
    const y = doc.y + 10;
    doc.roundedRect(L, y, CW, 50, 8).fill(BRAND.paper2);
    doc.font(F.serif).fontSize(13).fillColor(BRAND.ink).text('Parent sign-off', L + 16, y + 10, { lineBreak: false });
    doc.font(F.sans).fontSize(8.5).fillColor(BRAND.ink2).text('Signature _______________________________      Date _______________', L + 16, y + 30, { lineBreak: false });
    doc.y = y + 60;
  }

  // footers
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0; // footer sits below the content area; don't trigger a new page
    const fy = doc.page.height - 40;
    doc.lineWidth(0.4).strokeColor(BRAND.line).moveTo(L, fy - 10).lineTo(R, fy - 10).stroke();
    drawLogo(doc, L, fy - 2, 11);
    doc.font(F.sans).fontSize(7.5).fillColor(BRAND.muted)
      .text('Corlia  ·  Google Classroom + Blackbaud in one list, duplicates removed', L + 17, fy, { lineBreak: false });
    doc.font(F.mono).fontSize(7.5).text(`${i + 1} / ${range.count}`, L, fy, { width: CW, align: 'right', lineBreak: false });
  }
  doc.end();
  return doc;
}
