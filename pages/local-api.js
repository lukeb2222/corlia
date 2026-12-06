// Corlia static edition (GitHub Pages): everything the server does, done in the
// browser. Data lives in this browser's localStorage. The dashboard UI is the
// same code as the server edition; its API calls are answered here.
import Anthropic from '@anthropic-ai/sdk';
import { h, icons, toast } from '../public/ui.js';
import { buildChecklist, serialize } from '../src/checklist.js';
import { mergeItems, splitCanonical } from '../src/merge.js';
import { fetchClassroomItems, SCOPES } from '../src/connectors/classroomApi.js';
import { validateFeedUrl, icalToItems } from '../src/connectors/blackbaudFeed.js';
import { judgeWith, DEFAULT_MODEL } from '../src/aiCore.js';
import { drawChecklistPdf, FONT_FILES } from '../src/pdfCore.js';

const KEY = 'corlia.static.v1';
const STUDENT_ID = 'stu_local';
const PARENT_ID = 'par_local';

// ───────────────────────── storage ─────────────────────────
export function loadStore() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && s.student) return s;
  } catch { /* corrupted: start fresh */ }
  return null;
}
export function saveStore(s) { localStorage.setItem(KEY, JSON.stringify(s)); }
export function clearStore() { localStorage.removeItem(KEY); }

export function createStore({ studentName, grade, school, parentName }) {
  const s = {
    version: 1,
    view: 'student',
    student: { id: STUDENT_ID, name: studentName, grade: grade || '', school: school || '', lastSyncAt: null, lastSyncErrors: [] },
    parent: parentName ? { id: PARENT_ID, name: parentName } : null,
    connections: { google: null, googleClientId: '', ical: null },
    settings: { anthropicKey: '' },
    assignments: [],
  };
  saveStore(s);
  return s;
}

let store = loadStore();
const persist = () => saveStore(store);

const newId = () => `hw_${crypto.getRandomValues(new Uint32Array(2)).join('').slice(0, 14)}`;
const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

class ApiError extends Error {}
const fail = (msg) => { throw new ApiError(msg); };

// ───────────────────────── view helpers ─────────────────────────
function connectionSummary() {
  const c = store.connections;
  return {
    google: { connected: Boolean(c.google), connectedAt: c.google?.connectedAt || null },
    blackbaudIcal: { connected: Boolean(c.ical), host: c.ical?.host || null },
    blackbaudSky: { connected: false, userId: null },
  };
}

function studentCard() {
  const s = store.student;
  return {
    id: s.id, role: 'student', name: s.name, grade: s.grade, school: s.school,
    lastSyncAt: s.lastSyncAt, lastSyncErrors: s.lastSyncErrors || [],
    connections: connectionSummary(),
    parents: store.parent ? [{ id: store.parent.id, name: store.parent.name }] : [],
  };
}

function currentUser() {
  if (store.view === 'parent' && store.parent) return { id: PARENT_ID, role: 'parent', name: store.parent.name };
  const s = store.student;
  return { id: s.id, role: 'student', name: s.name, grade: s.grade, school: s.school };
}

// ───────────────────────── Google (browser OAuth) ─────────────────────────
function requestGoogleToken(prompt) {
  return new Promise((resolve, reject) => {
    const clientId = store.connections.googleClientId;
    if (!clientId) return reject(new ApiError('Add a Google client ID on the Connections page first.'));
    if (!window.google?.accounts?.oauth2) return reject(new ApiError('Google sign-in is still loading. Try again in a moment.'));
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPES.join(' '),
      callback: (r) => (r.error ? reject(new ApiError(r.error_description || r.error)) : resolve(r)),
      error_callback: (e) => reject(new ApiError(e.type === 'popup_closed' ? 'Google sign-in was closed' : (e.message || 'Google sign-in failed'))),
    });
    client.requestAccessToken({ prompt });
  });
}

function storeGoogleToken(r) {
  store.connections.google = {
    accessToken: r.access_token,
    expiresAt: Date.now() + (Number(r.expires_in) || 3600) * 1000,
    connectedAt: store.connections.google?.connectedAt || new Date().toISOString(),
  };
  persist();
}

