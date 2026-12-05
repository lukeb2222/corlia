// Blackbaud sign-in with the student's own username and password.
//
// Works for schools whose students sign in to Blackbaud (myschoolapp.com)
// with a Blackbaud username and password. Schools that send students through
// Google, Microsoft or Blackbaud ID sign-in can't be read this way. Those
// students use the Assignment Center calendar link instead.
//
// The agent signs in the same way the Blackbaud website does, then reads
// Assignment Center. It only reads; it never submits or changes anything.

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
    throw new Error('Blackbaud didn’t accept that username and password');
  }
  const cookie = cookiesFrom(res);
  if (!res.ok || !cookie) throw new Error(`Blackbaud sign-in failed (${res.status})`);
  return { cookie, userId: data.CurrentUserId ?? data.UserId ?? null };
}

const mdy = (d) => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
const pick = (o, ...keys) => keys.map((k) => o?.[k]).find((v) => v !== undefined && v !== null && v !== '');
const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, '’').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const DONE = new Set(['1', '2', 'completed', 'graded', 'turned in', 'submitted']);

function toIso(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function mapAssignments(rows, host) {
  return rows.map((r) => {
    const id = pick(r, 'assignment_index_id', 'AssignmentIndexId', 'assignment_id', 'AssignmentId', 'id');
    const status = String(pick(r, 'assignment_status', 'AssignmentStatus', 'status') ?? '').toLowerCase();
    return {
      source: 'blackbaud',
      externalId: `bbl:${id}`,
      title: stripHtml(pick(r, 'short_description', 'ShortDescription', 'title', 'name')) || 'Untitled assignment',
      course: stripHtml(pick(r, 'groupname', 'GroupName', 'section_name', 'SectionName', 'course_title')) || 'Blackbaud',
      description: stripHtml(pick(r, 'long_description', 'LongDescription', 'description')).slice(0, 4000),
      dueAt: toIso(pick(r, 'date_due', 'DateDue', 'due_date')),
      url: id ? `https://${host}/app/student#assignmentdetail/${encodeURIComponent(id)}` : null,
      doneAtSource: DONE.has(status),
      late: false,
      points: pick(r, 'max_grade', 'MaxGrade', 'max_points') ?? null,
    };
  }).filter((it) => it.externalId !== 'bbl:undefined');
}

/** Reads Assignment Center for the signed-in student. */
export async function fetchAssignments(host, session, { sinceDays = 21, aheadDays = 60 } = {}) {
  const q = new URLSearchParams({
    format: 'json',
    filter: '2',
    dateStart: mdy(new Date(Date.now() - sinceDays * 864e5)),
    dateEnd: mdy(new Date(Date.now() + aheadDays * 864e5)),
    persona: '2',
    statusList: '',
    sectionList: '',
  });
  const res = await fetch(`https://${host}${ASSIGNMENTS}?${q}`, {
    redirect: 'manual',
    headers: { Accept: 'application/json', cookie: session.cookie },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
    const e = new Error('Blackbaud session ended');
    e.expired = true;
    throw e;
  }
  if (!res.ok) throw new Error(`Blackbaud Assignment Center returned ${res.status}`);
  const text = await res.text();
  if (text.length > 5_000_000) throw new Error('Blackbaud sent an unexpectedly large reply');
  let json;
  try { json = JSON.parse(text); } catch { throw new Error('Blackbaud Assignment Center sent something Corlia couldn’t read'); }
  const rows = Array.isArray(json) ? json : json.value || json.Assignments || json.assignments || [];
  return mapAssignments(rows, host);
}

// Sessions are reused for a while so the agent doesn't sign in on every sync.
const sessions = new Map(); // key -> { cookie, userId, at }
const SESSION_MS = 20 * 60_000;

export async function fetchWithLogin({ host, username, password }) {
  const key = `${host}|${username}`;
  let s = sessions.get(key);
  if (s && Date.now() - s.at < SESSION_MS) {
    try { return await fetchAssignments(host, s); }
    catch (err) { if (!err.expired) throw err; }
  }
  s = { ...(await signIn(host, username, password)), at: Date.now() };
  sessions.set(key, s);
  return fetchAssignments(host, s);
}

export const forgetSession = (host, username) => sessions.delete(`${host}|${username}`);
