// Builds the checklist (shared by both dashboards and the PDF).

export const isDone = (a) => (a.done === null || a.done === undefined ? Boolean(a.doneAtSource) : a.done);

import { dayKey, daysBetween, addDays, dayLabel, defaultTz } from './tz.js';

export function serialize(a) {
  return {
    id: a.id,
    title: a.title,
    course: a.course,
    description: a.description,
    dueAt: a.dueAt,
    url: a.url,
    done: isDone(a),
    doneAtSource: Boolean(a.doneAtSource),
    doneBy: a.doneBy,
    parentReviewed: Boolean(a.parentReviewed),
    manual: Boolean(a.manual),
    sources: a.manual ? [a.addedByRole === 'parent' ? 'parent' : 'student'] : [...new Set((a.sources || []).filter((s) => !s.stale).map((s) => s.source))],
    addedBy: a.addedBy || null,
    merged: (a.sources || []).filter((s) => !s.stale).length > 1,
    alsoAs: (a.sources || []).filter((s) => !s.stale && s.title && s.title !== a.title).map((s) => ({ source: s.source, title: s.title, course: s.course })),
    mergeNotes: a.mergeNotes || [],
  };
}

/**
 * range: 'today' | 'week' (default) | 'all'
 * Always includes overdue unfinished work.
 */
export function buildChecklist(assignments, { range = 'week', includeDone = true, now = new Date(), tz = defaultTz() } = {}) {
  // Days are the family's calendar days, wherever the server runs.
  const today = dayKey(now, tz);
  const days = range === 'today' ? 1 : range === 'all' ? 3650 : 7;
  const end = addDays(today, days);
  const recentDone = addDays(today, -2);

  const rows = assignments
    .filter((a) => !a.archived)
    .filter((a) => {
      const done = isDone(a);
      if (done && !includeDone) return false;
      if (!a.dueAt) return !done;
      const due = dayKey(a.dueAt, tz);
      if (due < today) return !done || (due >= recentDone && a.doneBy !== 'import'); // overdue work, plus just-finished work
      return due < end;
    })
    .map(serialize)
    .sort((x, y) => (x.dueAt || '9999').localeCompare(y.dueAt || '9999') || x.course.localeCompare(y.course));

  const groups = new Map();
  for (const r of rows) {
    let key, label;
    if (!r.dueAt) { key = 'z-none'; label = 'No due date'; }
    else {
      const d = dayKey(r.dueAt, tz);
      const diff = daysBetween(today, d);
      if (diff < 0) { key = 'a-overdue'; label = r.done ? 'Recently finished' : 'Overdue'; if (r.done) key = 'a0-recent'; }
      else {
        key = `b-${d}`;
        label = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : dayLabel(d);
      }
    }
    if (!groups.has(key)) groups.set(key, { key, label, items: [] });
    groups.get(key).items.push(r);
  }

  const all = rows;
  return {
    range,
    generatedAt: now.toISOString(),
    stats: {
      total: all.length,
      done: all.filter((r) => r.done).length,
      overdue: all.filter((r) => !r.done && r.dueAt && new Date(r.dueAt) < now).length,
      dueToday: all.filter((r) => r.dueAt && dayKey(r.dueAt, tz) === today).length,
      mergedDuplicates: all.filter((r) => r.merged).length,
    },
    groups: [...groups.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
}