// Must be called synchronously from a click so the Google pop-up is allowed.
function googleTokenPromise(interactive) {
  const g = store.connections.google;
  if (g && g.expiresAt > Date.now() + 60_000) return Promise.resolve(g.accessToken);
  if (!interactive) return Promise.reject(new ApiError('Google sign-in has expired. Press Sync now to refresh it.'));
  return requestGoogleToken('').then((r) => { storeGoogleToken(r); return r.access_token; });
}

// ───────────────────────── Blackbaud feed ─────────────────────────
async function fetchFeedText(url) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new ApiError('Your school’s Blackbaud site won’t let a browser read the feed directly. Download the calendar file (.ics) instead and use “Upload the file”.');
  }
  if (!res.ok) throw new ApiError(`Blackbaud feed returned ${res.status}`);
  return res.text();
}

// ───────────────────────── sync ─────────────────────────
async function judge(pairs) {
  const key = store.settings.anthropicKey;
  if (!key) return null;
  try {
    const client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true });
    return await judgeWith(client, pairs, { model: DEFAULT_MODEL });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) toast('Your Anthropic key was rejected, so uncertain matches were kept separate.', { error: true });
    else console.warn('[corlia-ai]', err.message);
    return null;
  }
}

/** interactive: started by a click (may open the Google pop-up). */
function sync({ interactive }) {
  const c = store.connections;
  const jobs = [];
  const googleFresh = c.google && c.google.expiresAt > Date.now() + 60_000;
  // A background sync can't open Google's pop-up, so it skips Google until the next click.
  if (c.google && (interactive || googleFresh)) jobs.push(['google', googleTokenPromise(interactive).then((t) => fetchClassroomItems(t))]);
  if (c.ical?.url) jobs.push(['blackbaud-ical', fetchFeedText(c.ical.url).then(icalToItems)]);
  else if (c.ical?.text) jobs.push(['blackbaud-ical', Promise.resolve(icalToItems(c.ical.text))]);

  return (async () => {
    const started = Date.now();
    const results = await Promise.allSettled(jobs.map(([, p]) => p));
    const items = [], errors = [], okFeeds = [];
    results.forEach((r, i) => {
      const feed = jobs[i][0];
      if (r.status === 'fulfilled') { okFeeds.push(feed); items.push(...r.value.map((it) => ({ ...it, feed }))); }
      else errors.push({ feed, error: r.reason?.message || String(r.reason) });
    });
    const imported = new Set(store.importedFeeds || []);
    const legacy = !Array.isArray(store.importedFeeds);
    const existing = legacy ? new Set(store.assignments.flatMap((a) => a.sources.map((x) => x.feed))) : new Set();
    const initialFeeds = okFeeds.filter((f) => !imported.has(f) && !existing.has(f));
    const result = await mergeItems(store.assignments, STUDENT_ID, items, okFeeds, { judge, newId, initialFeeds });
    store.importedFeeds = [...new Set([...imported, ...okFeeds])];
    store.student.lastSyncAt = new Date().toISOString();
    store.student.lastSyncErrors = errors;
    persist();
    window.dispatchEvent(new CustomEvent('corlia:synced'));
    return { studentId: STUDENT_ID, ...result, errors, ms: Date.now() - started };
  })();
}

// ───────────────────────── manual entries ─────────────────────────
function applyManualFields(a, body, requireTitle) {
  if ('title' in body || requireTitle) {
    const title = str(body.title, 200);
    if (!title) fail('Give the assignment a title');
    a.title = title;
  }
  if ('course' in body) a.course = str(body.course, 120) || 'Personal';
  if ('description' in body) a.description = str(body.description, 2000);
  if ('dueAt' in body) {
    if (body.dueAt === null || body.dueAt === '') a.dueAt = null;
    else {
      const d = new Date(body.dueAt);
      if (Number.isNaN(d.getTime())) fail('That due date isn’t valid');
      a.dueAt = d.toISOString();
    }
  }
}

const findAssignment = (id) => store.assignments.find((a) => a.id === id) || fail('Assignment not found');

