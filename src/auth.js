import crypto from 'node:crypto';
import * as db from './db.js';

// ---- passwords ----
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(String(pw), salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}

// ---- sessions (persisted; only a hash of each token is stored) ----
const SESSION_MS = 1000 * 60 * 60 * 24 * 14;
const sessions = () => db.load().sessions;
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');

export function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const all = sessions();
  for (const [k, v] of Object.entries(all)) if (v.expires < Date.now()) delete all[k];
  all[tokenHash(token)] = { userId, expires: Date.now() + SESSION_MS };
  db.save();
  res.cookie('corlia_sid', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_MS,
    path: '/',
  });
}

export function destroySession(req, res) {
  const token = parseCookies(req).corlia_sid;
  if (token) { delete sessions()[tokenHash(token)]; db.save(); }
  res.clearCookie('corlia_sid', { path: '/' });
}

/** Signs a user out everywhere (after a password change, reset or account deletion). */
export function destroyUserSessions(userId) {
  const all = sessions();
  for (const [k, v] of Object.entries(all)) if (v.userId === userId) delete all[k];
  db.save();
}

// ---- password reset tokens (only a hash is stored, valid for one hour) ----
const RESET_MS = 60 * 60_000;
export function newResetToken(user) {
  const token = crypto.randomBytes(32).toString('hex');
  user.resetHash = tokenHash(token);
  user.resetExpires = Date.now() + RESET_MS;
  db.save();
  return token;
}
export function userByResetToken(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  const hash = tokenHash(token);
  const u = db.users().find((x) => x.resetHash === hash);
  return u && u.resetExpires > Date.now() ? u : null;
}

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function currentUser(req) {
  const token = parseCookies(req).corlia_sid;
  const s = token && sessions()[tokenHash(token)];
  if (!s || s.expires < Date.now()) return null;
  return db.userById(s.userId) || null;
}

export function requireUser(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Not signed in' });
  req.user = user;
  next();
}

export const requireRole = (role) => (req, res, next) =>
  req.user?.role === role ? next() : res.status(403).json({ error: `Only ${role}s can do that` });

/** Can `user` see this student's homework? Students see themselves; parents see linked children. */
export function canViewStudent(user, studentId) {
  if (!user) return false;
  if (user.role === 'student') return user.id === studentId;
  if (user.role === 'parent') return (user.studentIds || []).includes(studentId);
  return false;
}

export const publicUser = (u) => ({
  id: u.id,
  role: u.role,
  name: u.name,
  email: u.email,
  grade: u.grade,
  school: u.school,
  hasPassword: Boolean(u.passHash),
  tz: u.tz || null,
});

// Short, human-typeable code a student shares with a parent to link accounts.
export function newFamilyCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += alphabet[crypto.randomInt(alphabet.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
