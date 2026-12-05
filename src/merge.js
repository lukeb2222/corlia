// The heart of the Corlia agent, with no server dependencies, so the
// server and the static (GitHub Pages) edition run the same code.
//   1. update items already seen,
//   2. merge cross-platform duplicates (rules first, an AI judge for unclear pairs),
//   3. archive items that vanished from a feed that synced fine.
import { matchScore, AUTO_MERGE, ASK_AI } from './dedupe.js';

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
  // Google Classroom keeps the teacher's full wording and class names; prefer it once merged.
  if (!canon.addedByRole || canon.sources.length) {
    const g = live.find((s) => s.source === 'google');
    if (g && live.length > 1) { canon.title = g.title; canon.course = g.course; }
  }
  canon.doneAtSource = live.some((s) => s.doneAtSource);
  canon.updatedAt = now();
}

const sourceKey = (source, externalId) => `${source}|${externalId}`;
const hasSourceType = (canon, source) => canon.sources.some((s) => s.source === source && !s.stale);

/**
 * @param {object[]} all       every assignment (mutated in place; new ones are pushed)
 * @param {string} studentId
 * @param {object[]} items     normalized items from the connectors, each with a `feed`
 * @param {string[]} okFeeds   feeds that synced without error
 * @param {{judge?: Function, newId?: Function}} opts  judge(pairs) -> Map|null
 */
export async function mergeItems(all, studentId, items, okFeeds, { judge = async () => null, newId = randomId } = {}) {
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
      if (d?.same && !hasSourceType(q.canon, q.item.source)) {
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

  return {
    fetched: items.length,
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
