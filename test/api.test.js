import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CORLIA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'corlia-api-'));
process.env.CORLIA_NO_LISTEN = '1';
process.env.SYNC_INTERVAL_MINUTES = '0';
delete process.env.ANTHROPIC_API_KEY;

const { installFakeFetch } = await import('./fixtures.js');
const { default: app } = await import('../server.js');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());
const restoreFetch = installFakeFetch();
test.after(() => restoreFetch());

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body, raw } = {}) => {
    const res = await fetch(base + p, { method, redirect: 'manual', headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    if (raw) return res;
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
}

const stu = client(), par = client(), other = client(), anon = client();
let student, parent, family;

test('signup validates input', async () => {
  assert.equal((await stu('/api/signup', { method: 'POST', body: { role: 'student', name: 'Maya', email: 'bad', password: 'longenough' } })).status, 400);
  assert.equal((await stu('/api/signup', { method: 'POST', body: { role: 'student', name: 'Maya', email: 'm@x.com', password: 'short' } })).status, 400);
  assert.equal((await stu('/api/signup', { method: 'POST', body: { role: 'admin', name: 'Maya', email: 'm@x.com', password: 'longenough' } })).status, 400);
});

test('student and parent sign up; pages route by role', async () => {
  const r = await stu('/api/signup', { method: 'POST', body: { role: 'student', name: 'Maya Chen', email: 'Maya@x.com', password: 'longenough', grade: '11', school: 'Lakeside' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.redirect, '/student');
  student = r.data.user;
  assert.equal((await stu('/api/signup', { method: 'POST', body: { role: 'student', name: 'Dup', email: 'maya@x.com', password: 'longenough' } })).status, 409);
  const p = await par('/api/signup', { method: 'POST', body: { role: 'parent', name: 'Jordan Chen', email: 'jordan@x.com', password: 'longenough' } });
  assert.equal(p.status, 201);
  parent = p.data.user;
  await other('/api/signup', { method: 'POST', body: { role: 'parent', name: 'Stranger', email: 's@x.com', password: 'longenough' } });

  assert.equal((await anon('/student')).status, 302);
  assert.equal((await anon('/api/me')).status, 401);
  assert.equal((await stu('/student')).status, 200);
  assert.equal((await stu('/parent')).headers.get('location'), '/student');
  assert.equal((await par('/student')).headers.get('location'), '/parent');
  const me = await stu('/api/me');
  family = me.data.students[0].familyCode;
  assert.match(family, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
});

test('login works and wrong password is rejected', async () => {
  const c = client();
  assert.equal((await c('/api/login', { method: 'POST', body: { email: 'maya@x.com', password: 'nope-nope' } })).status, 401);
  const ok = await c('/api/login', { method: 'POST', body: { email: 'MAYA@x.com', password: 'longenough' } });
  assert.equal(ok.status, 200);
  assert.equal((await c('/api/me')).data.user.name, 'Maya Chen');
  await c('/api/logout', { method: 'POST' });
  assert.equal((await c('/api/me')).status, 401);
});

test('parent links with family code; strangers cannot see the student', async () => {
  assert.equal((await par('/api/family/link', { method: 'POST', body: { code: 'ZZZZ-ZZZZ' } })).status, 404);
  const r = await par('/api/family/link', { method: 'POST', body: { code: family.toLowerCase().replace('-', '') } });
  assert.equal(r.status, 200);
  assert.equal(r.data.student.name, 'Maya Chen');
  assert.equal((await par(`/api/students/${student.id}/checklist`)).status, 200);
  assert.equal((await other(`/api/students/${student.id}/checklist`)).status, 404);
  assert.equal((await other(`/api/students/${student.id}/checklist.pdf`)).status, 404);
  assert.equal((await stu('/api/family/link', { method: 'POST', body: { code: family } })).status, 403);
  const me = await stu('/api/me');
  assert.equal(me.data.students[0].parents[0].name, 'Jordan Chen');
});

test('student and parent can both type in assignments', async () => {
  const due = new Date(Date.now() + 864e5).toISOString();
  const a = await stu(`/api/students/${student.id}/assignments`, { method: 'POST', body: { title: 'Study for chem quiz', course: 'Chemistry', dueAt: due } });
  assert.equal(a.status, 201);
  assert.deepEqual(a.data.assignment.sources, ['student']);
  const b = await par(`/api/students/${student.id}/assignments`, { method: 'POST', body: { title: 'Return library books', dueAt: due } });
  assert.equal(b.status, 201);
  assert.deepEqual(b.data.assignment.sources, ['parent']);
  assert.equal(b.data.assignment.course, 'Personal');
  assert.equal((await stu(`/api/students/${student.id}/assignments`, { method: 'POST', body: { title: '  ' } })).status, 400);
  assert.equal((await stu(`/api/students/${student.id}/assignments`, { method: 'POST', body: { title: 'x', dueAt: 'not a date' } })).status, 400);
  assert.equal((await other(`/api/students/${student.id}/assignments`, { method: 'POST', body: { title: 'x' } })).status, 404);

  // toggle, review, edit, delete
  const id = a.data.assignment.id;
  assert.equal((await par(`/api/assignments/${id}`, { method: 'PATCH', body: { done: true } })).data.assignment.done, true);
  assert.equal((await stu(`/api/assignments/${id}`, { method: 'PATCH', body: { parentReviewed: true } })).status, 403);
  assert.equal((await par(`/api/assignments/${id}`, { method: 'PATCH', body: { parentReviewed: true } })).data.assignment.parentReviewed, true);
  const ed = await stu(`/api/assignments/${id}`, { method: 'PATCH', body: { title: 'Study for chem quiz (ch. 9)', course: 'Chemistry Honors' } });
  assert.equal(ed.data.assignment.title, 'Study for chem quiz (ch. 9)');
  assert.equal((await other(`/api/assignments/${id}`, { method: 'PATCH', body: { done: false } })).status, 404);
  const cl = await stu(`/api/students/${student.id}/checklist?range=week`);
  assert.equal(cl.data.stats.total, 2);
  assert.equal(cl.data.stats.done, 1);
  assert.equal((await par(`/api/assignments/${b.data.assignment.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await stu(`/api/students/${student.id}/checklist`)).data.stats.total, 1);
});

test('blackbaud feed connects, syncs, and synced items are read-only', async () => {
  assert.equal((await stu(`/api/students/${student.id}/connections/blackbaud-ical`, { method: 'POST', body: { url: 'https://localhost/x' } })).status, 400);
  const r = await par(`/api/students/${student.id}/connections/blackbaud-ical`, { method: 'POST', body: { url: 'webcal://school.myschoolapp.example.com/feed.ics' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.found, 7);
  assert.equal(r.data.student.connections.blackbaudIcal.connected, true);
  const cl = await stu(`/api/students/${student.id}/checklist?range=all`);
  const synced = cl.data.groups.flatMap((g) => g.items).find((i) => i.sources.includes('blackbaud'));
  assert.ok(synced);
  assert.equal((await stu(`/api/assignments/${synced.id}`, { method: 'PATCH', body: { title: 'hack' } })).status, 403);
  assert.equal((await stu(`/api/assignments/${synced.id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await stu(`/api/assignments/${synced.id}`, { method: 'PATCH', body: { done: true } })).status, 200);
  // manual sync endpoint
  const s = await par(`/api/students/${student.id}/sync`, { method: 'POST' });
  assert.equal(s.status, 200);
  assert.equal(s.data.summary.created, 0);
});

test('google connect requires server config; oauth state is checked', async () => {
  const r = await stu('/auth/google/start');
  assert.equal(r.status, 302);
  assert.match(r.headers.get('location'), /connectError/);
  assert.equal((await par('/auth/google/start')).status, 403);
  assert.equal((await stu('/auth/google/callback?state=forged&code=x')).headers.get('location'), '/login');
});

test('PDF checklist downloads for student and parent', async () => {
  for (const c of [stu, par]) {
    const res = await c(`/api/students/${student.id}/checklist.pdf?range=week`, { raw: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
    fs.writeFileSync(path.join(process.env.CORLIA_DATA_DIR, `${c === stu ? 'student' : 'parent'}.pdf`), buf);
  }
  console.log('PDFS_AT', process.env.CORLIA_DATA_DIR);
});

test('unlinking removes parent access', async () => {
  const p = await stu('/api/me');
  await stu('/api/family/unlink', { method: 'POST', body: { parentId: p.data.students[0].parents[0].id } });
  assert.equal((await par(`/api/students/${student.id}/checklist`)).status, 404);
});
