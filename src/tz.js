// Time-zone helpers with no dependencies (shared with the static edition).
// Each family's dates are read and grouped in their own zone, not the server's.

export const defaultTz = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
};

export function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const fmtCache = new Map();
function parts(date, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    fmtCache.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(date)) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o;
}

/** "YYYY-MM-DD" for the calendar day this instant falls on in `tz`. */
export function dayKey(date, tz = defaultTz()) {
  const p = parts(new Date(date), tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Whole days from key a to key b (both "YYYY-MM-DD"). */
export function daysBetween(a, b) {
  const t = (k) => Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));
  return Math.round((t(b) - t(a)) / 864e5);
}

export function addDays(key, n) {
  const d = new Date(Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10) + n));
  return d.toISOString().slice(0, 10);
}

/** The instant when the wall-clock time y-m-d h:mi:s happens in `tz`. */
export function zonedTime(y, mo, d, h = 0, mi = 0, s = 0, tz = defaultTz()) {
  const want = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = parts(new Date(guess), tz);
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const delta = want - seen;
    if (!delta) break;
    guess += delta;
  }
  return new Date(guess);
}

/** "Tuesday, Dec 8" for a day key, without shifting it through any zone. */
export function dayLabel(key) {
  return new Date(`${key}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
}

/** Parse "12/5/2026 11:59 PM" (or "12/5/2026") as wall-clock time in `tz`. Returns ISO or null. */
export function parseUsDateTime(text, tz = defaultTz()) {
  const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?)?\s*$/i.exec(String(text || ''));
  if (!m) return null;
  const [, mo, d, y, hh, mi = '0', ss = '0', ap] = m;
  let h = hh === undefined ? 23 : Number(hh);
  const min = hh === undefined ? 59 : Number(mi);
  if (ap) h = (h % 12) + (/p/i.test(ap) ? 12 : 0);
  return zonedTime(+y, +mo, +d, h, min, +ss, tz).toISOString();
}
