// Test-only fixtures: realistic Google Classroom API + Blackbaud iCal responses.
// Installs a fake global fetch so connector code runs exactly as in production.

const day = (n, h = 23, m = 59) => { const d = new Date(); d.setDate(d.getDate() + n); d.setHours(h, m, 0, 0); return d; };
const gDate = (d) => ({ dueDate: { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }, dueTime: { hours: d.getUTCHours(), minutes: d.getUTCMinutes() } });
const ics = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export function googleData() {
  return {
    courses: [
      { id: 'c1', name: 'AP Biology', section: 'Period 2' },
      { id: 'c2', name: 'AP Calculus AB' },
      { id: 'c3', name: 'English 11 Honors' },
      { id: 'c4', name: 'US History', section: 'Period 4' },
    ],
    work: {
      c1: [{ id: 'w1', title: 'Lab Report: Enzyme Activity', description: 'Write up the catalase lab with a graph.', ...gDate(day(1, 8, 0)), alternateLink: 'https://classroom.google.com/c/c1/a/w1', maxPoints: 50 }],
      c2: [
        { id: 'w2', title: 'Problem Set 12 (Derivatives)', ...gDate(day(2, 8, 0)), alternateLink: 'https://classroom.google.com/c/c2/a/w2' },
        { id: 'w3', title: 'Problem Set 11 (Limits)', ...gDate(day(-1, 8, 0)), alternateLink: 'https://classroom.google.com/c/c2/a/w3' },
      ],
      c3: [{ id: 'w4', title: 'Gatsby Essay – Final Draft', ...gDate(day(5)), alternateLink: 'https://classroom.google.com/c/c3/a/w4' }],
      c4: [
        { id: 'w5', title: 'Chapter 7 Reading Questions', ...gDate(day(0)), alternateLink: 'https://classroom.google.com/c/c4/a/w5' },
        { id: 'w6', title: 'Museum Reflection', ...gDate(day(-1)), alternateLink: 'https://classroom.google.com/c/c4/a/w6' },
      ],
    },
    subs: { c4: [{ courseWorkId: 'w6', state: 'TURNED_IN' }] },
  };
}

export function blackbaudIcs() {
  const ev = (uid, summary, d, desc = '') => [
    'BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${ics(new Date())}`, `DTSTART:${ics(d)}`, `SUMMARY:${summary}`,
    desc ? `DESCRIPTION:${desc}` : null, 'END:VEVENT'].filter(Boolean).join('\r\n');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Blackbaud//Assignment Center//EN',
    ev('bb-1', 'AP Bio (2): Enzyme Lab Write-Up', day(1, 8, 0), 'Lab report on catalase\\, graph required.'),
    ev('bb-2', 'Calculus AB: PS 12 – derivatives', day(2, 8, 0), 'p.214 #1-30 odd'),
    ev('bb-3', 'English 11H: The Great Gatsby essay (final)', day(5)),
    ev('bb-4', 'Advisory: Bring signed permission slip', day(1, 8, 0)),
    ev('bb-5', 'Chemistry Honors: Chem Ch. 9 Worksheet', day(4, 8, 0)),
    ev('bb-6', 'English 11H: Read Act II', day(2, 8, 0)),
    ev('bb-7', 'Calculus AB: Problem Set 11 – Limits', day(-1, 8, 0)),
    'END:VCALENDAR'].join('\r\n');
}

const CLASSROOM = 'https://www.googleapis.com/auth/classroom.courses.readonly https://www.googleapis.com/auth/classroom.coursework.me.readonly';

/** What Google's token endpoint answers. Tests may change these fields between calls. */
export const googleAccount = { sub: 'g-1001', email: 'maya.chen@lakeside.example.org', name: 'Maya Chen', scope: `openid email profile ${CLASSROOM}` };

function fakeIdToken(a) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return [b64({ alg: 'RS256' }), b64({ iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID, sub: a.sub, email: a.email, email_verified: true, name: a.name, iat: now, exp: now + 3600 }), 'sig'].join('.');
}

const mdyt = (d) => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()} ${((d.getHours() + 11) % 12) + 1}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;

/** A fake Blackbaud school site (lakeside.myschoolapp.com) for username + password sign-in. */
export const blackbaudSite = {
  username: 'maya.chen', password: 'correct-horse-9',
  signIns: 0, sessions: new Set(),
  mode: 'datadirect', // which Blackbaud reply format this fake school uses: datadirect | assignment2 | empty
  rows: () => [
    { assignment_index_id: 9001, short_description: 'Enzyme Lab Write-Up', long_description: '<p>Lab report on catalase, graph required.</p>', groupname: 'AP Bio (2)', date_due: mdyt(day(1, 8, 0)), assignment_status: -1 },
    { assignment_index_id: 9002, short_description: 'PS 12 &ndash; derivatives', groupname: 'Calculus AB', date_due: mdyt(day(2, 8, 0)), assignment_status: -1 },
    { assignment_index_id: 9003, short_description: 'Bring signed permission slip', groupname: 'Advisory', date_due: mdyt(day(1, 8, 0)), assignment_status: 1 },
    { assignment_index_id: 9004, short_description: 'Chem Ch. 9 Worksheet', groupname: 'Chemistry Honors', date_due: mdyt(day(4, 8, 0)), assignment_status: 0 },
  ],
};

