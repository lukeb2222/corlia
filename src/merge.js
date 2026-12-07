// The heart of the Corlia agent, with no server dependencies, so the
// server and the static (GitHub Pages) edition run the same code.
//   1. update items already seen,
//   2. merge cross-platform duplicates (rules first, an AI judge for unclear pairs),
//   3. archive items that vanished from a feed that synced fine.
import { matchScore, AUTO_MERGE, ASK_AI } from './dedupe.js';
import { dayKey, defaultTz } from './tz.js';

const now = () => new Date().toISOString();
const randomId = () => `hw_${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16).slice(-6)}`;

function newCanonical(studentId, item, newId) {
  return {
    id: newId(),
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
    postedAt: item.postedAt || null,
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
  // Follow the source's latest wording. Google Classroom keeps the teacher's full
  // wording and class names, so it wins once merged.
  const g = live.find((s) => s.source === 'google');
  const pick = g || live[0];
  if (pick.title) canon.title = pick.title;
  if (pick.course) canon.course = pick.course;
  canon.postedAt = live.map((s) => s.postedAt).filter(Boolean).sort()[0] || null;
  canon.doneAtSource = live.some((s) => s.doneAtSource);
  canon.updatedAt = now();
}

const sourceKey = (source, externalId) => `${source}|${externalId}`;
// Where an entry came from: the feed (Blackbaud sign-in and Blackbaud calendar link
// are separate feeds and duplicate each other), else the platform for older data.
const origin = (s) => s.feed || s.source;
const hasOrigin = (canon, item) => canon.sources.some((s) => origin(s) === origin(item) && !s.stale);
const liveTypes = (canon) => new Set(canon.sources.filter((s) => !s.stale).map(origin));
/** A feed was disconnected: mark its entries so the next sync can retire them. */
export function detachFeed(all, studentId, feed) {
  let n = 0;
  for (const a of all) {
    if (a.studentId !== studentId) continue;
    for (const s of a.sources) if (s.feed === feed && !s.stale) { s.detached = true; n++; }
  }
  return n;
}
/** The same entry posted twice in one feed: identical wording, class and day. */
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const twin = (a, b, tz) => Boolean(a.dueAt && b.dueAt) && norm(a.title) === norm(b.title) &&
  norm(a.course) === norm(b.course) && dayKey(a.dueAt, tz) === dayKey(b.dueAt, tz);
const keys = (canon) => canon.sources.map((s) => sourceKey(s.source, s.externalId));
/** Someone said these are different ("Not the same"): never merge them again. */
const keptApart = (a, b) => {
  const ka = new Set(a.keepApart || []), kb = new Set(b.keepApart || []);
  return keys(b).some((k) => ka.has(k)) || keys(a).some((k) => kb.has(k));
};

/** Fold `from` into `into`: sources, check marks, notes. */
function absorb(into, from, note) {
  into.sources.push(...from.sources);
  if (from.done !== null && from.done !== undefined && (into.done === null || into.done === undefined || (from.doneUpdatedAt || '') > (into.doneUpdatedAt || ''))) {
    into.done = from.done; into.doneBy = from.doneBy; into.doneUpdatedAt = from.doneUpdatedAt;
  }
  into.parentReviewed = Boolean(into.parentReviewed || from.parentReviewed);
  if ((from.description || '').length > (into.description || '').length) into.description = from.description;
  into.keepApart = [...new Set([...(into.keepApart || []), ...(from.keepApart || [])])];
  into.mergeNotes = [...(into.mergeNotes || []), ...(from.mergeNotes || []), { at: now(), by: 'rules', note }];
  into.manual = false;
  into.archived = false;
  refresh(into);
}

/**
 * Second look across everything already on the list: two items that each came
 * from a different system and turn out to be the same work are folded together.
 * Strongest matches go first, so a "Check GC" placeholder joins its best partner.
 */
function consolidate(all, studentId, tz) {
  const live = all.filter((a) => a.studentId === studentId && !a.archived && a.sources.some((s) => !s.stale));
  const pairs = [];
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const A = live[i], B = live[j];
      const ta = liveTypes(A), tb = liveTypes(B);
      if ([...ta].some((t) => tb.has(t))) {
        if (twin(A, B, tz) && !keptApart(A, B)) pairs.push({ A, B, score: 1, twin: true });
        continue;
      }
      const score = matchScore(A, B, { tz });
      if (score >= AUTO_MERGE && !keptApart(A, B)) pairs.push({ A, B, score });
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  const gone = new Set();
  let merged = 0;
  for (const { A, B, score, twin: same } of pairs) {
    if (gone.has(A) || gone.has(B)) continue;
    const ta = liveTypes(A), tb = liveTypes(B);
    if ((!same && [...ta].some((t) => tb.has(t))) || keptApart(A, B)) continue;
    // Keep the Classroom-backed one: it has the teacher's full wording.
    const [into, from] = tb.has('google') && !ta.has('google') ? [B, A] : [A, B];
    absorb(into, from, `Merged “${from.title}” into “${into.title}” (score ${score.toFixed(2)})`);
    gone.add(from);
    merged++;
  }
  if (gone.size) {
    for (let i = all.length - 1; i >= 0; i--) if (gone.has(all[i])) all.splice(i, 1);
  }
  return merged;
}

/**
 * @param {object[]} all       every assignment (mutated in place; new ones are pushed)
 * @param {string} studentId
 * @param {object[]} items     normalized items from the connectors, each with a `feed`
 * @param {string[]} okFeeds   feeds that synced without error
 * @param {{judge?: Function, newId?: Function, tz?: string, initialFeeds?: string[]}} opts
 *   judge(pairs) -> Map|null. initialFeeds: feeds being imported for the first
 *   time; their past-due work starts checked off so nobody faces a backlog.
 */
export async function mergeItems(all, studentId, items, okFeeds, { judge = async () => null, newId = randomId, tz = defaultTz(), initialFeeds = [] } = {}) {
  // Typed-in items are candidates too, so a manual entry merges with the real one when it appears.
  const mine = all.filter((a) => a.studentId === studentId);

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
      title: it.title, course: it.course, url: it.url || hit.src.url, dueAt: it.dueAt, postedAt: it.postedAt || hit.src.postedAt || null,
      doneAtSource: Boolean(it.doneAtSource), seenAt: now(), stale: false, detached: false,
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
      if (hasOrigin(c, it)) {
        // Only merge across feeds, except an exact repeat within one feed.
        if (twin(it, c, tz) && !(c.keepApart || []).includes(sourceKey(it.source, it.externalId))) return { canon: c, score: 1 };
        continue;
      }
      if ((c.keepApart || []).includes(sourceKey(it.source, it.externalId))) continue;
      const score = matchScore(it, c, { tz });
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
      const c = newCanonical(studentId, it, newId);
      attach(c, it);
      candidates.push(c);
      created.push(c);
    }
  }

  // 3. Ask Claude about the unclear pairs in one batch.
  let aiMerged = 0, aiSeparate = 0, aiConsulted = false;
  if (queue.length) {
    const decisions = await judge(queue.map((q) => ({ pairId: q.pairId, a: q.item, b: { ...q.canon, source: q.canon.sources[0]?.source || 'typed in by the family' } })));
    aiConsulted = decisions !== null;
    for (const q of queue) {
      const d = decisions?.get(q.pairId);
      if (d?.same && !hasOrigin(q.canon, q.item)) {
        attach(q.canon, q.item);
        q.canon.mergeNotes.push({ at: now(), by: 'ai', score: +q.score.toFixed(2), note: d.reason });
        aiMerged++;
      } else {
        const c = newCanonical(studentId, q.item, newId);
        attach(c, q.item);
        if (d) c.mergeNotes.push({ at: now(), by: 'ai', note: `Kept separate from “${q.canon.title}”: ${d.reason}` });
        created.push(c);
        aiSeparate++;
      }
    }
  }
  all.push(...created);

  // Starting fresh: work that was already due before today counts as done.
  const today = dayKey(new Date(), tz);
  let preChecked = 0;
  for (const c of created) {
    const s = c.sources[0];
    if (!s || !initialFeeds.includes(s.feed) || c.done !== null || c.doneAtSource) continue;
    // Undated work posted more than a few days ago counts as old too.
    const old = c.dueAt ? dayKey(c.dueAt, tz) < today : Boolean(c.postedAt) && Date.now() - new Date(c.postedAt) > 3 * 864e5;
    if (old) {
      c.done = true; c.doneBy = 'import'; c.doneUpdatedAt = now();
      preChecked++;
    }
  }

  // 4. Items that vanished from a feed that synced fine were deleted upstream.
  let archived = 0;
  for (const a of mine) {
    for (const s of a.sources) {
      if (okFeeds.includes(s.feed) && !seen.has(sourceKey(s.source, s.externalId))) s.stale = true;
    }
    // Entries from a disconnected feed stay until another feed syncs: they hand their
    // check marks to the matching new entries, then go.
    if (okFeeds.length && a.sources.some((s) => s.detached && !s.stale)) {
      if (a.sources.some((s) => !s.detached && !s.stale)) a.sources = a.sources.filter((s) => !s.detached);
      else for (const s of a.sources) if (s.detached) s.stale = true;
    }
    if (a.sources.length && a.sources.every((s) => s.stale) && !a.archived && !a.manual) {
      // Someone typed this in before it synced: give it back to them rather than hiding it.
      if (a.addedByRole) { a.manual = true; a.sources = []; }
      else { a.archived = true; archived++; }
    }
    else refresh(a);
  }

  // 5. Second look over the whole list for duplicates that slipped through.
  const consolidated = consolidate(all, studentId, tz);

  return {
    fetched: items.length,
    consolidated,
    preChecked,
    updated,
    created: created.length,
    autoMerged,
    aiMerged,
    aiSeparate,
    aiAsked: queue.length,
    aiUnavailable: queue.length > 0 && !aiConsulted,
    archived,
  };
}