// ───────────────────────── the "API" ─────────────────────────
function route(path, method, body = {}) {
  const url = new URL(path, location.href);
  const p = url.pathname;
  let m;

  if (p === '/api/me' && method === 'GET') return { user: currentUser(), students: [studentCard()] };
  if (p === '/api/config') return { google: true, blackbaudSky: false, ai: Boolean(store.settings.anthropicKey) };
  if (p === '/api/logout') { store.view = null; persist(); return { ok: true }; }

  if ((m = p.match(/^\/api\/students\/[^/]+\/checklist$/))) {
    const range = ['today', 'week', 'all'].includes(url.searchParams.get('range')) ? url.searchParams.get('range') : 'week';
    return buildChecklist(store.assignments, { range });
  }

  if ((m = p.match(/^\/api\/students\/[^/]+\/sync$/)) && method === 'POST') {
    if (!store.connections.google && !store.connections.ical) fail('Connect Google Classroom or Blackbaud first.');
    return sync({ interactive: true }).then((summary) => ({ summary, student: studentCard() }));
  }

  if ((m = p.match(/^\/api\/students\/[^/]+\/assignments$/)) && method === 'POST') {
    const user = currentUser();
    const now = new Date().toISOString();
    const a = {
      id: newId(), studentId: STUDENT_ID, title: '', course: 'Personal', description: '', dueAt: null, url: null,
      sources: [], done: false, doneBy: null, doneUpdatedAt: null, parentReviewed: false,
      manual: true, addedBy: user.name, addedByRole: user.role, archived: false, mergeNotes: [], createdAt: now, updatedAt: now,
    };
    applyManualFields(a, { course: '', ...body }, true);
    store.assignments.push(a);
    persist();
    return { assignment: serialize(a) };
  }

  if ((m = p.match(/^\/api\/assignments\/([^/]+)\/split$/)) && method === 'POST') {
    const a = findAssignment(m[1]);
    const made = splitCanonical(store.assignments, a, { newId });
    if (!made.length) fail('This item isn’t merged from more than one place');
    persist();
    return { items: [serialize(a), ...made.map(serialize)] };
  }

  if ((m = p.match(/^\/api\/assignments\/([^/]+)$/))) {
    const a = findAssignment(m[1]);
    if (method === 'DELETE') {
      if (!a.manual) fail('Only typed-in assignments can be deleted. Synced ones disappear when the teacher removes them.');
      store.assignments.splice(store.assignments.indexOf(a), 1);
      persist();
      return { ok: true };
    }
    if (method === 'PATCH') {
      const user = currentUser();
      if (typeof body.done === 'boolean') {
        a.done = body.done;
        a.doneBy = body.done ? user.role : null;
        a.doneUpdatedAt = new Date().toISOString();
      }
      if (typeof body.parentReviewed === 'boolean') {
        if (user.role !== 'parent') fail('Only parents can mark work as reviewed');
        a.parentReviewed = body.parentReviewed;
      }
      if (['title', 'course', 'dueAt', 'description'].some((k) => k in body)) {
        if (!a.manual) fail('This assignment comes from your school’s system, so its details can’t be edited here');
        applyManualFields(a, body, false);
      }
      a.updatedAt = new Date().toISOString();
      persist();
      return { assignment: serialize(a) };
    }
  }

  fail('Not found');
}

export function api(path, { method = 'GET', body } = {}) {
  try {
    return Promise.resolve(route(path, method, body || {}));
  } catch (err) {
    return Promise.reject(err);
  }
}

// ───────────────────────── PDF ─────────────────────────
let pdfLibPromise = null;
function loadPdfLib() {
  pdfLibPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'vendor/pdfkit.standalone.js';
    s.onload = () => resolve(window.PDFDocument);
    s.onerror = () => { pdfLibPromise = null; reject(new Error('Couldn’t load the PDF maker. Check your connection.')); };
    document.head.append(s);
  });
  return pdfLibPromise;
}

let fontsPromise = null;
function loadFonts() {
  fontsPromise ??= Promise.all(Object.entries(FONT_FILES).map(async ([name, file]) => {
    try {
      const res = await fetch(`fonts/${file}`);
      return [name, res.ok ? new Uint8Array(await res.arrayBuffer()) : null];
    } catch { return [name, null]; }
  })).then((pairs) => Object.fromEntries(pairs.filter(([, v]) => v)));
  return fontsPromise;
}

