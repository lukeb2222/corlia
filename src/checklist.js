// Builds the checklist (shared by both dashboards and the PDF).

export const isDone = (a) => (a.done === null || a.done === undefined ? Boolean(a.doneAtSource) : a.done);

const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };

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
    mergeNotes: a.mergeNotes || [],
  };
}

/**
 * range: 'today' | 'week' (default) | 'all'
 * Always includes overdue unfinished work.
 */
export function buildChecklist(assignments, { range = 'week', includeDone = true, now = new Date() } = {}) {
  const today = startOfDay(now);
  const days = range === 'today' ? 1 : range === 'all' ? 3650 : 7;
  const end = new Date(today.getTime() + days * 864e5);
  const recentDone = new Date(today.getTime() - 2 * 864e5);

  const rows = assignments
    .filter((a) => !a.archived)
    .filter((a) => {
      const done = isDone(a);
      if (done && !includeDone) return false;
      if (!a.dueAt) return !done;
      const due = new Date(a.dueAt);
      if (due < today) return !done || due >= recentDone; // overdue work, plus just-finished work
      return due < end;
    })
    .map(serialize)
    .sort((x, y) => (x.dueAt || '9999').localeCompare(y.dueAt || '9999') || x.course.localeCompare(y.course));

  const groups = new Map();
  for (const r of rows) {
    let key, label;
    if (!r.dueAt) { key = 'z-none'; label = 'No due date'; }
    else {
      const d = startOfDay(r.dueAt);
      const diff = Math.round((d - today) / 864e5);
      if (diff < 0) { key = 'a-overdue'; label = r.done ? 'Recently finished' : 'Overdue'; if (r.done) key = 'a0-recent'; }
      else {
        key = `b-${d.toISOString().slice(0, 10)}`;
        label = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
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
      dueToday: all.filter((r) => r.dueAt && startOfDay(r.dueAt).getTime() === today.getTime()).length,
      mergedDuplicates: all.filter((r) => r.merged).length,
    },
    groups: [...groups.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
}
