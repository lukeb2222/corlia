import './src/env.js';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import QRCode from 'qrcode';
import * as db from './src/db.js';
import * as auth from './src/auth.js';
import * as google from './src/connectors/googleClassroom.js';
import * as blackbaud from './src/connectors/blackbaud.js';
import * as bbLogin from './src/connectors/blackbaudLogin.js';
import { encrypt } from './src/secrets.js';
import { syncStudent, startScheduler, studentTz, resetImport } from './src/agent.js';
import { buildChecklist, serialize } from './src/checklist.js';
import { splitCanonical, detachFeed } from './src/merge.js';
import { validTz } from './src/tz.js';
import { renderChecklistPdf } from './src/pdf.js';
import { aiEnabled } from './src/ai.js';
import { sendMail, mailConfigured } from './src/mail.js';

await db.init();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));

const PROD = process.env.NODE_ENV === 'production';
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (PROD) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

// Small per-key rate limiter: at most `max` hits per `windowMs`.
function limiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    const a = hits.get(key) || { n: 0, reset: now + windowMs };
    if (a.reset < now) { a.n = 0; a.reset = now + windowMs; }
    a.n++;
    hits.set(key, a);
    return a.n > max;
  };
}
const signupLimit = limiter(20, 60 * 60_000);
const forgotLimit = limiter(5, 60 * 60_000);
const forgotIpLimit = limiter(30, 60 * 60_000);
const passwordLimit = limiter(10, 15 * 60_000);

app.get('/api/version', (req, res) => res.json({ commit: (process.env.RENDER_GIT_COMMIT || 'dev').slice(0, 7) }));
app.get('/healthz', (req, res) => res.json({ ok: true }));

// ---------- static ----------
app.use('/fonts', express.static(path.resolve('node_modules/@fontsource'), { maxAge: '30d', fallthrough: false }));
app.use(express.static(path.resolve('public'), { index: false, extensions: ['html'] }));

const page = (file) => (req, res) => res.sendFile(path.resolve('public', file));
app.get('/', (req, res) => {
  const u = auth.currentUser(req);
  res.redirect(u ? `/${u.role}` : '/login');
});
app.get('/login', page('login.html'));
app.get('/reset', page('login.html'));
app.get('/privacy', page('privacy.html'));
app.get('/student', (req, res) => {
  const u = auth.currentUser(req);
  if (!u) return res.redirect('/login');
  if (u.role !== 'student') return res.redirect('/parent');
  res.sendFile(path.resolve('public/dashboard.html'));
});
app.get('/parent', (req, res) => {
  const u = auth.currentUser(req);
  if (!u) return res.redirect('/login');
  if (u.role !== 'parent') return res.redirect('/student');
  res.sendFile(path.resolve('public/dashboard.html'));
});

// ---------- helpers ----------
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

function studentParam(req, res) {
  const student = db.userById(req.params.studentId);
  if (!student || student.role !== 'student' || !auth.canViewStudent(req.user, student.id)) {
    bad(res, 'Student not found', 404);
    return null;
  }
  return student;
}

function connectionSummary(s) {
  const c = s.connections || {};
  return {
    google: { connected: Boolean(c.google?.refreshToken || c.google?.accessToken), connectedAt: c.google?.connectedAt || null },
    blackbaudIcal: { connected: Boolean(c.blackbaud?.icalUrl), host: c.blackbaud?.icalUrl ? new URL(c.blackbaud.icalUrl).hostname : null },
    blackbaudLogin: { connected: Boolean(c.blackbaud?.login), host: c.blackbaud?.login?.host || null, username: c.blackbaud?.login?.username || null },
    blackbaudSky: { connected: Boolean(c.blackbaud?.sky?.refreshToken), userId: c.blackbaud?.skyUserId || null },
  };
}

function studentCard(s, viewer, req) {
  return {
    ...auth.publicUser(s),
    lastSyncAt: s.lastSyncAt || null,
    lastSyncErrors: s.lastSyncErrors || [],
    lastSyncInfo: s.lastSyncInfo || [],
    connections: connectionSummary(s),
    familyCode: viewer.role === 'student' ? s.familyCode : undefined,
    inviteUrl: viewer.role === 'student' && req ? inviteUrl(req, s) : undefined,
    parents: viewer.role === 'student'
      ? db.users().filter((u) => u.role === 'parent' && (u.studentIds || []).includes(s.id)).map((p) => ({ id: p.id, name: p.name }))
      : undefined,
  };
}

