// Blackbaud sign-in with the student's own username and password.
//
// Works for schools whose students sign in to Blackbaud (myschoolapp.com)
// with a Blackbaud username and password. Schools that send students through
// Google, Microsoft or Blackbaud ID sign-in can't be read this way. Those
// students use the Assignment Center calendar link instead.
//
// The agent signs in the same way the Blackbaud website does, then reads
// Assignment Center. It only reads; it never submits or changes anything.

import { parseUsDateTime, defaultTz } from '../tz.js';

const SIGNIN = '/api/SignIn';
const ASSIGNMENTS = '/api/DataDirect/AssignmentCenterAssignments/';

/** "lakeside", "lakeside.myschoolapp.com" or a full URL → "lakeside.myschoolapp.com". */
export function schoolHost(raw) {
  let text = String(raw ?? '').trim().toLowerCase();
  if (!text) throw new Error('Enter your school’s Blackbaud address');
  if (/^[a-z0-9-]+$/.test(text)) text = `${text}.myschoolapp.com`;
  let host;
  try { host = new URL(/^[a-z]+:\/\//.test(text) ? text : `https://${text}`).hostname; }
  catch { throw new Error('That doesn’t look like a Blackbaud address'); }
  const allowed = ['myschoolapp.com', ...String(process.env.BLACKBAUD_LOGIN_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)];
  if (!allowed.some((a) => host === a || host.endsWith(`.${a}`)) || host.split('.').length < 3) {
    throw new Error('Use your school’s Blackbaud address. It ends in myschoolapp.com, like lakeside.myschoolapp.com');
  }
  return host;
}

function cookiesFrom(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return list.map((c) => c.split(';')[0]).filter((c) => c.includes('=')).join('; ');
}

const SSO_HINT = 'Your school signs in to Blackbaud through Google, Microsoft or Blackbaud ID, so Corlia can’t use a password here. Use the calendar link option instead.';

/** Signs in. Returns { cookie, userId } or throws a message a student can act on. */
export async function signIn(host, username, password) {
  if (!username || !password) throw new Error('Enter your Blackbaud username and password');
  let res;
  try {
    res = await fetch(`https://${host}${SIGNIN}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ From: '', Username: username, Password: password, remember: false, InterfaceSource: 'WebApp' }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error(`Couldn’t reach ${host}. Check the school address.`);
  }
  if (res.status >= 300 && res.status < 400) throw new Error(SSO_HINT);
  if (res.status === 404) throw new Error(`${host} isn’t a Blackbaud school site. Check the address.`);
  if (res.status === 429) throw new Error('Blackbaud asked us to slow down. Try again in a few minutes.');
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!data) throw new Error(res.ok ? SSO_HINT : `Blackbaud sign-in failed (${res.status})`);
  if (data.LoginSuccessful === false || res.status === 401 || res.status === 403) {
    throw new Error('Blackbaud didn’t accept that username and password. If you sign in to Blackbaud with Google, Microsoft or Blackbaud ID instead of a Blackbaud password, use the Calendar link tab.');
  }
  const cookie = cookiesFrom(res);
  if (!res.ok || !cookie) throw new Error(`Blackbaud sign-in failed (${res.status})`);
  return { cookie, userId: data.CurrentUserId ?? data.UserId ?? null };
}

const mdy = (d) => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
const norm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&#39;|&rsquo;/g, '’').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

const KEYS = {
  id: ['assignmentindexid', 'assignmentid', 'id'],
  title: ['shortdescription', 'assignmentshortdescription', 'assignmenttitle', 'title', 'assignmentname', 'name'],
  course: ['groupname', 'sectionname', 'coursename', 'coursetitle', 'classname', 'sectiondescription'],
  description: ['longdescription', 'assignmentlongdescription', 'description'],
  due: ['datedue', 'duedate', 'duedatetime', 'assignmentduedate', 'due', 'enddate'],
  status: ['assignmentstatus', 'assignmentstatustype', 'status', 'submissionstatus'],
  points: ['maxgrade', 'maxpoints', 'points'],
};
function pickN(o, field) {
  const m = new Map(Object.entries(o).map(([k, v]) => [norm(k), v]));
  for (const k of KEYS[field]) {
    const v = m.get(k);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function toIso(v, tz) {
  if (v === undefined || v === null || v === '') return null;
  const us = parseUsDateTime(v, tz); // Blackbaud's "12/5/2026 11:59 PM" is school-local time
  if (us) return us;
  const ms = /\/Date\((-?\d+)/.exec(String(v));
  const d = ms ? new Date(Number(ms[1])) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const DONE_WORDS = /^(completed?|graded|turned ?in|submitted|done)$/i;
function isDoneStatus(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === 'number' || /^-?\d+$/.test(String(v))) return [1, 2].includes(Number(v));
  return DONE_WORDS.test(String(v).trim());
}

const looksLikeAssignment = (o) => {
  const t = pickN(o, 'title');
  return typeof t === 'string' && (pickN(o, 'due') !== undefined || pickN(o, 'id') !== undefined && Object.keys(o).some((k) => /assign/i.test(k)));
};

/** Finds assignment-like records anywhere in a Blackbaud reply (it changes shape between versions). */
export function findAssignmentRows(json, depth = 0, out = []) {
  if (depth > 6 || json === null || typeof json !== 'object') return out;
  if (Array.isArray(json)) { for (const v of json) findAssignmentRows(v, depth + 1, out); return out; }
  if (looksLikeAssignment(json)) { out.push(json); return out; }
  for (const v of Object.values(json)) if (v && typeof v === 'object') findAssignmentRows(v, depth + 1, out);
  return out;
}

export function mapAssignments(rows, host, tz = defaultTz()) {
  const seen = new Set();
  const items = [];
  for (const r of rows) {
    const id = pickN(r, 'id');
    const title = stripHtml(pickN(r, 'title'));
    const dueAt = toIso(pickN(r, 'due'), tz);
    const key = id !== undefined ? String(id) : `${title}|${dueAt}`;
    if (!title || seen.has(key)) continue;
    seen.add(key);
    items.push({
      source: 'blackbaud',
      externalId: `bbl:${key}`,
      title,
      course: stripHtml(pickN(r, 'course')) || 'Blackbaud',
      description: stripHtml(pickN(r, 'description')).slice(0, 4000),
      dueAt,
      url: id !== undefined ? `https://${host}/app/student#assignmentdetail/${encodeURIComponent(id)}` : null,
      doneAtSource: isDoneStatus(pickN(r, 'status')),
      late: false,
      points: pickN(r, 'points') ?? null,
    });
  }
  return items;
}

/** A content-free description of a reply's structure, for the "what Blackbaud sent" note. */
export function describeShape(v, depth = 0) {
  if (Array.isArray(v)) return v.length ? `list of ${v.length} × ${depth < 3 ? describeShape(v[0], depth + 1) : '…'}` : 'empty list';
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (depth >= 3) return `{${keys.length} fields}`;
    return `{${keys.slice(0, 14).map((k) => (Array.isArray(v[k]) || (v[k] && typeof v[k] === 'object') ? `${k}: ${describeShape(v[k], depth + 1)}` : k)).join(', ')}${keys.length > 14 ? ', …' : ''}}`;
  }
  return typeof v;
}