async function fakeBlackbaud(url, init, json) {
  if (url.hostname === 'sso.myschoolapp.com') return new Response(null, { status: 302, headers: { location: 'https://app.blackbaud.com/signin' } });
  if (url.hostname !== 'lakeside.myschoolapp.com') return new Response('nf', { status: 404 });
  if (url.pathname === '/api/SignIn' && init?.method === 'POST') {
    const b = JSON.parse(init.body);
    if (b.Username !== blackbaudSite.username || b.Password !== blackbaudSite.password) return json({ LoginSuccessful: false });
    blackbaudSite.signIns++;
    const t = `t${blackbaudSite.signIns}x${Math.random().toString(36).slice(2)}`;
    blackbaudSite.sessions.add(t);
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.append('set-cookie', `t=${t}; path=/; secure; HttpOnly`);
    headers.append('set-cookie', 'bridge=abc; path=/');
    return new Response(JSON.stringify({ LoginSuccessful: true, CurrentUserId: 4242 }), { headers });
  }
  if (url.pathname === '/api/DataDirect/AssignmentCenterAssignments/') {
    const t = /(?:^|; )t=([^;]+)/.exec(new Headers(init?.headers).get('cookie') || '')?.[1];
    if (!t || !blackbaudSite.sessions.has(t)) return new Response(null, { status: 302, headers: { location: '/app' } });
    if (url.searchParams.get('format') !== 'json' || !url.searchParams.get('dateStart')) return json({ error: 'bad' }, 400);
    return json(blackbaudSite.mode === 'datadirect' ? blackbaudSite.rows() : []);
  }
  if (url.pathname === '/api/assignment2/StudentAssignmentCenterGet') {
    const t = /(?:^|; )t=([^;]+)/.exec(new Headers(init?.headers).get('cookie') || '')?.[1];
    if (!t || !blackbaudSite.sessions.has(t)) return new Response(null, { status: 302, headers: { location: '/app' } });
    if (blackbaudSite.mode !== 'assignment2') return json({ DueToday: [], DueTomorrow: [], Sections: [] });
    const r = blackbaudSite.rows().map((x) => ({
      AssignmentId: x.assignment_index_id + 100, AssignmentIndexId: x.assignment_index_id, ShortDescription: x.short_description,
      GroupName: x.groupname, DateDue: `/Date(${new Date(x.date_due).getTime()})/`, AssignmentStatusType: x.assignment_status,
    }));
    return json({ DueToday: r.slice(0, 1), DueTomorrow: r.slice(1, 3), DueThisWeek: r.slice(3), Sections: [{ SectionId: 1, GroupName: 'AP Bio (2)' }] });
  }
  return new Response('nf', { status: 404 });
}

export function installFakeFetch({ g = googleData(), ics: icsText = blackbaudIcs(), onAnthropic } = {}) {
  const real = globalThis.fetch;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === 'oauth2.googleapis.com') {
      const a = googleAccount;
      return json({ access_token: 'tok', expires_in: 3600, refresh_token: 'refresh', scope: a.scope, ...(a.scope.includes('openid') && { id_token: fakeIdToken(a) }) });
    }
    if (url.hostname === 'classroom.googleapis.com') {
      const p = url.pathname;
      if (p === '/v1/courses') return json({ courses: g.courses });
      let m = p.match(/^\/v1\/courses\/(\w+)\/courseWork$/);
      if (m) return json({ courseWork: g.work[m[1]] || [] });
      m = p.match(/^\/v1\/courses\/(\w+)\/courseWork\/-\/studentSubmissions$/);
      if (m) return json({ studentSubmissions: g.subs[m[1]] || [] });
      return json({ error: 'nf' }, 404);
    }
    if (url.hostname.endsWith('.myschoolapp.com')) return fakeBlackbaud(url, init, json);
    if (url.hostname === 'empty.myschoolapp.example.com') return new Response('', { headers: { 'content-type': 'text/calendar', 'content-disposition': 'attachment; filename=CalExport.ics' } });
    if (url.hostname === 'page.myschoolapp.example.com') return new Response('<!DOCTYPE html><html><body>Assignment Center</body></html>', { headers: { 'content-type': 'text/html' } });
    if (url.hostname === 'redir.myschoolapp.example.com') return new Response(null, { status: 302, headers: { location: 'https://redir.myschoolapp.example.com/app#login' } });
    if (url.hostname === 'school.myschoolapp.example.com') return new Response(icsText, { headers: { 'content-type': 'text/calendar' } });
    if (url.hostname === 'api.anthropic.com' && onAnthropic) return onAnthropic(url, init);
    return real(input, init);
  };
  return () => { globalThis.fetch = real; };
}