// ---------- family invites ----------
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const studentByCode = (c) => {
  const code = normCode(c);
  return code.length === 8 ? db.users().find((u) => u.role === 'student' && u.familyCode?.replace('-', '') === code) || null : null;
};
/** Link a parent to the student whose family code this is. Returns the student, or null. */
function acceptInvite(user, code) {
  if (user.role !== 'parent' || !code) return null;
  const student = studentByCode(code);
  if (!student) return null;
  user.studentIds = [...new Set([...(user.studentIds || []), student.id])];
  return student;
}
const afterLogin = (user, linked) => (linked ? `/parent?linked=${encodeURIComponent(linked.name)}` : `/${user.role}`);
const origin = (req) => (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
const inviteUrl = (req, s) => `${origin(req)}/join/${s.familyCode.replace('-', '')}`;

// Light brake on guessing family codes.
const codeLookups = new Map();
function tooManyLookups(req) {
  const now = Date.now();
  const a = codeLookups.get(req.ip) || { n: 0, reset: now + 10 * 60_000 };
  if (a.reset < now) { a.n = 0; a.reset = now + 10 * 60_000; }
  a.n++;
  codeLookups.set(req.ip, a);
  return a.n > 40;
}

// Parent opens the invite link (usually on their phone).
app.get('/join/:code', (req, res) => {
  const code = normCode(req.params.code);
  const u = auth.currentUser(req);
  if (u?.role === 'student') return res.redirect('/student');
  if (u?.role === 'parent') {
    const linked = acceptInvite(u, code);
    if (linked) db.save();
    return res.redirect(linked ? afterLogin(u, linked) : '/parent?linkError=1#family');
  }
  res.redirect(`/login?mode=signup&role=parent&invite=${code}`);
});

app.get('/api/invite/:code', (req, res) => {
  if (tooManyLookups(req)) return bad(res, 'Too many tries. Wait a few minutes.', 429);
  const s = studentByCode(req.params.code);
  if (!s) return bad(res, 'That invite link has expired. Ask for a new one.', 404);
  res.json({ studentFirstName: s.name.trim().split(/\s+/)[0] });
});

app.get('/api/family/qr.svg', auth.requireUser, auth.requireRole('student'), wrap(async (req, res) => {
  const svg = await QRCode.toString(inviteUrl(req, req.user), { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#1B2233', light: '#0000' } });
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'no-store');
  res.send(svg);
}));

// ---------- auth ----------
app.post('/api/signup', wrap(async (req, res) => {
  if (signupLimit(req.ip)) return bad(res, 'Too many new accounts from here. Try again later.', 429);
  const role = req.body.role === 'parent' ? 'parent' : req.body.role === 'student' ? 'student' : null;
  const name = str(req.body.name, 80);
  const email = str(req.body.email, 120).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!role) return bad(res, 'Choose student or parent');
  if (!name) return bad(res, 'Please enter your name');
  if (!isEmail(email)) return bad(res, 'Please enter a valid email');
  if (password.length < 8) return bad(res, 'Password must be at least 8 characters');
  if (db.userByEmail(email)) return bad(res, 'An account with that email already exists', 409);

  const user = { id: db.id(role === 'student' ? 'stu' : 'par'), role, name, email, passHash: auth.hashPassword(password), createdAt: new Date().toISOString() };
  if (role === 'student') {
    user.grade = str(req.body.grade, 12);
    user.school = str(req.body.school, 120);
    user.familyCode = auth.newFamilyCode();
    user.connections = {};
  } else {
    user.studentIds = [];
  }
  db.users().push(user);
  const linked = acceptInvite(user, req.body.invite);
  db.save();
  auth.createSession(res, user.id);
  res.status(201).json({ user: auth.publicUser(user), redirect: afterLogin(user, linked) });
}));

const loginAttempts = new Map();
app.post('/api/login', wrap(async (req, res) => {
  const email = str(req.body.email, 120).toLowerCase();
  const key = `${req.ip}|${email}`;
  const a = loginAttempts.get(key) || { n: 0, until: 0 };
  if (a.until > Date.now()) return bad(res, 'Too many attempts. Try again in a few minutes.', 429);
  const user = db.userByEmail(email);
  if (user && !user.passHash) return bad(res, 'This account signs in with Google. Use “Continue with Google”.', 401);
  if (!user || !auth.verifyPassword(req.body.password || '', user.passHash)) {
    a.n++;
    if (a.n >= 8) { a.until = Date.now() + 5 * 60_000; a.n = 0; }
    loginAttempts.set(key, a);
    return bad(res, 'That email and password don’t match', 401);
  }
  loginAttempts.delete(key);
  const linked = acceptInvite(user, req.body.invite);
  if (linked) db.save();
  auth.createSession(res, user.id);
  res.json({ user: auth.publicUser(user), redirect: afterLogin(user, linked) });
}));

app.post('/api/logout', (req, res) => {
  auth.destroySession(req, res);
  res.json({ ok: true });
});

// ---------- password reset ----------
app.post('/api/password/forgot', wrap(async (req, res) => {
  const email = str(req.body.email, 120).toLowerCase();
  if (!isEmail(email)) return bad(res, 'Please enter a valid email');
  if (forgotIpLimit(req.ip) || forgotLimit(email)) return bad(res, 'Too many reset emails. Try again in an hour.', 429);
  const user = db.userByEmail(email);
  if (user) {
    const link = `${origin(req)}/reset?token=${auth.newResetToken(user)}`;
    await sendMail({
      to: user.email,
      subject: 'Reset your Corlia password',
      text: `Hi ${user.name.split(/\s+/)[0]},\n\nSomeone (hopefully you) asked to reset your Corlia password. Open this link within an hour to choose a new one:\n\n${link}\n\nIf you didn't ask for this, ignore this email; your password stays the same.\n\nCorlia`,
    });
  }
  // Same answer either way, so this can't be used to find out who has an account.
  res.json({ ok: true, emailEnabled: mailConfigured() });
}));

app.post('/api/password/reset', wrap(async (req, res) => {
  if (passwordLimit(req.ip)) return bad(res, 'Too many tries. Wait a few minutes.', 429);
  const user = auth.userByResetToken(req.body.token);
  if (!user) return bad(res, 'That reset link has expired or was already used. Ask for a new one.', 400);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (password.length < 8) return bad(res, 'Password must be at least 8 characters');
  user.passHash = auth.hashPassword(password);
  delete user.resetHash;
  delete user.resetExpires;
  auth.destroyUserSessions(user.id);
  db.save();
  auth.createSession(res, user.id);
  res.json({ user: auth.publicUser(user), redirect: `/${user.role}` });
}));

// ---------- account ----------
app.patch('/api/account', auth.requireUser, (req, res) => {
  const u = req.user;
  if ('name' in req.body) {
    const name = str(req.body.name, 80);
    if (!name) return bad(res, 'Please enter your name');
    u.name = name;
  }
  if (u.role === 'student') {
    if ('grade' in req.body) u.grade = str(req.body.grade, 12);
    if ('school' in req.body) u.school = str(req.body.school, 120);
  }
  db.save();
  res.json({ user: auth.publicUser(u) });
});

app.post('/api/account/password', auth.requireUser, (req, res) => {
  const u = req.user;
  if (passwordLimit(`${req.ip}|${u.id}`)) return bad(res, 'Too many tries. Wait a few minutes.', 429);
  const next = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
  if (u.passHash && !auth.verifyPassword(req.body.currentPassword || '', u.passHash)) return bad(res, 'Your current password isn’t right', 403);
  if (next.length < 8) return bad(res, 'New password must be at least 8 characters');
  u.passHash = auth.hashPassword(next);
  auth.destroyUserSessions(u.id);
  auth.createSession(res, u.id);
  res.json({ user: auth.publicUser(u) });
});

app.delete('/api/account', auth.requireUser, (req, res) => {
  const u = req.user;
  if (passwordLimit(`${req.ip}|${u.id}`)) return bad(res, 'Too many tries. Wait a few minutes.', 429);
  if (u.passHash ? !auth.verifyPassword(req.body.password || '', u.passHash) : req.body.confirm !== 'DELETE') {
    return bad(res, u.passHash ? 'Your password isn’t right' : 'Type DELETE to confirm', 403);
  }
  const data = db.load();
  const removeWhere = (list, test) => { for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) list.splice(i, 1); };
  if (u.role === 'student') {
    const login = u.connections?.blackbaud?.login;
    if (login) bbLogin.forgetSession(login.host, login.username);
    removeWhere(data.assignments, (a) => a.studentId === u.id);
    for (const p of data.users) if (p.role === 'parent') p.studentIds = (p.studentIds || []).filter((id) => id !== u.id);
  }
  removeWhere(data.users, (x) => x.id === u.id);
  auth.destroyUserSessions(u.id);
  db.save();
  res.clearCookie('corlia_sid', { path: '/' });
  res.json({ ok: true });
});