async function getJson(host, path, session) {
  const res = await fetch(`https://${host}${path}`, {
    redirect: 'manual',
    headers: { Accept: 'application/json', cookie: session.cookie },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
    const e = new Error('Blackbaud session ended');
    e.expired = true;
    throw e;
  }
  const text = res.ok ? await res.text() : '';
  if (text.length > 5_000_000) throw new Error('Blackbaud sent an unexpectedly large reply');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, json, isHtml: /^\s*</.test(text) };
}

/**
 * Reads Assignment Center for the signed-in student. Blackbaud has served this
 * from different addresses over the years, so each is tried until one has work.
 * The returned list carries a `diagnostic` note describing what was received.
 */
export async function fetchAssignments(host, session, { sinceDays = 21, aheadDays = 60, tz } = {}) {
  const range = { dateStart: mdy(new Date(Date.now() - sinceDays * 864e5)), dateEnd: mdy(new Date(Date.now() + aheadDays * 864e5)) };
  const endpoints = [
    `/api/DataDirect/AssignmentCenterAssignments/?${new URLSearchParams({ format: 'json', filter: '2', ...range, persona: '2', statusList: '', sectionList: '' })}`,
    '/api/assignment2/StudentAssignmentCenterGet?displayByDueDate=true',
    `/api/DataDirect/AssignmentCenterAssignments/?${new URLSearchParams({ format: 'json', filter: '1', ...range, persona: '2', statusList: '', sectionList: '' })}`,
  ];
  const notes = [];
  for (const ep of endpoints) {
    const r = await getJson(host, ep, session);
    const name = ep.split('?')[0];
    if (!r.json) { notes.push(`${name} → ${r.status}${r.isHtml ? ' (web page)' : ''}`); continue; }
    const items = mapAssignments(findAssignmentRows(r.json), host, tz);
    if (items.length) {
      items.diagnostic = `${name} → ${items.length} assignments`;
      return items;
    }
    notes.push(`${name} → ${r.status}, ${describeShape(r.json)}`);
  }
  const empty = [];
  empty.diagnostic = `Signed in, but Blackbaud sent no assignments. ${notes.join(' | ')}`;
  console.warn(`[corlia-blackbaud] ${host}: ${empty.diagnostic}`);
  return empty;
}

// Sessions are reused for a while so the agent doesn't sign in on every sync.
const sessions = new Map(); // key -> { cookie, userId, at }
const SESSION_MS = 20 * 60_000;

export async function fetchWithLogin({ host, username, password, tz }) {
  const key = `${host}|${username}`;
  let s = sessions.get(key);
  if (s && Date.now() - s.at < SESSION_MS) {
    try { return await fetchAssignments(host, s, { tz }); }
    catch (err) { if (!err.expired) throw err; }
  }
  s = { ...(await signIn(host, username, password)), at: Date.now() };
  sessions.set(key, s);
  return fetchAssignments(host, s, { tz });
}

export const forgetSession = (host, username) => sessions.delete(`${host}|${username}`);
