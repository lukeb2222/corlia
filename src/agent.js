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
import { judgeDuplicates } from './ai.js';

async function collect(student) {
  const c = student.connections || {};
  const jobs = [];
  if (c.google?.refreshToken || c.google?.accessToken) jobs.push(['google', () => google.fetchItems(student)]);
  if (c.blackbaud?.icalUrl) jobs.push(['blackbaud-ical', () => blackbaud.fetchIcalItems(c.blackbaud.icalUrl)]);
  const L = c.blackbaud?.login;
  if (L) jobs.push(['blackbaud-login', () => bbLogin.fetchWithLogin({ host: L.host, username: L.username, password: decrypt(L.password) })]);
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

export async function syncStudent(student) {
  const started = Date.now();
  const { items, errors, okFeeds, info } = await collect(student);
  const result = await mergeItems(db.load().assignments, student.id, items, okFeeds, {
    judge: judgeDuplicates,
    newId: () => db.id('hw'),
  });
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
