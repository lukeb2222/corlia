import './src/env.js';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import * as db from './src/db.js';
import * as auth from './src/auth.js';
import * as google from './src/connectors/googleClassroom.js';
import * as blackbaud from './src/connectors/blackbaud.js';
import { syncStudent, startScheduler } from './src/agent.js';
import { buildChecklist, serialize } from './src/checklist.js';
import { renderChecklistPdf } from './src/pdf.js';
import { aiEnabled } from './src/ai.js';

db.load();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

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
    blackbaudSky: { connected: Boolean(c.blackbaud?.sky?.refreshToken), userId: c.blackbaud?.skyUserId || null },
  };
}

function studentCard(s, viewer) {
  return {
    ...auth.publicUser(s),
    lastSyncAt: s.lastSyncAt || null,
    lastSyncErrors: s.lastSyncErrors || [],
    connections: connectionSummary(s),
    familyCode: viewer.role === 'student' ? s.familyCode : undefined,
    parents: viewer.role === 'student'
      ? db.users().filter((u) => u.role === 'parent' && (u.studentIds || []).includes(s.id)).map((p) => ({ id: p.id, name: p.name }))
      : undefined,
  };
}

// ---------- auth ----------
app.post('/api/signup', wrap(async (req, res) => {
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
  db.save();
  auth.createSession(res, user.id);
  res.status(201).json({ user: auth.publicUser(user), redirect: `/${role}` });
}));

const loginAttempts = new Map();
app.post('/api/login', wrap(async (req, res) => {
  const email = str(req.body.email, 120).toLowerCase();
  const key = `${req.ip}|${email}`;
  const a = loginAttempts.get(key) || { n: 0, until: 0 };
  if (a.until > Date.now()) return bad(res, 'Too many attempts. Try again in a few minutes.', 429);
  const user = db.userByEmail(email);
  if (!user || !auth.verifyPassword(req.body.password || '', user.passHash)) {
    a.n++;
    if (a.n >= 8) { a.until = Date.now() + 5 * 60_000; a.n = 0; }
    loginAttempts.set(key, a);
    return bad(res, 'That email and password don’t match', 401);
  }
  loginAttempts.delete(key);
  auth.createSession(res, user.id);
  res.json({ user: auth.publicUser(user), redirect: `/${user.role}` });
}));

app.post('/api/logout', (req, res) => {
  auth.destroySession(req, res);
  res.json({ ok: true });
});

app.get('/api/config', (req, res) => {
  res.json({
    google: google.isConfigured(),
    blackbaudSky: blackbaud.skyConfigured(),
    ai: aiEnabled(),
  });
});

app.get('/api/me', auth.requireUser, (req, res) => {
  const u = req.user;
  const students = u.role === 'student' ? [u] : (u.studentIds || []).map(db.userById).filter(Boolean);
  res.json({ user: auth.publicUser(u), students: students.map((s) => studentCard(s, u)) });
});

// ---------- family linking ----------
app.post('/api/family/link', auth.requireUser, auth.requireRole('parent'), (req, res) => {
  const code = str(req.body.code, 20).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const student = db.users().find((u) => u.role === 'student' && u.familyCode?.replace('-', '') === code);
  if (!student) return bad(res, 'No student has that family code. Check it on their Settings page.', 404);
  req.user.studentIds = [...new Set([...(req.user.studentIds || []), student.id])];
  db.save();
  res.json({ student: studentCard(student, req.user) });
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

// ---------- checklist ----------
app.get('/api/students/:studentId/checklist', auth.requireUser, (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const range = ['today', 'week', 'all'].includes(req.query.range) ? req.query.range : 'week';
  res.json(buildChecklist(db.assignmentsFor(s.id), { range }));
});

app.get('/api/students/:studentId/checklist.pdf', auth.requireUser, (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  const range = ['today', 'week', 'all'].includes(req.query.range) ? req.query.range : 'week';
  const checklist = buildChecklist(db.assignmentsFor(s.id), { range });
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

// ---------- sync ----------
const syncing = new Map();
app.post('/api/students/:studentId/sync', auth.requireUser, wrap(async (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  if (!syncing.has(s.id)) syncing.set(s.id, syncStudent(s).finally(() => syncing.delete(s.id)));
  const summary = await syncing.get(s.id);
  res.json({ summary, student: studentCard(s, req.user) });
}));

// ---------- connections ----------
const oauthStates = new Map(); // state -> { userId, studentId, provider, exp }
function newState(user, studentId, provider) {
  const state = crypto.randomBytes(24).toString('hex');
  oauthStates.set(state, { userId: user.id, studentId, provider, exp: Date.now() + 10 * 60_000 });
  return state;
}
function takeState(req, provider) {
  const st = oauthStates.get(String(req.query.state || ''));
  oauthStates.delete(String(req.query.state || ''));
  const user = auth.currentUser(req);
  if (!st || st.provider !== provider || st.exp < Date.now() || !user || user.id !== st.userId) return null;
  return st;
}
const back = (res, role, msg, ok = true) => res.redirect(`/${role}?${ok ? 'connected' : 'connectError'}=${encodeURIComponent(msg)}#connections`);

// Google Classroom: always the student's own Google account.
app.get('/auth/google/start', auth.requireUser, auth.requireRole('student'), (req, res) => {
  if (!google.isConfigured()) return back(res, 'student', 'Google Classroom isn’t set up on this Corlia server yet', false);
  res.redirect(google.authUrl(newState(req.user, req.user.id, 'google')));
});

app.get('/auth/google/callback', wrap(async (req, res) => {
  const st = takeState(req, 'google');
  if (!st) return res.redirect('/login');
  if (req.query.error || !req.query.code) return back(res, 'student', 'Google sign-in was cancelled', false);
  try {
    const tokens = await google.exchangeCode(String(req.query.code));
    const s = db.userById(st.studentId);
    const prev = s.connections.google || {};
    s.connections.google = { ...tokens, refreshToken: tokens.refreshToken || prev.refreshToken, connectedAt: new Date().toISOString() };
    db.save();
    syncStudent(s).catch(() => {});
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
  res.json({ student: studentCard(s, req.user) });
});

// Blackbaud Assignment Center calendar feed. We fetch it once to make sure it works before saving.
app.post('/api/students/:studentId/connections/blackbaud-ical', auth.requireUser, wrap(async (req, res) => {
  const s = studentParam(req, res);
  if (!s) return;
  let url;
  try {
    url = blackbaud.validateFeedUrl(req.body.url);
    const items = await blackbaud.fetchIcalItems(url);
    s.connections.blackbaud = { ...(s.connections.blackbaud || {}), icalUrl: url };
    db.save();
    const summary = await syncStudent(s);
    res.json({ found: items.length, summary, student: studentCard(s, req.user) });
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
  else if (kind === 'blackbaud-sky') { if (c.blackbaud) { delete c.blackbaud.sky; delete c.blackbaud.skyUserId; } }
  else return bad(res, 'Unknown connection', 404);
  db.save();
  res.json({ student: studentCard(s, req.user) });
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
    console.log(`  Google Classroom: ${google.isConfigured() ? 'ready' : 'not configured'} · Blackbaud SKY: ${blackbaud.skyConfigured() ? 'ready' : 'not configured'} · AI matching: ${aiEnabled() ? 'on' : 'off (rules only)'}`);
    startScheduler();
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { db.flush(); process.exit(0); });

export default app;
