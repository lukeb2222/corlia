// The Corlia sync agent. For each student it:
//   1. pulls homework from every connected source (Google Classroom, Blackbaud iCal/SKY),
//   2. updates items it has seen before,
//   3. merges cross-platform duplicates (rules first, Claude for the unclear ones),
//   4. writes one clean list per student that both dashboards read.
import * as db from './db.js';
import * as google from './connectors/googleClassroom.js';
import * as blackbaud from './connectors/blackbaud.js';
import { matchScore, AUTO_MERGE, ASK_AI } from './dedupe.js';
import { judgeDuplicates } from './ai.js';

const now = () => new Date().toISOString();

async function collect(student) {
  const c = student.connections || {};
  const jobs = [];
  if (c.google?.refreshToken || c.google?.accessToken) jobs.push(['google', () => google.fetchItems(student)]);
  if (c.blackbaud?.icalUrl) jobs.push(['blackbaud-ical', () => blackbaud.fetchIcalItems(c.blackbaud.icalUrl)]);
  if (c.blackbaud?.sky?.refreshToken) jobs.push(['blackbaud-sky', () => blackbaud.fetchSkyItems(student)]);

  const results = await Promise.allSettled(jobs.map(([, fn]) => fn()));
  const items = [], errors = [], okFeeds = [];
  results.forEach((r, i) => {
    const feed = jobs[i][0];
    if (r.status === 'fulfilled') {
      okFeeds.push(feed);
      items.push(...r.value.map((it) => ({ ...it, feed })));
    } else errors.push({ feed, error: r.reason?.message || String(r.reason) });
  });
  return { items, errors, okFeeds };
}

function newCanonical(studentId, item) {
  return {
    id: db.id('hw'),
    studentId,
    title: item.title,
    course: item.course,
    description: item.description || '',
    dueAt: item.dueAt,
    url: item.url || null,
    sources: [],
    done: null, // null = follow the LMS; true/false = set on the checklist
    doneBy: null,
    doneUpdatedAt: null,
    parentReviewed: false,
    manual: false,
    archived: false,
    mergeNotes: [],
    createdAt: now(),
    updatedAt: now(),
  };
}

function attach(canon, item) {
  if (canon.manual) {
    canon.manual = false; // now backed by a real LMS entry
    canon.mergeNotes.push({ at: now(), by: 'rules', note: `Typed-in entry matched “${item.title}” from ${item.source}` });
  }
  canon.sources.push({
    source: item.source,
    feed: item.feed,
    externalId: item.externalId,
    title: item.title,
    course: item.course,
    url: item.url || null,
    dueAt: item.dueAt,
    doneAtSource: Boolean(item.doneAtSource),
    seenAt: now(),
    stale: false,
  });
  refresh(canon);
}

/** Recompute the canonical view from its sources. */
function refresh(canon) {
  const live = canon.sources.filter((s) => !s.stale);
  if (!live.length) return;
  // Earliest due date wins: never show a later deadline than any teacher posted.
  const dues = live.map((s) => s.dueAt).filter(Boolean).sort();
  if (dues.length) canon.dueAt = dues[0];
  canon.url = canon.url || live.find((s) => s.url)?.url || null;
  canon.doneAtSource = live.some((s) => s.doneAtSource);
  canon.updatedAt = now();
}

const sourceKey = (source, externalId) => `${source}|${externalId}`;
const hasSourceType = (canon, source) => canon.sources.some((s) => s.source === source && !s.stale);

