// Corlia's datastore. The working set lives in memory; every change is written
// through to Postgres when DATABASE_URL is set (production), or to a JSON file
// otherwise (local use and tests). Call `await init()` once before serving.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.CORLIA_DATA_DIR || path.resolve('data');
const DB_FILE = path.join(DATA_DIR, 'corlia.json');

const empty = () => ({ users: [], assignments: [], syncLog: [], sessions: {} });

let state = null;
let pool = null; // pg.Pool when DATABASE_URL is set

export const usingPostgres = () => Boolean(pool);

export async function init() {
  if (state) return state;
  if (process.env.DATABASE_URL) {
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
    await pool.query(`CREATE TABLE IF NOT EXISTS corlia_state (
      id integer PRIMARY KEY,
      data jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await pool.query('SELECT data FROM corlia_state WHERE id = 1');
    state = { ...empty(), ...(rows[0]?.data || {}) };
    if (!rows.length) await writePg();
    return state;
  }
  return load();
}

export function load() {
  if (state) return state;
  if (process.env.DATABASE_URL) throw new Error('db.init() must finish before the database is used');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  state = fs.existsSync(DB_FILE) ? { ...empty(), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) } : empty();
  return state;
}

// Writes are coalesced: many changes in a burst become one write.
let saveTimer = null;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { flush().catch((err) => console.error('[corlia-db] save failed:', err.message)); }, 50);
}

let writing = Promise.resolve();
function writePg() {
  const snapshot = JSON.stringify(state);
  writing = writing.catch(() => {}).then(() => pool.query(
    `INSERT INTO corlia_state (id, data, updated_at) VALUES (1, $1::jsonb, now())
     ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [snapshot],
  ));
  return writing;
}

/** Write everything now. Resolves once it is safely stored. */
export async function flush() {
  if (!state) return;
  clearTimeout(saveTimer);
  if (pool) {
    await writePg();
    return;
  }
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

export async function close() {
  await flush();
  if (pool) await pool.end();
}

export const id = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;

// ---- users ----
export const users = () => load().users;
export const userById = (uid) => users().find((u) => u.id === uid);
export const userByEmail = (email) => users().find((u) => u.email === String(email).trim().toLowerCase());

// ---- assignments ----
export const assignmentsFor = (studentId) => load().assignments.filter((a) => a.studentId === studentId);
export const assignmentById = (aid) => load().assignments.find((a) => a.id === aid);

export function addSyncLog(entry) {
  const log = load().syncLog;
  log.unshift({ at: new Date().toISOString(), ...entry });
  log.length = Math.min(log.length, 200);
  save();
}