/**
 * "Not the same": undo a merge. Classroom stays on the original item; every
 * other system's entry becomes its own item again. The two are remembered as
 * different, so later syncs never merge them back.
 */
export function splitCanonical(all, canon, { newId = randomId } = {}) {
  const live = canon.sources.filter((s) => !s.stale);
  if (live.length < 2) return [];
  const keepType = live.some((s) => s.source === 'google') ? 'google' : live[0].source;
  const moving = canon.sources.filter((s) => s.source !== keepType);
  canon.sources = canon.sources.filter((s) => s.source === keepType);
  const made = [];
  for (const type of [...new Set(moving.map((s) => s.source))]) {
    const srcs = moving.filter((s) => s.source === type);
    const first = srcs.find((s) => !s.stale) || srcs[0];
    const c = newCanonical(canon.studentId, { ...first, description: '' }, newId);
    c.sources = srcs;
    c.done = canon.done; c.doneBy = canon.doneBy; c.doneUpdatedAt = canon.doneUpdatedAt;
    c.keepApart = keys(canon);
    c.mergeNotes = [{ at: now(), by: 'person', note: `Separated from “${canon.title}”` }];
    canon.keepApart = [...new Set([...(canon.keepApart || []), ...keys(c)])];
    refresh(c);
    c.title = first.title; c.course = first.course;
    made.push(c);
  }
  canon.mergeNotes.push({ at: now(), by: 'person', note: `Separated from “${made.map((c) => c.title).join('”, “')}”` });
  const g = canon.sources.find((s) => !s.stale) || canon.sources[0];
  if (g) { canon.title = g.title; canon.course = g.course; }
  refresh(canon);
  if (g) { canon.title = g.title; canon.course = g.course; }
  all.push(...made);
  return made;
}
