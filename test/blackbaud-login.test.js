// Blackbaud username + password: the agent signs in on its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CORLIA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'corlia-bbl-'));
process.env.CORLIA_NO_LISTEN = '1';
process.env.SYNC_INTERVAL_MINUTES = '0';
delete process.env.ANTHROPIC_API_KEY;
delete process.env.CORLIA_SECRET;

const { installFakeFetch, blackbaudSite } = await import('./fixtures.js');
const { default: app } = await import('../server.js');
const { schoolHost, mapAssignments } = await import('../src/connectors/blackbaudLogin.js');
const db = await import('../src/db.js');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());
const restoreFetch = installFakeFetch();
test.after(() => restoreFetch());

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, redirect: 'manual', headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
}

test('school address forms and safety', () => {
  assert.equal(schoolHost('lakeside'), 'lakeside.myschoolapp.com');
  assert.equal(schoolHost(' Lakeside.MySchoolApp.com '), 'lakeside.myschoolapp.com');
  assert.equal(schoolHost('https://lakeside.myschoolapp.com/app/student#login'), 'lakeside.myschoolapp.com');
  for (const bad of ['', 'evil.com', 'myschoolapp.com', 'lakeside.myschoolapp.com.evil.com', 'http://127.0.0.1', 'https://a.myschoolapp.com@evil.com']) {
    assert.throws(() => schoolHost(bad));
  }
});

test('assignment rows map to clean items', () => {
  const [a] = mapAssignments([{ assignment_index_id: 7, short_description: '<b>Read</b> Act&nbsp;II', groupname: 'English', date_due: '12/9/2026 11:59 PM', assignment_status: 2 }], 'x.myschoolapp.com');
  assert.equal(a.title, 'Read Act II');
  assert.equal(a.externalId, 'bbl:7');
  assert.equal(a.doneAtSource, true);
  assert.equal(new Date(a.dueAt).getDate(), 9);
});

const stu = client();
let id;