app.get('/api/config', (req, res) => {
  res.json({
    google: google.isConfigured(),
    blackbaudSky: blackbaud.skyConfigured(),
    ai: aiEnabled(),
    email: mailConfigured(),
  });
});

app.get('/api/me', auth.requireUser, (req, res) => {
  const u = req.user;
  const students = u.role === 'student' ? [u] : (u.studentIds || []).map(db.userById).filter(Boolean);
  res.json({ user: auth.publicUser(u), students: students.map((s) => studentCard(s, u, req)) });
});

// ---------- family linking ----------
app.post('/api/family/link', auth.requireUser, auth.requireRole('parent'), (req, res) => {
  if (tooManyLookups(req)) return bad(res, 'Too many tries. Wait a few minutes.', 429);
  const student = studentByCode(req.body.code);
  if (!student) return bad(res, 'No student has that family code. Check it on their Family page.', 404);
  req.user.studentIds = [...new Set([...(req.user.studentIds || []), student.id])];
  db.save();
  res.json({ student: studentCard(student, req.user, req) });
});

app.post('/api/family/unlink', auth.requireUser, (req, res) => {
  const u = req.user;
  if (u.role === 'parent') {
    u.studentIds = (u.studentIds || []).filter((id) => id !== req.body.studentId);
  } else {
    const parent = db.userById(req.body.parentId);
    if (parent?.role === 'parent') parent.studentIds = (parent.studentIds || []).filter((id) => id !== u.id);
  }
  db.save();
  res.json({ ok: true });
});

