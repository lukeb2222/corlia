// The Corlia sync agent. For each student it:
//   1. pulls homework from every connected source (Google Classroom, Blackbaud iCal/SKY),
//   2. updates items it has seen before,
//   3. merges cross-platform duplicates (rules first, Claude for the unclear ones),
//   4. writes one clean list per student that both dashboards read.
import * as db from './db.js';
import * as google from './connectors/googleClassroom.js';
import * as blackbaud from './connectors/blackbaud.js';
import * as bbLogin from './connectors/blackbaudLogin.js';
import { decrypt } from './secrets.js';
import { mergeItems } from './merge.js';
import { validTz, defaultTz, dayKey } from './tz.js';
import { isDone } from './checklist.js';

/** The family's time zone (sent by their browser), else the server's. */
export const studentTz = (s) => (validTz(s?.tz) ? s.tz : process.env.TZ && validTz(process.env.TZ) ? process.env.TZ : defaultTz());
import { judgeDuplicates } from './ai.js';

async function collect(student) {
  const c = student.connections || {};
  const tz = studentTz(student);
  const jobs = [];
  if (c.google?.refreshToken || c.google?.accessToken) jobs.push(['google', () => google.fetchItems(student, { tz })]);
  if (c.blackbaud?.icalUrl) jobs.push(['blackbaud-ical', () => blackbaud.fetchIcalItems(c.blackbaud.icalUrl, { tz })]);
  const L = c.blackbaud?.login;
  if (L) jobs.push(['blackbaud-login', () => bbLogin.fetchWithLogin({ host: L.host, username: L.username, password: decrypt(L.password), tz })]);
  if (c.blackbaud?.sky?.refreshToken) jobs.push(['blackbaud-sky', () => blackbaud.fetchSkyItems(student)]);

  const results = await Promise.allSettled(jobs.map(([, fn]) => fn()));
  const items = [], errors = [], okFeeds = [], info = [];
  results.forEach((r, i) => {
    const feed = jobs[i][0];
    if (r.status === 'fulfilled') {
      okFeeds.push(feed);
      items.push(...r.value.map((it) => ({ ...it, feed })));
      info.push({ feed, found: r.value.length, note: r.value.diagnostic || null });
    } else errors.push({ feed, error: r.reason?.message || String(r.reason) });
  });
  return { items, errors, okFeeds, info };
}

// One sync per student at a time (the timer, the Sync button and a new
// connection can all ask at once); overlapping callers share the same run.
const inFlight = new Map();
export function syncStudent(student) {
  if (!inFlight.has(student.id)) inFlight.set(student.id, runSync(student).finally(() => inFlight.delete(student.id)));
  return inFlight.get(student.id);
}

/** Forget that a feed was imported, so reconnecting it starts fresh. */
export function resetImport(student, feed) {
  student.importedFeeds = (student.importedFeeds || []).filter((f) => f !== feed);
}

async function runSync(student) {
  const started = Date.now();
  const { items, errors, okFeeds, info } = await collect(student);
  // A feed's first good sync is its import: past-due work starts checked off.
  const imported = new Set(student.importedFeeds || []);
  // Accounts from before this feature: don't treat feeds they already use as new.
  const legacy = !Array.isArray(student.importedFeeds);
  const existing = legacy ? new Set(db.assignmentsFor(student.id).flatMap((a) => a.sources.map((x) => x.feed))) : new Set();
  const initialFeeds = okFeeds.filter((f) => !imported.has(f) && !existing.has(f));
  const result = await mergeItems(db.load().assignments, student.id, items, okFeeds, {
    judge: judgeDuplicates,
    newId: () => db.id('hw'),
    tz: studentTz(student),
    initialFeeds,
  });
  student.importedFeeds = [...new Set([...imported, ...okFeeds])];
  // Accounts made before past work was checked off on import: clear their past-due backlog once.
  if (!student.backlogCleared && okFeeds.length) {
    const tz = studentTz(student);
    const joined = dayKey(new Date(), tz); // everyone using Corlia so far joined in the last few days
    for (const a of db.assignmentsFor(student.id)) {
      if (a.archived || isDone(a) || !a.dueAt || dayKey(a.dueAt, tz) >= joined) continue;
      a.done = true; a.doneBy = 'import'; a.doneUpdatedAt = new Date().toISOString();
      result.preChecked = (result.preChecked || 0) + 1;
    }
    student.backlogCleared = true;
  }
  student.lastSyncAt = new Date().toISOString();
  student.lastSyncErrors = errors;
  student.lastSyncInfo = info;
  db.save();
  const summary = { studentId: student.id, ...result, errors, ms: Date.now() - started };
  db.addSyncLog(summary);
  return summary;
}

export async function syncAll() {
  const students = db.users().filter((u) => u.role === 'student');
  const out = [];
  for (const s of students) {
    try { out.push(await syncStudent(s)); }
    catch (err) { out.push({ studentId: s.id, error: err.message }); }
  }
  return out;
}

let timer = null;
export function startScheduler() {
  const minutes = Number(process.env.SYNC_INTERVAL_MINUTES || 30);
  if (!(minutes > 0)) return;
  clearInterval(timer);
  timer = setInterval(() => syncAll().catch((e) => console.error('[corlia-agent]', e)), minutes * 60_000);
  timer.unref?.();
  console.log(`[corlia-agent] syncing every ${minutes} min`);
}