test('student connects Blackbaud with username and password', async () => {
  const r = await stu('/api/signup', { method: 'POST', body: { role: 'student', name: 'Maya Chen', email: 'maya@x.org', password: 'longenough' } });
  id = r.data.user.id;
  const url = `/api/students/${id}/connections/blackbaud-login`;

  let e = await stu(url, { method: 'POST', body: { school: 'evil.example.com', username: 'a', password: 'b' } });
  assert.equal(e.status, 400); assert.match(e.data.error, /myschoolapp\.com/);
  e = await stu(url, { method: 'POST', body: { school: 'lakeside', username: 'maya.chen', password: 'wrong' } });
  assert.equal(e.status, 400); assert.match(e.data.error, /didn’t accept/);
  e = await stu(url, { method: 'POST', body: { school: 'sso', username: 'maya.chen', password: 'x' } });
  assert.equal(e.status, 400); assert.match(e.data.error, /Calendar link|calendar link/);
  e = await stu(url, { method: 'POST', body: { school: 'nope', username: 'maya.chen', password: 'x' } });
  assert.equal(e.status, 400); assert.match(e.data.error, /isn’t a Blackbaud school site/);

  const ok = await stu(url, { method: 'POST', body: { school: 'lakeside', username: 'maya.chen', password: blackbaudSite.password } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.found, 4);
  assert.deepEqual(ok.data.student.connections.blackbaudLogin, { connected: true, host: 'lakeside.myschoolapp.com', username: 'maya.chen' });
  const cl = await stu(`/api/students/${id}/checklist?range=all`);
  assert.equal(cl.data.stats.total, 4);
  assert.ok(cl.data.groups.flatMap((g) => g.items).some((i) => i.title === 'Enzyme Lab Write-Up' && i.sources.includes('blackbaud')));
  assert.ok(cl.data.groups.flatMap((g) => g.items).find((i) => i.title === 'Bring signed permission slip').done);
});

test('password is stored encrypted, never in plain text or in API replies', async () => {
  await db.flush();
  const raw = fs.readFileSync(path.join(process.env.CORLIA_DATA_DIR, 'corlia.json'), 'utf8');
  assert.ok(!raw.includes(blackbaudSite.password));
  assert.match(raw, /"password": "v1:/);
  const me = await stu('/api/me');
  assert.ok(!JSON.stringify(me.data).includes(blackbaudSite.password));
  assert.ok(!JSON.stringify(me.data).includes('v1:'));
  assert.ok(fs.existsSync(path.join(process.env.CORLIA_DATA_DIR, 'secret.key')));
});

test('agent reuses its Blackbaud session, and signs in again when it expires', async () => {
  const before = blackbaudSite.signIns;
  let s = await stu(`/api/students/${id}/sync`, { method: 'POST' });
  assert.deepEqual(s.data.summary.errors, []);
  assert.equal(blackbaudSite.signIns, before);
  blackbaudSite.sessions.clear(); // Blackbaud logs the session out
  s = await stu(`/api/students/${id}/sync`, { method: 'POST' });
  assert.deepEqual(s.data.summary.errors, []);
  assert.equal(blackbaudSite.signIns, before + 1);
  assert.equal(s.data.summary.archived, 0);
});

test('changed password shows up as a clear sync problem and keeps the list', async () => {
  const old = blackbaudSite.password;
  blackbaudSite.password = 'changed-at-school';
  blackbaudSite.sessions.clear();
  const s = await stu(`/api/students/${id}/sync`, { method: 'POST' });
  assert.equal(s.data.summary.errors[0].feed, 'blackbaud-login');
  assert.match(s.data.summary.errors[0].error, /didn’t accept/);
  assert.equal((await stu(`/api/students/${id}/checklist?range=all`)).data.stats.total, 4);
  blackbaudSite.password = old;
});

test('switching to the calendar link replaces the sign-in; disconnect works', async () => {
  const r = await stu(`/api/students/${id}/connections/blackbaud-ical`, { method: 'POST', body: { url: 'https://school.myschoolapp.example.com/feed.ics' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.student.connections.blackbaudLogin.connected, false);
  assert.equal(r.data.student.connections.blackbaudIcal.connected, true);
  const again = await stu(`/api/students/${id}/connections/blackbaud-login`, { method: 'POST', body: { school: 'lakeside', username: 'maya.chen', password: blackbaudSite.password } });
  assert.equal(again.data.student.connections.blackbaudIcal.connected, false);
  const d = await stu(`/api/students/${id}/connections/blackbaud-login`, { method: 'DELETE' });
  assert.equal(d.data.student.connections.blackbaudLogin.connected, false);
  await db.flush();
  assert.ok(!fs.readFileSync(path.join(process.env.CORLIA_DATA_DIR, 'corlia.json'), 'utf8').includes('"login"'));
});

test('other people cannot connect or see the login', async () => {
  const x = client();
  await x('/api/signup', { method: 'POST', body: { role: 'parent', name: 'X', email: 'x@x.org', password: 'longenough' } });
  assert.equal((await x(`/api/students/${id}/connections/blackbaud-login`, { method: 'POST', body: { school: 'lakeside', username: 'a', password: 'b' } })).status, 404);
});

test('Blackbaud’s newer Assignment Center format is read too', async () => {
  const c = client();
  const r = await c('/api/signup', { method: 'POST', body: { role: 'student', name: 'Ava', email: 'ava@x.org', password: 'longenough' } });
  blackbaudSite.mode = 'assignment2';
  try {
    const ok = await c(`/api/students/${r.data.user.id}/connections/blackbaud-login`, { method: 'POST', body: { school: 'lakeside', username: 'maya.chen', password: blackbaudSite.password } });
    assert.equal(ok.data.found, 4, JSON.stringify(ok.data));
    const items = (await c(`/api/students/${r.data.user.id}/checklist?range=all`)).data.groups.flatMap((g) => g.items);
    const lab = items.find((i) => i.title === 'Enzyme Lab Write-Up');
    assert.equal(lab.course, 'AP Bio (2)');
    assert.equal(new Date(lab.dueAt).getHours(), 8);
    assert.equal(items.find((i) => i.title === 'Bring signed permission slip').done, true);
    assert.equal(ok.data.student.lastSyncInfo.find((x) => x.feed === 'blackbaud-login').found, 4);
  } finally { blackbaudSite.mode = 'datadirect'; }
});

test('an empty Blackbaud reply is reported, not silently shown as “all clear”', async () => {
  const c = client();
  const r = await c('/api/signup', { method: 'POST', body: { role: 'student', name: 'Ben', email: 'ben@x.org', password: 'longenough' } });
  blackbaudSite.mode = 'empty';
  try {
    const ok = await c(`/api/students/${r.data.user.id}/connections/blackbaud-login`, { method: 'POST', body: { school: 'lakeside', username: 'maya.chen', password: blackbaudSite.password } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.found, 0);
    assert.match(ok.data.note, /no assignments/);
    assert.match(ok.data.note, /StudentAssignmentCenterGet → 200, \{DueToday: empty list/);
    const info = ok.data.student.lastSyncInfo.find((x) => x.feed === 'blackbaud-login');
    assert.equal(info.found, 0);
    assert.ok(!info.note.includes('maya'));
  } finally { blackbaudSite.mode = 'datadirect'; }
});

test('pasting the Assignment Center page instead of the feed gives a clear fix', async () => {
  const c = client();
  const r = await c('/api/signup', { method: 'POST', body: { role: 'student', name: 'Cy', email: 'cy@x.org', password: 'longenough' } });
  const url = `/api/students/${r.data.user.id}/connections/blackbaud-ical`;
  let e = await c(url, { method: 'POST', body: { url: 'https://page.myschoolapp.example.com/app/student#studentmyday/assignment-center' } });
  assert.equal(e.status, 400);
  assert.match(e.data.error, /web page, not the calendar feed/);
  e = await c(url, { method: 'POST', body: { url: 'https://redir.myschoolapp.example.com/podium/feed/iCal.aspx?z=1' } });
  assert.equal(e.status, 400);
  assert.match(e.data.error, /web page|sign-in/);
  // what a real Blackbaud school sends for an expired or wrong feed link: 200, text/calendar, empty body
  e = await c(url, { method: 'POST', body: { url: 'https://empty.myschoolapp.example.com/podium/feed/iCal.aspx?z=expired' } });
  assert.equal(e.status, 400);
  assert.match(e.data.error, /empty calendar/);
  assert.equal((await c('/api/me')).data.students[0].connections.blackbaudIcal.connected, false);
});
