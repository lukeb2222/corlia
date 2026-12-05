// Google Classroom connector (read-only). Uses the student's own OAuth grant.
// Docs: https://developers.google.com/classroom/reference/rest
import * as db from '../db.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://classroom.googleapis.com/v1';
const SCOPES = [
  'https://www.googleapis.com/auth/classroom.courses.readonly',
  'https://www.googleapis.com/auth/classroom.coursework.me.readonly',
];

export const isConfigured = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => `${process.env.BASE_URL || 'http://localhost:3000'}/auth/google/callback`;

export function authUrl(state) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `${AUTH_URL}?${p}`;
}

async function tokenRequest(body) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      ...body,
    }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Google token error: ${json.error_description || json.error || res.status}`);
  return json;
}

export async function exchangeCode(code) {
  const t = await tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() });
  return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 };
}

async function accessToken(student) {
  const g = student.connections.google;
  if (g.accessToken && g.expiresAt > Date.now() + 60_000) return g.accessToken;
  if (!g.refreshToken) throw new Error('Google Classroom needs to be reconnected');
  const t = await tokenRequest({ refresh_token: g.refreshToken, grant_type: 'refresh_token' });
  g.accessToken = t.access_token;
  g.expiresAt = Date.now() + t.expires_in * 1000;
  db.save();
  return g.accessToken;
}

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

/** Fetch this student's coursework as normalized items. */
export async function fetchItems(student, { sinceDays = 21 } = {}) {
  const token = await accessToken(student);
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