app.post('/api/family/code', auth.requireUser, auth.requireRole('student'), (req, res) => {
  req.user.familyCode = auth.newFamilyCode();
  db.save();
  res.json({ familyCode: req.user.familyCode });
});

// ---------- time zone ----------
// Each family's "today" is their own. The browser tells us its zone.
const viewerTz = (viewer, student) => (validTz(viewer?.tz) ? viewer.tz : studentTz(student));
app.post('/api/me/timezone', auth.requireUser, (req, res) => {
  const tz = str(req.body.tz, 64);
  if (!validTz(tz)) return bad(res, 'Unknown time zone');
  const changed = req.user.tz !== tz;
  req.user.tz = tz;
  if (changed) {
    db.save();
    if (req.user.role === 'student' && Object.keys(req.user.connections || {}).length) syncOnce(req.user).catch(() => {});
  }
  res.json({ tz, changed });
});

// ---------- checklist ----------
app.get('/api/students/:studentId/checklist', auth.requireUser, (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const range = ['today', 'week', 'all'].includes(req.query.range) ? req.query.range : 'week';
  res.json(buildChecklist(db.assignmentsFor(s.id), { range, tz: viewerTz(req.user, s) }));
});

app.get('/api/students/:studentId/checklist.pdf', auth.requireUser, (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const range = ['today', 'week', 'all'].includes(req.query.range) ? req.query.range : 'week';
  const checklist = buildChecklist(db.assignmentsFor(s.id), { range, tz: viewerTz(req.user, s) });
  const safeName = s.name.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'student';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="Corlia-${safeName}-${new Date().toISOString().slice(0, 10)}.pdf"`);
  renderChecklistPdf({ student: s, checklist, audience: req.user.role }).pipe(res);
});

function editableAssignment(req, res) {
  const a = db.assignmentById(req.params.id);
  if (!a || !auth.canViewStudent(req.user, a.studentId)) {
    bad(res, 'Assignment not found', 404);
    return null;
  }
  return a;
}

app.patch('/api/assignments/:id', auth.requireUser, (req, res) => {
  const a = editableAssignment(req, res);
  if (!a) return;
  if (typeof req.body.done === 'boolean') {
    a.done = req.body.done;
    a.doneBy = req.body.done ? req.user.role : null;
    a.doneUpdatedAt = new Date().toISOString();
  }
  if (typeof req.body.parentReviewed === 'boolean') {
    if (req.user.role !== 'parent') return bad(res, 'Only parents can mark work as reviewed', 403);
    a.parentReviewed = req.body.parentReviewed;
  }
  // Only typed-in entries can have their details edited; synced ones mirror the school's systems.
  if (['title', 'course', 'dueAt', 'description'].some((k) => k in req.body)) {
    if (!a.manual) return bad(res, 'This assignment comes from your school’s system, so its details can’t be edited here', 403);
    const err = applyManualFields(a, req.body, false);
    if (err) return bad(res, err);
  }
  a.updatedAt = new Date().toISOString();
  db.save();
  res.json({ assignment: serialize(a) });
});

function applyManualFields(a, body, requireTitle) {
  if ('title' in body || requireTitle) {
    const title = str(body.title, 200);
    if (!title) return 'Give the assignment a title';
    a.title = title;
  }
  if ('course' in body) a.course = str(body.course, 120) || 'Personal';
  if ('description' in body) a.description = str(body.description, 2000);
  if ('dueAt' in body) {
    if (body.dueAt === null || body.dueAt === '') a.dueAt = null;
    else {
      const d = new Date(body.dueAt);
      if (Number.isNaN(d.getTime())) return 'That due date isn’t valid';
      a.dueAt = d.toISOString();
    }
  }
  return null;
}

app.post('/api/students/:studentId/assignments', auth.requireUser, (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const now = new Date().toISOString();
  const a = {
    id: db.id('hw'),
    studentId: s.id,
    title: '',
    course: 'Personal',
    description: '',
    dueAt: null,
    url: null,
    sources: [],
    done: false,
    doneBy: null,
    doneUpdatedAt: null,
    parentReviewed: false,
    manual: true,
    addedBy: req.user.name,
    addedByRole: req.user.role,
    archived: false,
    mergeNotes: [],
    createdAt: now,
    updatedAt: now,
  };
  const err = applyManualFields(a, { course: '', ...req.body }, true);
  if (err) return bad(res, err);
  db.load().assignments.push(a);
  db.save();
  res.status(201).json({ assignment: serialize(a) });
});

app.delete('/api/assignments/:id', auth.requireUser, (req, res) => {
  const a = editableAssignment(req, res);
  if (!a) return;
  if (!a.manual) return bad(res, 'Only typed-in assignments can be deleted. Synced ones disappear when the teacher removes them.', 403);
  const list = db.load().assignments;
  list.splice(list.indexOf(a), 1);
  db.save();
  res.json({ ok: true });
});

// "Not the same": separate an item Corlia merged by mistake. It stays separate.
app.post('/api/assignments/:id/split', auth.requireUser, (req, res) => {
  const a = db.assignmentById(req.params.id);
  if (!a || !auth.canViewStudent(req.user, a.studentId)) return bad(res, 'Assignment not found', 404);
  const made = splitCanonical(db.load().assignments, a, { newId: () => db.id('hw') });
  if (!made.length) return bad(res, 'This item isn’t merged from more than one place');
  db.save();
  res.json({ items: [serialize(a), ...made.map(serialize)] });
});

// ---------- sync ----------
const syncing = new Map();
/** One sync per student at a time; callers that overlap share the same run. */
function syncOnce(s) {
  if (!syncing.has(s.id)) syncing.set(s.id, syncStudent(s).finally(() => syncing.delete(s.id)));
  return syncing.get(s.id);
}
app.post('/api/students/:studentId/sync', auth.requireUser, wrap(async (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const summary = await syncOnce(s);
  res.json({ summary, student: studentCard(s, req.user, req) });
}));

// ---------- connections ----------
const oauthStates = new Map(); // state -> { userId, studentId, provider, exp }
function newState(user, studentId, provider, extra = {}) {
  const state = crypto.randomBytes(24).toString('hex');
  for (const [k, v] of oauthStates) if (v.exp < Date.now()) oauthStates.delete(k);
  oauthStates.set(state, { userId: user?.id || null, studentId, provider, exp: Date.now() + 10 * 60_000, ...extra });
  return state;
}
function takeState(req, provider) {
  const st = oauthStates.get(String(req.query.state || ''));
  oauthStates.delete(String(req.query.state || ''));
  if (!st || st.provider !== provider || st.exp < Date.now()) return null;
  if (st.login) return st; // "Continue with Google": nobody is signed in yet
  const user = auth.currentUser(req);
  if (!user || user.id !== st.userId) return null;
  return st;
}
const loginBack = (res, msg, mode = 'signin') => res.redirect(`/login?mode=${mode}&error=${encodeURIComponent(msg)}`);
const googleTokens = (t, prev = {}) => ({
  accessToken: t.accessToken,
  refreshToken: t.refreshToken || prev.refreshToken,
  expiresAt: t.expiresAt,
  connectedAt: new Date().toISOString(),
});
const back = (res, role, msg, ok = true) => res.redirect(`/${role}?${ok ? 'connected' : 'connectError'}=${encodeURIComponent(msg)}#connections`);

// Google Classroom: always the student's own Google account.
app.get('/auth/google/start', auth.requireUser, auth.requireRole('student'), (req, res) => {
  if (!google.isConfigured()) return back(res, 'student', 'Google Classroom isn’t set up on this Corlia server yet', false);
  res.redirect(google.authUrl(newState(req.user, req.user.id, 'google')));
});

// "Continue with Google": signs in or creates the account. For students the
// same consent screen also grants read-only Classroom access, so there is no
// separate connect step.
app.get('/auth/google/login', (req, res) => {
  const role = ['student', 'parent'].includes(req.query.role) ? req.query.role : null;
  const invite = normCode(req.query.invite);
  if (!google.isConfigured()) return loginBack(res, 'Google sign-in isn’t available yet. Use email instead.');
  const scopes = role === 'parent' ? google.LOGIN_SCOPES : [...google.LOGIN_SCOPES, ...googleScopes()];
  const state = newState(null, null, 'google', { login: true, role, invite });
  res.redirect(google.authUrl(state, { scopes, prompt: role === 'parent' ? 'select_account' : 'consent' }));
});
const googleScopes = () => google.CLASSROOM_SCOPES;

async function finishGoogleLogin(req, res, st) {
  if (req.query.error || !req.query.code) return loginBack(res, 'Google sign-in was cancelled.', st.role ? 'signup' : 'signin');
  let t;
  try { t = await google.exchangeCode(String(req.query.code)); } catch (err) { return loginBack(res, err.message); }
  const c = t.claims;
  if (!c || !c.email || !c.emailVerified) return loginBack(res, 'Google didn’t share a verified email address.');

  let user = db.users().find((u) => u.googleSub === c.sub) || db.userByEmail(c.email);
  let created = false;
  if (!user) {
    if (!st.role) return loginBack(res, 'No Corlia account uses that Google address yet. Pick Student or Parent to make one.', 'signup');
    user = { id: db.id(st.role === 'student' ? 'stu' : 'par'), role: st.role, name: c.name || c.email.split('@')[0], email: c.email, passHash: null, createdAt: new Date().toISOString() };
    if (st.role === 'student') Object.assign(user, { grade: '', school: '', familyCode: auth.newFamilyCode(), connections: {} });
    else user.studentIds = [];
    db.users().push(user);
    created = true;
  }
  user.googleSub ||= c.sub;
  let classroom = false;
  if (user.role === 'student' && google.hasClassroomScopes(t.scope)) {
    user.connections ||= {};
    if (!user.connections.google) resetImport(user, 'google');
    user.connections.google = googleTokens(t, user.connections.google);
    classroom = true;
  }
  const linked = acceptInvite(user, st.invite);
  db.save();
  auth.createSession(res, user.id);
  if (classroom) syncOnce(user).catch(() => {});
  if (linked) return res.redirect(afterLogin(user, linked));
  if (user.role === 'student' && classroom) return res.redirect(`/student?connected=${encodeURIComponent('Google Classroom')}${created ? '&welcome=1' : ''}`);
  if (user.role === 'student' && !user.connections?.google) return res.redirect('/student?connectError=' + encodeURIComponent('Signed in. Classroom access wasn’t granted. Tick the Classroom boxes to bring in assignments.') + '#connections');
  res.redirect(`/${user.role}${created ? '?welcome=1' : ''}`);
}

app.get('/auth/google/callback', wrap(async (req, res) => {
  const st = takeState(req, 'google');
  if (!st) return res.redirect('/login');
  if (st.login) return finishGoogleLogin(req, res, st);
  if (req.query.error || !req.query.code) return back(res, 'student', 'Google sign-in was cancelled', false);
  try {
    const tokens = await google.exchangeCode(String(req.query.code));
    if (!google.hasClassroomScopes(tokens.scope)) return back(res, 'student', 'Classroom access wasn’t granted. Tick the Classroom boxes on Google’s screen.', false);
    const s = db.userById(st.studentId);
    if (!s.connections.google) resetImport(s, 'google');
    s.connections.google = googleTokens(tokens, s.connections.google);
    db.save();
    syncOnce(s).catch(() => {});
    back(res, 'student', 'Google Classroom');
  } catch (err) {
    back(res, 'student', err.message, false);
  }
}));

// Blackbaud SKY API — student or parent signs in with their Blackbaud account.
app.get('/auth/blackbaud/start', auth.requireUser, (req, res) => {
  const studentId = req.user.role === 'student' ? req.user.id : String(req.query.studentId || '');
  if (!auth.canViewStudent(req.user, studentId)) return res.redirect(`/${req.user.role}`);
  if (!blackbaud.skyConfigured()) return back(res, req.user.role, 'Blackbaud SKY API isn’t set up on this Corlia server yet', false);
  res.redirect(blackbaud.skyAuthUrl(newState(req.user, studentId, 'blackbaud')));
});

app.get('/auth/blackbaud/callback', wrap(async (req, res) => {
  const st = takeState(req, 'blackbaud');
  if (!st) return res.redirect('/login');
  const role = db.userById(st.userId)?.role || 'student';
  if (req.query.error || !req.query.code) return back(res, role, 'Blackbaud sign-in was cancelled', false);
  try {
    const tokens = await blackbaud.skyExchangeCode(String(req.query.code));
    const s = db.userById(st.studentId);
    s.connections.blackbaud = { ...(s.connections.blackbaud || {}), sky: { ...tokens, connectedAt: new Date().toISOString() } };
    db.save();
    back(res, role, 'Blackbaud');
  } catch (err) {
    back(res, role, err.message, false);
  }
}));

app.post('/api/students/:studentId/connections/blackbaud-sky-user', auth.requireUser, (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const userId = str(req.body.userId, 20);
  if (!/^\d+$/.test(userId)) return bad(res, 'The Blackbaud user ID is a number (you can find it in your profile link)');
  s.connections.blackbaud = { ...(s.connections.blackbaud || {}), skyUserId: userId };
  db.save();
  res.json({ student: studentCard(s, req.user, req) });
});

// Blackbaud username + password. We sign in once to check, then save the
// password encrypted so the agent can sign in on its own at every sync.
const bbLoginTries = new Map();
app.post('/api/students/:studentId/connections/blackbaud-login', auth.requireUser, wrap(async (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const t = bbLoginTries.get(s.id) || { n: 0, reset: Date.now() + 15 * 60_000 };
  if (t.reset < Date.now()) Object.assign(t, { n: 0, reset: Date.now() + 15 * 60_000 });
  if (++t.n > 6) return bad(res, 'Too many tries. Wait 15 minutes so Blackbaud doesn’t lock the account.', 429);
  bbLoginTries.set(s.id, t);
  const username = str(req.body.username, 120);
  const password = typeof req.body.password === 'string' ? req.body.password.slice(0, 200) : '';
  try {
    const host = bbLogin.schoolHost(req.body.school);
    bbLogin.forgetSession(host, username);
    const items = await bbLogin.fetchWithLogin({ host, username, password });
    s.connections.blackbaud = { ...(s.connections.blackbaud || {}), login: { host, username, password: encrypt(password), connectedAt: new Date().toISOString() } };
    delete s.connections.blackbaud.icalUrl; // one Blackbaud source at a time, so nothing is listed twice
    resetImport(s, 'blackbaud-login');
    db.save();
    bbLoginTries.delete(s.id);
    const summary = await syncOnce(s);
    res.json({ found: items.length, note: items.diagnostic || null, summary, student: studentCard(s, req.user, req) });
  } catch (err) {
    bad(res, err.message);
  }
}));

// Blackbaud Assignment Center calendar feed. We fetch it once to make sure it works before saving.
app.post('/api/students/:studentId/connections/blackbaud-ical', auth.requireUser, wrap(async (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  let url;
  try {
    url = blackbaud.validateFeedUrl(req.body.url);
    const items = await blackbaud.fetchIcalItems(url);
    s.connections.blackbaud = { ...(s.connections.blackbaud || {}), icalUrl: url };
    delete s.connections.blackbaud.login;
    resetImport(s, 'blackbaud-ical');
    db.save();
    const summary = await syncOnce(s);
    res.json({ found: items.length, note: items.diagnostic || null, summary, student: studentCard(s, req.user, req) });
  } catch (err) {
    bad(res, err.message.startsWith('Blackbaud') || err.message.startsWith('Feed') || err.message.startsWith('That') ? err.message : `Couldn’t read that feed: ${err.message}`);
  }
}));

app.delete('/api/students/:studentId/connections/:kind', auth.requireUser, (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const c = s.connections;
  const kind = req.params.kind;
  if (kind === 'google') {
    if (req.user.role !== 'student') return bad(res, 'Only the student can disconnect their Google account', 403);
    delete c.google;
  } else if (kind === 'blackbaud-ical') { if (c.blackbaud) delete c.blackbaud.icalUrl; }
  else if (kind === 'blackbaud-login') {
    if (c.blackbaud?.login) bbLogin.forgetSession(c.blackbaud.login.host, c.blackbaud.login.username);
    if (c.blackbaud) delete c.blackbaud.login;
  }
  else if (kind === 'blackbaud-sky') { if (c.blackbaud) { delete c.blackbaud.sky; delete c.blackbaud.skyUserId; } }
  if (['google', 'blackbaud-ical', 'blackbaud-login', 'blackbaud-sky'].includes(kind)) {
    resetImport(s, kind);
    detachFeed(db.load().assignments, s.id, kind);
  } else return bad(res, 'Unknown connection', 404);
  db.save();
  if (c.google || c.blackbaud?.icalUrl || c.blackbaud?.login || c.blackbaud?.sky) syncOnce(s).catch(() => {});
  res.json({ student: studentCard(s, req.user, req) });
});

// ---------- errors ----------
app.use('/api', (req, res) => bad(res, 'Not found', 404));
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
});

// ---------- boot ----------
const PORT = Number(process.env.PORT || 3000);
if (process.env.CORLIA_NO_LISTEN !== '1') {
  app.listen(PORT, () => {
    console.log(`Corlia running at ${process.env.BASE_URL || `http://localhost:${PORT}`}`);
    console.log(`  Storage: ${db.usingPostgres() ? 'Postgres' : 'JSON file'}${!process.env.CORLIA_SECRET && db.usingPostgres() ? ' · WARNING: set CORLIA_SECRET so saved Blackbaud passwords survive restarts' : ''}`);
    console.log(`  Google Classroom: ${google.isConfigured() ? 'ready' : 'not configured'} · Blackbaud SKY: ${blackbaud.skyConfigured() ? 'ready' : 'not configured'} · AI matching: ${aiEnabled() ? 'on' : 'off (rules only)'}`);
    startScheduler();
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    db.close().catch((err) => console.error('[corlia-db]', err.message)).finally(() => process.exit(0));
  });
}

export default app;
