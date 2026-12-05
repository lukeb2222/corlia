// Google Classroom REST calls, given an access token. No server dependencies
// (used by the server and by the static GitHub Pages edition).
const API = 'https://classroom.googleapis.com/v1';
export const SCOPES = [
  'https://www.googleapis.com/auth/classroom.courses.readonly',
  'https://www.googleapis.com/auth/classroom.coursework.me.readonly',
];

async function get(token, pathAndQuery) {
  const res = await fetch(`${API}${pathAndQuery}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Google Classroom ${res.status} on ${pathAndQuery.split('?')[0]}`);
  return res.json();
}

async function getAll(token, basePath, listKey) {
  const out = [];
  let pageToken;
  do {
    const sep = basePath.includes('?') ? '&' : '?';
    const page = await get(token, `${basePath}${pageToken ? `${sep}pageToken=${encodeURIComponent(pageToken)}` : ''}`);
    out.push(...(page[listKey] || []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return out;
}

function dueIso(cw) {
  if (!cw.dueDate) return null;
  const { year, month, day } = cw.dueDate;
  const { hours = 23, minutes = 59 } = cw.dueTime || {};
  // Classroom due dates/times are in UTC.
  return new Date(Date.UTC(year, month - 1, day, hours, minutes)).toISOString();
}

/** Fetch a student's coursework with an OAuth access token, as normalized items. */
export async function fetchClassroomItems(token, { sinceDays = 21 } = {}) {
  const courses = await getAll(token, '/courses?studentId=me&courseStates=ACTIVE&pageSize=100', 'courses');
  const cutoff = Date.now() - sinceDays * 864e5;
  const items = [];
  for (const course of courses) {
    const [work, subs] = await Promise.all([
      getAll(token, `/courses/${course.id}/courseWork?pageSize=100&orderBy=dueDate%20desc`, 'courseWork'),
      getAll(token, `/courses/${course.id}/courseWork/-/studentSubmissions?userId=me&pageSize=100`, 'studentSubmissions'),
    ]);
    const subByWork = new Map(subs.map((s) => [s.courseWorkId, s]));
    for (const cw of work) {
      const due = dueIso(cw);
      if (due && new Date(due).getTime() < cutoff) continue;
      const sub = subByWork.get(cw.id);
      items.push({
        source: 'google',
        externalId: `${course.id}:${cw.id}`,
        title: cw.title,
        course: course.name + (course.section ? ` – ${course.section}` : ''),
        description: cw.description || '',
        dueAt: due,
        url: cw.alternateLink,
        doneAtSource: ['TURNED_IN', 'RETURNED'].includes(sub?.state),
        late: Boolean(sub?.late),
        points: cw.maxPoints ?? null,
      });
    }
  }
  return items;
}