export async function printPdf(_studentId, range) {
  // Open the tab now, while we still have the click, so pop-up blockers allow it.
  const tab = window.open('', '_blank');
  if (tab) tab.document.write('<title>Preparing checklist…</title><p style="font:15px system-ui;padding:24px;color:#4A5163">Preparing your checklist…</p>');
  try {
    const [PDFDocument, fonts] = await Promise.all([loadPdfLib(), loadFonts()]);
    const checklist = buildChecklist(store.assignments, { range });
    const audience = currentUser().role;
    const doc = drawChecklistPdf(PDFDocument, fonts, { student: store.student, checklist, audience });
    const chunks = [];
    const blob = await new Promise((resolve, reject) => {
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(new Blob(chunks, { type: 'application/pdf' })));
      doc.on('error', reject);
    });
    const url = URL.createObjectURL(blob);
    const name = `Corlia-${store.student.name.replace(/[^\w-]+/g, '-')}-${new Date().toISOString().slice(0, 10)}.pdf`;
    if (tab) tab.location.href = url;
    else {
      const a = h('a', { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
  } catch (err) {
    tab?.close();
    toast(err.message, { error: true });
  }
}

// ───────────────────────── Connections page ─────────────────────────
function status(on, label) {
  return h('span', { class: `status${on ? ' on' : ''}` }, h('i'), label);
}

function head(title, text) {
  return h('div', { class: 'section-head' }, h('div', { class: 'eyebrow' }, 'This device'), h('h1', {}, title), text ? h('p', {}, text) : null);
}

function renderConnections(host, ctx) {
  const c = store.connections;
  const done = (msg) => { persist(); toast(msg); ctx.rerender(); ctx.reload(); };

  host.append(head('School accounts',
    'Corlia checks these whenever this page is open (and every 30 minutes while it stays open), merges anything posted in both places, and keeps one list. It only reads; it never submits or changes anything.'));

  if (store.student.lastSyncErrors?.length) {
    host.append(h('div', { class: 'note err' }, `Last sync had trouble: ${store.student.lastSyncErrors.map((e) => e.error).join(' · ')}`));
  }

  // Google Classroom
  const idInput = h('input', { class: 'input', placeholder: 'Google OAuth client ID (ends in .apps.googleusercontent.com)', value: c.googleClientId || '', 'aria-label': 'Google client ID' });
  const connectBtn = h('button', { class: 'btn btn-ink', type: 'submit' }, c.googleClientId ? 'Connect Google' : 'Save & connect');
  const gForm = h('form', { class: 'conn-form' }, idInput, connectBtn);
  gForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const id = idInput.value.trim();
    if (!/\.apps\.googleusercontent\.com$/.test(id)) { toast('That doesn’t look like a Google client ID.', { error: true }); return; }
    c.googleClientId = id;
    persist();
    requestGoogleToken('consent')
      .then((r) => { storeGoogleToken(r); return sync({ interactive: false }); })
      .then((s) => done(`Google Classroom connected: ${s.fetched} items checked.`))
      .catch((err) => toast(err.message, { error: true, ms: 6000 }));
  });
  host.append(h('div', { class: 'conn' },
    h('div', { class: 'conn-logo', style: { color: '#3F7D58' } }, 'G'),
    h('div', {},
      h('h3', {}, 'Google Classroom'),
      h('p', {}, 'Reads classes, assignments and whether each one has been turned in, using read-only access.'),
      c.google ? null : h('div', { class: 'how' }, 'Google needs a free “client ID” for this site, made once by whoever looks after Corlia:',
        h('ol', {},
          h('li', {}, 'In Google Cloud Console, create a project and enable the Google Classroom API.'),
          h('li', {}, 'Create an OAuth client ID of type “Web application”.'),
          h('li', {}, `Add ${location.origin} as an authorised JavaScript origin, then paste the ID below.`))),
      c.google ? null : gForm),
    h('div', { class: 'conn-side' },
      status(Boolean(c.google), c.google ? 'Connected' : 'Not connected'),
      c.google ? h('button', {
        class: 'btn btn-sm btn-danger', type: 'button',
        onclick: () => {
          if (!confirm('Disconnect Google Classroom? Its assignments will drop off at the next sync.')) return;
          if (c.google?.accessToken) window.google?.accounts?.oauth2?.revoke?.(c.google.accessToken, () => {});
          c.google = null;
          done('Disconnected Google Classroom.');
        },
      }, 'Disconnect') : null)));

  // Blackbaud
  const feedInput = h('input', { class: 'input', type: 'url', placeholder: 'webcal:// or https:// link from Assignment Center', 'aria-label': 'Blackbaud feed link' });
  const feedBtn = h('button', { class: 'btn btn-ink', type: 'submit' }, 'Connect feed');
  const feedForm = h('form', { class: 'conn-form' }, feedInput, feedBtn);
  feedForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!feedInput.value.trim()) { feedInput.focus(); return; }
    feedBtn.disabled = true;
    feedBtn.textContent = 'Checking…';
    try {
      const url = validateFeedUrl(feedInput.value);
      const items = icalToItems(await fetchFeedText(url));
      c.ical = { url, host: new URL(url).hostname };
      persist();
      await sync({ interactive: false });
      done(`Blackbaud connected: found ${items.length} assignments.`);
    } catch (err) {
      toast(err.message, { error: true, ms: 8000 });
      feedBtn.disabled = false;
      feedBtn.textContent = 'Connect feed';
    }
  });
  const fileInput = h('input', { type: 'file', accept: '.ics,text/calendar', hidden: true });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      if (file.size > 5_000_000) throw new Error('That file is too large to be an assignment calendar.');
      const text = await file.text();
      const items = icalToItems(text);
      if (!items.length) throw new Error('No assignments found in that file. Is it the Assignment Center calendar?');
      c.ical = { text, host: `${file.name} (uploaded ${new Date().toLocaleDateString()})` };
      persist();
      await sync({ interactive: false });
      done(`Imported ${items.length} assignments from Blackbaud.`);
    } catch (err) { toast(err.message, { error: true, ms: 6000 }); }
    fileInput.value = '';
  });
  const uploadBtn = h('button', { class: 'btn', type: 'button', onclick: () => fileInput.click() }, 'Upload the file');

  host.append(h('div', { class: 'conn' },
    h('div', { class: 'conn-logo', style: { color: '#2D5C8C' } }, 'B'),
    h('div', {},
      h('h3', {}, 'Blackbaud: Assignment Center'),
      h('p', {}, 'Paste the calendar feed link, or upload the calendar file if your school’s site blocks direct reading. Re-upload the file now and then to pick up new work.'),
      c.ical
        ? h('p', { class: 'how' }, `Reading from ${c.ical.host}.`, c.ical.text ? h('span', {}, ' ', uploadBtn) : null)
        : h('div', {},
          h('div', { class: 'how' }, 'How to find it:',
            h('ol', {},
              h('li', {}, 'Sign in to your school’s Blackbaud site and open Assignment Center.'),
              h('li', {}, 'Choose the calendar feed or Subscribe option and copy the link (or download the file).'))),
          feedForm,
          h('div', { style: { marginTop: '8px' } }, uploadBtn)),
      fileInput),
    h('div', { class: 'conn-side' },
      status(Boolean(c.ical), c.ical ? 'Connected' : 'Not connected'),
      c.ical ? h('button', {
        class: 'btn btn-sm btn-danger', type: 'button',
        onclick: () => {
          if (!confirm('Disconnect Blackbaud? Its assignments will drop off at the next sync.')) return;
          c.ical = null;
          done('Disconnected Blackbaud.');
        },
      }, 'Disconnect') : null)));

  // AI matching
  const keyInput = h('input', { class: 'input', type: 'password', placeholder: 'sk-ant-…', value: store.settings.anthropicKey ? '••••••••••••' : '', 'aria-label': 'Anthropic API key', autocomplete: 'off' });
  const keyForm = h('form', { class: 'conn-form' }, keyInput, h('button', { class: 'btn', type: 'submit' }, 'Save key'));
  keyForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = keyInput.value.trim();
    if (v.startsWith('•')) return;
    store.settings.anthropicKey = v;
    persist();
    toast(v ? 'AI matching is on.' : 'AI matching is off.');
    ctx.rerender();
  });
  host.append(h('div', { class: 'conn' },
    h('div', { class: 'conn-logo', style: { color: 'var(--vermilion)' } }, 'AI'),
    h('div', {},
      h('h3', {}, 'AI duplicate matching (optional)'),
      h('p', {}, 'Clear duplicates always merge by rule. With an Anthropic API key, Claude also checks the uncertain ones. It sees only titles, class names, due dates and short descriptions. The key stays in this browser.'),
      keyForm),
    h('div', { class: 'conn-side' },
      status(Boolean(store.settings.anthropicKey), store.settings.anthropicKey ? 'On' : 'Off'),
      store.settings.anthropicKey ? h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: () => { store.settings.anthropicKey = ''; persist(); ctx.rerender(); toast('Key removed.'); } }, 'Remove key') : null)));
}

