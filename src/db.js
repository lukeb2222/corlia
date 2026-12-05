// Tiny JSON-file datastore. Good enough for a single school / family deployment;
// swap for Postgres by re-implementing this module's exports.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.CORLIA_DATA_DIR || path.resolve('data');
const DB_FILE = path.join(DATA_DIR, 'corlia.json');

const empty = () => ({ users: [], assignments: [], syncLog: [], sessions: {} });

let state = null;

export function load() {
  if (state) return state;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  state = fs.existsSync(DB_FILE) ? { ...empty(), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) } : empty();
  return state;
}

let saveTimer = null;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 50);
}

export function flush() {
  if (!state) return;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, DB_FILE);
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
