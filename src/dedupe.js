// Deterministic duplicate scoring. Clear matches merge automatically, clear
// non-matches stay separate, and the grey zone goes to the AI agent (ai.js).
import { dayKey } from './tz.js';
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
  [/\bmaths?\b|\bmathematics\b/g, 'math'],
  [/\bsci\b/g, 'science'],
  [/\bss\b|\bsoc(ial)? stud(ies)?\b/g, 'social studies'],
  [/\bela\b|\blang(uage)? arts\b/g, 'english'],
  [/\b(\d+)(st|nd|rd|th)\b/g, '$1'],
  [/\bpgs?\b|\bpp\b|\bpages?\b|\bp(?=\s?\d)/g, 'page'],
];

// Dates written into titles ("HW 12/7", "due Dec 7") aren't part of what the work is.
const MONTHS = 'jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?';
const DATE_RE = new RegExp(`\\b\\d{1,2}[/.-]\\d{1,2}(?:[/.-]\\d{2,4})?\\b|\\b(?:${MONTHS})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b|\\b(?:mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?\\b`, 'gi');
const stripDates = (s) => String(s || '').replace(DATE_RE, ' ');

const STOP = new Set(['the', 'a', 'an', 'of', 'on', 'for', 'and', 'to', 'in', 'due', 'period', 'section', 'per', 'class', 'assignment', 'please', 'complete', 'grade', 'gr', 'block', 'b']);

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
  const ta = tokens(stripDates(a)), tb = tokens(stripDates(b));
  // "Problem Set 11" vs "Problem Set 12": different numbers are different work.
  const na = numbers(ta), nb = numbers(tb);
  if (na.size && nb.size && ![...na].some((n) => nb.has(n))) return 0;
  const { jaccard, containment } = overlap(ta, tb);
  return Math.max(jaccard, 0.9 * containment);
}

// Grade numbers and section letters ("Math 6 - A") say nothing about the subject.
const subjectTokens = (s) => {
  const t = tokens(s);
  const words = t.filter((w) => !/^\d+$/.test(w) && w.length > 1);
  return words.length ? words : t;
};

export function courseSimilarity(a, b) {
  const ta = subjectTokens(a), tb = subjectTokens(b);
  const { jaccard, containment } = overlap(ta, tb);
  return Math.max(jaccard, containment);
}

const DAY = 864e5;
const HOUR = 36e5;
/** 1 = same day, 0.6 = a day apart, 0 = different. Systems often store the same
 * deadline at different times (8:00 vs 23:59, or in different zones). */
export function dueSimilarity(a, b, { tz } = {}) {
  if (!a || !b) return 0.5;
  const da = new Date(a), db = new Date(b);
  const diff = Math.abs(da - db);
  if (diff <= 16 * HOUR) return 1;
  if (tz && dayKey(da, tz) === dayKey(db, tz)) return 1;
  return diff <= DAY * 1.5 ? 0.6 : 0;
}

// ── Placeholders ─────────────────────────────────────────────────────────
// Blackbaud entries that only point elsewhere ("Check GC", "HW on Google
// Classroom", "see Classroom for details") or say nothing specific ("Math HW").
// They are the same work as the real assignment posted for that class that day.
const GC = '(?:gc|g\\.\\s?c\\.?|google\\s*classroom|google\\s*class|classroom)';
const POINTER_RES = [
  new RegExp(`\\b(?:see|check|on|in|via|posted\\s+(?:on|in|to)|look\\s+(?:at|on|in)|refer\\s+to|go\\s+to|find(?:\\s+it)?\\s+(?:on|in)|details\\s+(?:on|in)|instructions\\s+(?:on|in)|listed\\s+(?:on|in)|from)\\s+(?:the\\s+|your\\s+)?${GC}\\b`, 'i'),
  new RegExp(`^\\W*${GC}\\W*$`, 'i'),
  new RegExp(`\\(\\s*${GC}\\s*\\)`, 'i'),
  new RegExp(`\\b${GC}\\s+(?:hw|homework|assignment|work|post)\\b`, 'i'),
];
export const isPointer = (it) => {
  const text = `${it?.title || ''} ${String(it?.description || '').slice(0, 300)}`;
  return POINTER_RES.some((re) => re.test(text));
};

const GENERIC = new Set(['homework', 'classwork', 'class', 'work', 'assignment', 'assignments', 'practice', 'task', 'tasks', 'todo', 'reminder',
  'tonight', 'today', 'tomorrow', 'nightly', 'daily', 'weekly', 'finish', 'do', 'check', 'see', 'gc', 'google', 'classroom', 'posted',
  'details', 'detail', 'instructions', 'info', 'tbd', 'tba', 'none', 'n', 'x', 'is', 'are', 'will', 'be', 'your', 'our', 'here', 'at', 'from', 'via', 'with']);
/** True when the title says nothing beyond the class name and words like "homework". */
export function isGeneric(it) {
  const course = new Set(tokens(it?.course));
  const rest = tokens(stripDates(it?.title)).filter((t) => !course.has(t) && !GENERIC.has(t) && !/^\d+$/.test(t));
  return rest.length === 0;
}
export const isPlaceholder = (it) => isPointer(it) || isGeneric(it);

export const AUTO_MERGE = 0.78;
export const ASK_AI = 0.45;

/** Score how likely two items are the same assignment (0..1). */
export function matchScore(x, y, { tz } = {}) {
  const due = dueSimilarity(x.dueAt, y.dueAt, { tz });
  if (due === 0) return 0;
  const px = isPlaceholder(x), py = isPlaceholder(y);
  if (px !== py) {
    // One side is "Check GC" / "Math HW", the other is the real assignment.
    const course = courseSimilarity(x.course, y.course);
    if (!x.dueAt || !y.dueAt) {
      // Classroom work posted with no due date: tie it to the placeholder by when it was posted.
      const [ph, real] = px ? [x, y] : [y, x];
      if (!ph.dueAt || real.dueAt || !real.postedAt || course < 0.5) return 0;
      const gap = new Date(ph.dueAt) - new Date(real.postedAt);
      return gap >= -12 * HOUR && gap <= 4 * DAY ? 0.8 : 0;
    }
    if (course >= 0.5) return due === 1 ? 0.92 : 0.6;
    // A pointer whose class name doesn't line up: let the AI judge look at it.
    return due === 1 && (isPointer(x) || isPointer(y)) ? 0.46 : 0;
  }
  const title = titleSimilarity(x.title, y.title);
  if (title === 0) return 0;
  const course = courseSimilarity(x.course, y.course);
  return 0.6 * title + 0.25 * course + 0.15 * due;
}
