import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CORLIA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'corlia-acct-'));
process.env.CORLIA_NO_LISTEN = '1';
process.env.SYNC_INTERVAL_MINUTES = '0';
delete process.env.RESEND_API_KEY;

const { default: app } = await import('../server.js');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, redirect: 'manual', headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = await res.text();
    try { data = JSON.parse(data); } catch { /* not JSON */ }
    return { status: res.status, data, headers: res.headers };
  };
}

// The reset link is logged when email isn't configured; catch it there.
async function resetLinkFor(c, email) {
  const orig = console.log;
  let logged = '';
  console.log = (...a) => { logged += a.join(' '); };
  try { assert.equal((await c('/api/password/forgot', { method: 'POST', body: { email } })).status, 200); }
  finally { console.log = orig; }
  return logged.match(/token=([a-f0-9]{64})/)?.[1] || null;
}

const stu = client(), stu2 = client(), par = client(), anon = client();

test('security headers are set', async () => {
  const r = await anon('/login');
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await anon('/privacy')).status, 200);
});

test('password reset by emailed link', async () => {
  await stu('/api/signup', { method: 'POST', body: { role: 'student', name: 'Ada Park', email: 'ada@x.com', password: 'firstpass1' } });
  await stu2('/api/login', { method: 'POST', body: { email: 'ada@x.com', password: 'firstpass1' } });
  // Unknown emails get the same answer and no link.
  assert.equal(await resetLinkFor(anon, 'nobody@x.com'), null);
  const token = await resetLinkFor(anon, 'ADA@x.com');
  assert.ok(token);
  assert.equal((await anon('/api/password/reset', { method: 'POST', body: { token, password: 'short' } })).status, 400);
  const r = await anon('/api/password/reset', { method: 'POST', body: { token, password: 'secondpass2' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.redirect, '/student');
  assert.equal((await anon('/api/me')).status, 200, 'signed in after reset');
  assert.equal((await stu2('/api/me')).status, 401, 'old sessions signed out');
  assert.equal((await anon('/api/password/reset', { method: 'POST', body: { token, password: 'thirdpass3' } })).status, 400, 'link works once');
  assert.equal((await client()('/api/login', { method: 'POST', body: { email: 'ada@x.com', password: 'secondpass2' } })).status, 200);
});

test('profile and password changes', async () => {
  await stu('/api/login', { method: 'POST', body: { email: 'ada@x.com', password: 'secondpass2' } });
  const r = await stu('/api/account', { method: 'PATCH', body: { name: '  Ada P. ', grade: '10', school: 'Buckley' } });
  assert.equal(r.data.user.name, 'Ada P.');
  assert.equal(r.data.user.school, 'Buckley');
  assert.equal((await stu('/api/account', { method: 'PATCH', body: { name: '' } })).status, 400);
  assert.equal((await stu('/api/account/password', { method: 'POST', body: { currentPassword: 'wrong', newPassword: 'thirdpass3' } })).status, 403);
  assert.equal((await stu('/api/account/password', { method: 'POST', body: { currentPassword: 'secondpass2', newPassword: 'thirdpass3' } })).status, 200);
  assert.equal((await stu('/api/me')).status, 200, 'still signed in on this device');
});

test('deleting a student removes their data and parent links', async () => {
  const me = await stu('/api/me');
  const s = me.data.students[0];
  await par('/api/signup', { method: 'POST', body: { role: 'parent', name: 'Kim Park', email: 'kim@x.com', password: 'parentpass1' } });
  assert.equal((await par('/api/family/link', { method: 'POST', body: { code: s.familyCode } })).status, 200);
  assert.equal((await stu(`/api/students/${s.id}/assignments`, { method: 'POST', body: { title: 'Essay' } })).status, 201);

  assert.equal((await stu('/api/account', { method: 'DELETE', body: { password: 'nope' } })).status, 403);
  assert.equal((await stu('/api/account', { method: 'DELETE', body: { password: 'thirdpass3' } })).status, 200);
  assert.equal((await stu('/api/me')).status, 401);
  assert.equal((await par('/api/me')).data.students.length, 0);
  assert.equal((await par(`/api/students/${s.id}/checklist`)).status, 404);
  assert.equal((await client()('/api/login', { method: 'POST', body: { email: 'ada@x.com', password: 'thirdpass3' } })).status, 401);
});
