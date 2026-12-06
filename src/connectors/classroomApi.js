// Google Classroom REST calls, given an access token. No server dependencies
// (used by the server and by the static GitHub Pages edition).
const API = 'https://classroom.googleapis.com/v1';
export const SCOPES = [
  'https://www.googleapis.com/auth/classroom.courses.readonly',
  'https://www.googleapis.com/auth/classroom.coursework.me.readonly',
];

import { zonedTime, defaultTz } from '../tz.js';

async function get(token, pathAndQuery) {
  const res = await fetch(`${API}${pathAndQuery}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  if (res.ok) return res.json();
  let detail = '';
  try { detail = (await res.json())?.error?.message || ''; } catch { /* not JSON */ }
  if (res.status === 401) throw new Error('Google Classroom sign-in expired. Connect Google Classroom again.');
  if (res.status === 403) {
    if (/disabled|not been used|has not been enabled/i.test(detail)) throw new Error('The Google Classroom API isn’t switched on for this Corlia yet (Google Cloud → APIs → Google Classroom API → Enable).');
    throw new Error('Google Classroom refused access. Your school may only allow apps its IT team has approved: ask them to allow Corlia, or keep using Blackbaud.');
  }
  if (res.status === 429) throw new Error('Google Classroom asked us to slow down. Corlia will try again at the next sync.');
  throw new Error(`Google Classroom error ${res.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`);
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

function dueIso(cw, tz) {
  if (!cw.dueDate) return null;
  const { year, month, day } = cw.dueDate;
  // Classroom due dates/times are in UTC. With no time, it's due by the end of that day locally.
  if (!cw.dueTime || cw.dueTime.hours === undefined) return zonedTime(year, month, day, 23, 59, 0, tz).toISOString();
  const { hours = 0, minutes = 0 } = cw.dueTime;
  return new Date(Date.UTC(year, month - 1, day, hours, minutes)).toISOString();
}

/** Fetch a student's coursework with an OAuth access token, as normalized items. */
export async function fetchClassroomItems(token, { sinceDays = 21, tz = defaultTz() } = {}) {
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
      const due = dueIso(cw, tz);
      if (due && new Date(due).getTime() < cutoff) continue;
      if (!due && cw.creationTime && new Date(cw.creationTime).getTime() < cutoff) continue;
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
        postedAt: cw.scheduledTime || cw.creationTime || null,
      });
    }
  }
  return items;
}
