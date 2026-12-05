// Deterministic duplicate scoring. Clear matches merge automatically, clear
// non-matches stay separate, and the grey zone goes to the AI agent (ai.js).
// When unsure we keep items separate: a duplicate row is a nuisance,
// a hidden assignment is a missed assignment.

const SYNONYMS = [
  [/\bw\/s\b|\bwksht\b/g, 'worksheet'],
  [/\bps\b|\bpset\b|\bp\.?\s?set\b/g, 'problem set'],
  [/\bhw\b/g, 'homework'],
  [/\bch\b|\bchap\b/g, 'chapter'],
  [/\bq'?s\b/g, 'questions'],
  [/\bwrite[\s-]?up\b/g, 'report'],
  [/\bbio\b/g, 'biology'],
  [/\bchem\b/g, 'chemistry'],
  [/\bcalc\b/g, 'calculus'],
  [/\beng\b/g, 'english'],
  [/\bhist\b/g, 'history'],
  [/\bhon\b|\bhons\b/g, 'honors'],
  [/\b(\d+)h\b/g, '$1 honors'],
  [/\bii\b/g, '2'], [/\biii\b/g, '3'], [/\biv\b/g, '4'],
];

const STOP = new Set(['the', 'a', 'an', 'of', 'on', 'for', 'and', 'to', 'in', 'due', 'period', 'section', 'per', 'class', 'assignment', 'please', 'complete']);

export function tokens(s) {
  let t = String(s || '').toLowerCase().replace(/[–—]/g, ' ').replace(/[^\w\s/'-]/g, ' ');
  for (const [re, rep] of SYNONYMS) t = t.replace(re, rep);
  return t
    .replace(/[-/']/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^0+(\d)/, '$1'))
    .filter((w) => w && !STOP.has(w));
}

const numbers = (toks) => new Set(toks.filter((t) => /^\d+$/.test(t)));

function overlap(a, b) {
  const A = new Set(a), B = new Set(b);
  if (!A.size || !B.size) return { jaccard: 0, containment: 0 };
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return { jaccard: inter / (A.size + B.size - inter), containment: inter / Math.min(A.size, B.size) };
}

export function titleSimilarity(a, b) {
  const ta = tokens(a), tb = tokens(b);
  // "Problem Set 11" vs "Problem Set 12": different numbers are different work.
  const na = numbers(ta), nb = numbers(tb);
  if (na.size && nb.size && ![...na].some((n) => nb.has(n))) return 0;
  const { jaccard, containment } = overlap(ta, tb);
  return Math.max(jaccard, 0.9 * containment);
}

export function courseSimilarity(a, b) {
  const ta = tokens(a), tb = tokens(b);
  const { jaccard, containment } = overlap(ta, tb);
  return Math.max(jaccard, containment);
}

const DAY = 864e5;
export function dueSimilarity(a, b) {
  if (!a || !b) return 0.5;
  const da = new Date(a), db = new Date(b);
  if (da.toDateString() === db.toDateString()) return 1;
  const diff = Math.abs(da - db);
  return diff <= DAY * 1.5 ? 0.6 : 0;
}

export const AUTO_MERGE = 0.78;
export const ASK_AI = 0.45;

/** Score how likely two items are the same assignment (0..1). */
export function matchScore(x, y) {
  const due = dueSimilarity(x.dueAt, y.dueAt);
  if (due === 0) return 0;
  const title = titleSimilarity(x.title, y.title);
  if (title === 0) return 0;
  const course = courseSimilarity(x.course, y.course);
  return 0.6 * title + 0.25 * course + 0.15 * due;
}
