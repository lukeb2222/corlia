// Parent invite links and "Continue with Google" (Google configured on this server).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CORLIA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'corlia-login-'));
process.env.CORLIA_NO_LISTEN = '1';
process.env.SYNC_INTERVAL_MINUTES = '0';
process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
delete process.env.ANTHROPIC_API_KEY;
delete process.env.BASE_URL;

const { installFakeFetch, googleAccount } = await import('./fixtures.js');
const { default: app } = await import('../server.js');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());
const restoreFetch = installFakeFetch();
test.after(() => restoreFetch());

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(p.startsWith('http') ? p : base + p, { method, redirect: 'manual', headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, loc: res.headers.get('location'), type: res.headers.get('content-type') };
  };
}

/** Walk the Google round trip: start → (Google) → callback. Returns the final redirect. */
async function googleRoundTrip(c, startPath) {
  const start = await c(startPath);
  assert.equal(start.status, 302);
  const to = new URL(start.loc);
  assert.equal(to.hostname, 'accounts.google.com');
  const state = to.searchParams.get('state');
  return { scope: to.searchParams.get('scope'), done: await c(`/auth/google/callback?state=${state}&code=abc`) };
}

const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};

let studentId, inviteUrl, code;

test('student: one Google click creates the account and connects Classroom', async () => {
  const stu = client();
  const { scope, done } = await googleRoundTrip(stu, '/auth/google/login?role=student');
  assert.match(scope, /openid/);
  assert.match(scope, /classroom\.coursework\.me\.readonly/);
  assert.match(done.loc, /^\/student\?connected=Google%20Classroom&welcome=1/);
  const me = await stu('/api/me');
  assert.equal(me.data.user.role, 'student');
  assert.equal(me.data.user.name, 'Maya Chen');
  assert.equal(me.data.user.email, 'maya.chen@lakeside.example.org');
  const s = me.data.students[0];
  assert.equal(s.connections.google.connected, true);
  studentId = s.id;
  inviteUrl = s.inviteUrl;
  code = s.familyCode.replace('-', '');
  assert.equal(inviteUrl, `${base}/join/${code}`);
  // the first sync starts by itself
  assert.ok(await waitFor(async () => (await stu(`/api/students/${studentId}/checklist?range=all`)).data.stats?.total > 0));

  const qr = await stu('/api/family/qr.svg');
  assert.equal(qr.status, 200);
  assert.match(qr.type, /image\/svg\+xml/);
  assert.match(qr.data, /^<svg/);
});

test('returning student signs in with Google, no duplicate account; password login explains', async () => {
  const again = client();
  const { done } = await googleRoundTrip(again, '/auth/google/login');
  assert.match(done.loc, /^\/student/);
  assert.equal((await again('/api/me')).data.user.id, studentId);
  const pw = await client()('/api/login', { method: 'POST', body: { email: googleAccount.email, password: 'whatever123' } });
  assert.equal(pw.status, 401);
  assert.match(pw.data.error, /Continue with Google/);
});

test('unknown Google account with no role is sent to sign up', async () => {
  Object.assign(googleAccount, { sub: 'g-2002', email: 'nobody@example.org', name: 'Nobody' });
  const { done } = await googleRoundTrip(client(), '/auth/google/login');
  assert.match(done.loc, /^\/login\?mode=signup&error=/);
});

test('parent opens the invite link on their phone and signs up already linked', async () => {
  const phone = client();
  const j = await phone(`/join/${code}`);
  assert.equal(j.loc, `/login?mode=signup&role=parent&invite=${code}`);
  const info = await phone(`/api/invite/${code}`);
  assert.deepEqual(info.data, { studentFirstName: 'Maya' });
  assert.equal((await phone('/api/invite/ZZZZZZZZ')).status, 404);

  const r = await phone('/api/signup', { method: 'POST', body: { role: 'parent', name: 'Jordan Chen', email: 'jordan@example.org', password: 'longenough', invite: code } });
  assert.equal(r.status, 201);
  assert.equal(r.data.redirect, '/parent?linked=Maya%20Chen');
  const me = await phone('/api/me');
  assert.deepEqual(me.data.students.map((s) => s.id), [studentId]);
  assert.equal(me.data.students[0].familyCode, undefined);
  assert.equal(me.data.students[0].inviteUrl, undefined);
  assert.equal((await phone(`/api/students/${studentId}/checklist`)).status, 200);
  assert.equal((await phone('/api/family/qr.svg')).status, 403);
});

test('existing parent signs in from the invite link and gets linked', async () => {
  const p = client();
  await p('/api/signup', { method: 'POST', body: { role: 'parent', name: 'Sam Chen', email: 'sam@example.org', password: 'longenough' } });
  assert.equal((await p(`/api/students/${studentId}/checklist`)).status, 404);
  const j = await p(`/join/${code}`);
  assert.equal(j.loc, '/parent?linked=Maya%20Chen');
  assert.equal((await p(`/api/students/${studentId}/checklist`)).status, 200);

  const q = client();
  await q('/api/signup', { method: 'POST', body: { role: 'parent', name: 'Alex', email: 'alex@example.org', password: 'longenough' } });
  await q('/api/logout', { method: 'POST' });
  const l = await q('/api/login', { method: 'POST', body: { email: 'alex@example.org', password: 'longenough', invite: code } });
  assert.equal(l.data.redirect, '/parent?linked=Maya%20Chen');
});

test('parent Continue with Google from an invite: sign-in scopes only, linked', async () => {
  Object.assign(googleAccount, { sub: 'g-3003', email: 'riley@gmail.example', name: 'Riley Chen', scope: 'openid email profile' });
  const phone = client();
  const { scope, done } = await googleRoundTrip(phone, `/auth/google/login?role=parent&invite=${code}`);
  assert.doesNotMatch(scope, /classroom/);
  assert.equal(done.loc, '/parent?linked=Maya%20Chen');
  const me = await phone('/api/me');
  assert.equal(me.data.user.role, 'parent');
  assert.deepEqual(me.data.students.map((s) => s.id), [studentId]);
});

test('student who unticks Classroom still gets an account and a clear message', async () => {
  Object.assign(googleAccount, { sub: 'g-4004', email: 'leo@lakeside.example.org', name: 'Leo', scope: 'openid email profile' });
  const c = client();
  const { done } = await googleRoundTrip(c, '/auth/google/login?role=student');
  assert.match(done.loc, /^\/student\?connectError=.*#connections$/);
  const me = await c('/api/me');
  assert.equal(me.data.students[0].connections.google.connected, false);
});

test('a new family code retires the old invite link', async () => {
  const stu = client();
  Object.assign(googleAccount, { sub: 'g-1001', email: 'maya.chen@lakeside.example.org', name: 'Maya Chen', scope: 'openid email profile https://www.googleapis.com/auth/classroom.courses.readonly https://www.googleapis.com/auth/classroom.coursework.me.readonly' });
  await googleRoundTrip(stu, '/auth/google/login');
  await stu('/api/family/code', { method: 'POST' });
  assert.equal((await client()(`/api/invite/${code}`)).status, 404);
  assert.match((await client()(`/join/${code}`)).loc, /invite=/); // still lands on sign-up; the code just won't link
  const fresh = (await stu('/api/me')).data.students[0];
  assert.notEqual(fresh.familyCode.replace('-', ''), code);
});