export async function syncStudent(student) {
  const started = Date.now();
  const { items, errors, okFeeds } = await collect(student);
  const all = db.load().assignments;
  // Typed-in items are candidates too, so a manual entry merges with the real one when it appears.
  const mine = all.filter((a) => a.studentId === student.id);

  const index = new Map();
  for (const a of mine) for (const s of a.sources) index.set(sourceKey(s.source, s.externalId), { canon: a, src: s });

  const seen = new Set();
  const fresh = [];
  let updated = 0;

  // 1. Update items we already know.
  for (const it of items) {
    const key = sourceKey(it.source, it.externalId);
    seen.add(key);
    const hit = index.get(key);
    if (!hit) { fresh.push(it); continue; }
    Object.assign(hit.src, {
      title: it.title, course: it.course, url: it.url || hit.src.url, dueAt: it.dueAt,
      doneAtSource: Boolean(it.doneAtSource), seenAt: now(), stale: false,
    });
    if (it.description && it.description.length > hit.canon.description.length) hit.canon.description = it.description;
    hit.canon.archived = false;
    refresh(hit.canon);
    updated++;
  }

  // 2. Place new items: auto-merge, queue for AI, or create.
  const candidates = mine.filter((a) => !a.archived);
  const created = [];
  const queue = [];
  let autoMerged = 0;

  const best = (it) => {
    let top = null;
    for (const c of candidates) {
      if (hasSourceType(c, it.source)) continue; // only merge across platforms
      const score = matchScore(it, c);
      if (!top || score > top.score) top = { canon: c, score };
    }
    return top;
  };

  for (const it of fresh) {
    const top = best(it);
    if (top && top.score >= AUTO_MERGE) {
      attach(top.canon, it);
      top.canon.mergeNotes.push({ at: now(), by: 'rules', score: +top.score.toFixed(2), note: `Matched “${it.title}” (${it.source})` });
      autoMerged++;
    } else if (top && top.score >= ASK_AI) {
      queue.push({ pairId: `p${queue.length}`, item: it, canon: top.canon, score: top.score });
    } else {
      const c = newCanonical(student.id, it);
      attach(c, it);
      candidates.push(c);
      created.push(c);
    }
  }

  // 3. Ask Claude about the unclear pairs in one batch.
  let aiMerged = 0, aiSeparate = 0, aiConsulted = false;
  if (queue.length) {
    const decisions = await judgeDuplicates(queue.map((q) => ({ pairId: q.pairId, a: q.item, b: { ...q.canon, source: q.canon.sources[0]?.source || 'typed in by the family' } })));
    aiConsulted = decisions !== null;
    for (const q of queue) {
      const d = decisions?.get(q.pairId);
      if (d?.same && !hasSourceType(q.canon, q.item.source)) {
        attach(q.canon, q.item);
        q.canon.mergeNotes.push({ at: now(), by: 'ai', score: +q.score.toFixed(2), note: d.reason });
        aiMerged++;
      } else {
        const c = newCanonical(student.id, q.item);
        attach(c, q.item);
        if (d) c.mergeNotes.push({ at: now(), by: 'ai', note: `Kept separate from “${q.canon.title}”: ${d.reason}` });
        created.push(c);
        aiSeparate++;
      }
    }
  }
  all.push(...created);

  // 4. Items that vanished from a feed that synced fine were deleted upstream.
  let archived = 0;
  for (const a of mine) {
    for (const s of a.sources) {
      if (okFeeds.includes(s.feed) && !seen.has(sourceKey(s.source, s.externalId))) s.stale = true;
    }
    if (a.sources.length && a.sources.every((s) => s.stale) && !a.archived && !a.manual) {
      // Someone typed this in before it synced: give it back to them rather than hiding it.
      if (a.addedByRole) { a.manual = true; a.sources = []; }
      else { a.archived = true; archived++; }
    }
    else refresh(a);
  }

  student.lastSyncAt = now();
  student.lastSyncErrors = errors;
  db.save();

  const summary = {
    studentId: student.id,
    fetched: items.length,
    updated,
    created: created.length,
    autoMerged,
    aiMerged,
    aiSeparate,
    aiAsked: queue.length,
    aiUnavailable: queue.length > 0 && !aiConsulted,
    archived,
    errors,
    ms: Date.now() - started,
  };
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