// ───────────────────────── Family page ─────────────────────────
function renderFamily(host, ctx) {
  host.append(head('Family',
    'On this device the student and parent views share one list. A parent can tick things off, mark work as reviewed, add assignments, and print a checklist with a sign-off box.'));

  const nameInput = h('input', { class: 'input', placeholder: 'Parent or guardian’s name', value: store.parent?.name || '', maxlength: 80, 'aria-label': 'Parent name' });
  const form = h('form', { class: 'conn-form' }, nameInput, h('button', { class: 'btn btn-ink', type: 'submit' }, store.parent ? 'Save' : 'Add parent view'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = str(nameInput.value, 80);
    if (!name) { nameInput.focus(); return; }
    store.parent = { id: PARENT_ID, name };
    persist();
    toast('Saved.');
    ctx.rerender();
  });

  const switchTo = store.view === 'parent' ? 'student' : 'parent';
  host.append(
    h('div', { class: 'code-card' },
      h('div', { style: { flex: 1, minWidth: '260px' } }, h('div', { class: 'eyebrow' }, 'Parent view'), form),
      store.parent ? h('button', {
        class: 'btn', type: 'button',
        onclick: () => { store.view = switchTo; persist(); history.replaceState(null, '', 'app.html#checklist'); location.reload(); },
      }, `Switch to ${switchTo === 'parent' ? `${store.parent.name.split(' ')[0]}’s` : `${store.student.name.split(' ')[0]}’s`} view`) : null),

    h('div', { class: 'eyebrow', style: { marginTop: '34px' } }, 'Move to another device'),
    h('p', { class: 'muted', style: { maxWidth: '62ch' } }, 'Your list lives in this browser. Save a backup file to keep it safe or open it somewhere else.'),
    h('div', { class: 'details-actions' },
      h('button', {
        class: 'btn', type: 'button',
        onclick: () => {
          const copy = { ...store, connections: { ...store.connections, google: null }, settings: { anthropicKey: '' } };
          const url = URL.createObjectURL(new Blob([JSON.stringify(copy, null, 2)], { type: 'application/json' }));
          const a = h('a', { href: url, download: `corlia-backup-${new Date().toISOString().slice(0, 10)}.json` });
          document.body.append(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 30_000);
          toast('Backup saved (keys and sign-ins are left out).');
        },
      }, 'Save backup'),
      h('button', {
        class: 'btn', type: 'button',
        onclick: () => {
          const input = h('input', { type: 'file', accept: 'application/json,.json' });
          input.addEventListener('change', async () => {
            try {
              const data = JSON.parse(await input.files[0].text());
              if (!data?.student?.name || !Array.isArray(data.assignments)) throw new Error('That isn’t a Corlia backup file.');
              if (!confirm('Replace everything on this device with the backup?')) return;
              data.view = store.view;
              saveStore(data);
              location.reload();
            } catch (err) { toast(err.message, { error: true }); }
          });
          input.click();
        },
      }, 'Restore backup'),
      h('button', {
        class: 'btn btn-danger', type: 'button',
        onclick: () => {
          if (!confirm('Erase Corlia from this browser? This removes the whole list.')) return;
          clearStore();
          location.href = 'index.html';
        },
      }, icons.trash(), 'Erase this device')));
}

// ───────────────────────── wire up ─────────────────────────
export function install() {
  store = loadStore();
  if (!store || !store.view) {
    window.CORLIA_STATIC = { api: () => new Promise(() => {}), loginUrl: 'index.html' };
    location.replace('index.html');
    return false;
  }
  if (store.view === 'parent' && !store.parent) store.view = 'student';
  window.CORLIA_STATIC = { api, printPdf, renderConnections, renderFamily, loginUrl: 'index.html' };

  // Background sync when the page opens (and every 30 minutes while open).
  const auto = () => {
    if (!store.connections.google && !store.connections.ical) return;
    sync({ interactive: false }).catch((e) => console.warn('[corlia] auto-sync', e));
  };
  const last = store.student.lastSyncAt ? Date.parse(store.student.lastSyncAt) : 0;
  if (Date.now() - last > 10 * 60_000) setTimeout(auto, 1500);
  setInterval(auto, 30 * 60_000);
  return true;
}
