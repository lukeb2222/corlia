// Runs only when TEST_DATABASE_URL points at a disposable Postgres database.
// Boots the real server twice to prove accounts and homework survive a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const url = process.env.TEST_DATABASE_URL;

async function boot(port) {
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, DATABASE_URL: url, PORT: String(port), CORLIA_SECRET: 'test-secret', SYNC_INTERVAL_MINUTES: '0', CORLIA_NO_LISTEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  for (let i = 0; i < 100 && !out.includes('running at'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(out, /Storage: Postgres/);
  return child;
}

async function stop(child) {
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
}

test('accounts and homework survive a restart on Postgres', { skip: !url && 'set TEST_DATABASE_URL to run' }, async () => {
  const { default: pg } = await import('pg');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query('DROP TABLE IF EXISTS corlia_state');

  const port = 40000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  const call = async (p, body) => {
    const res = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json() };
  };

  let srv = await boot(port);
  const su = await call('/api/signup', { role: 'student', name: 'Maya Chen', email: 'maya@pg.test', password: 'longenough' });
  assert.equal(su.status, 201);
  const sid = su.data.user.id;
  assert.equal((await call(`/api/students/${sid}/assignments`, { title: 'Read chapter 4', course: 'History' })).status, 201);
  await stop(srv);

  const { rows } = await admin.query('SELECT data FROM corlia_state WHERE id = 1');
  assert.equal(rows[0].data.users[0].email, 'maya@pg.test');

  srv = await boot(port);
  try {
    // same session cookie still works, and so does a fresh password sign-in
    assert.equal((await call('/api/me')).data.user.id, sid);
    cookie = '';
    assert.equal((await call('/api/login', { email: 'maya@pg.test', password: 'longenough' })).status, 200);
    const cl = await call(`/api/students/${sid}/checklist?range=all`);
    assert.deepEqual(cl.data.groups.flatMap((g) => g.items).map((i) => i.title), ['Read chapter 4']);
  } finally {
    await stop(srv);
    await admin.query('DROP TABLE IF EXISTS corlia_state');
    await admin.end();
  }
});
