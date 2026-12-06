import { h, api, toast, icons, syncThumb, openDialog, closeDialog } from './ui.js';

const state = {
  me: null,
  students: [],
  activeId: null,
  config: { google: false, blackbaudSky: false, ai: false },
  range: localStorage.getItem('corlia.range') || 'week',
  checklist: null,
  open: new Set(),
  firstPaint: true,
};

const STATIC = window.CORLIA_STATIC || null;
const LOGIN_URL = STATIC?.loginUrl || '/login';
const $ = (id) => document.getElementById(id);
const isParent = () => state.me?.role === 'parent';
const active = () => state.students.find((s) => s.id === state.activeId) || null;
const firstName = (n) => String(n || '').trim().split(/\s+/)[0];

const SOURCE = {
  google: 'Classroom',
  blackbaud: 'Blackbaud',
  student: 'Typed in',
  parent: 'Added by parent',
};

// ───────────────────────── formatting ─────────────────────────
const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDay = (iso) => new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
function ago(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} hr ago`;
  return fmtDay(iso);
}
function greeting() {
  const hr = new Date().getHours();
  return hr < 5 ? 'Up late' : hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const words = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const countWord = (n) => words[n] || String(n);

// ───────────────────────── boot ─────────────────────────
async function boot() {
  const [me, config] = await Promise.all([api('/api/me'), api('/api/config')]);
  state.me = me.user;
  state.students = me.students;
  state.config = config;
  const saved = localStorage.getItem('corlia.child');
  state.activeId = state.students.find((s) => s.id === saved)?.id || state.students[0]?.id || null;

  $('who-name').textContent = state.me.name;
  $('who-role').textContent = isParent() ? 'Parent' : `Student${state.me.grade ? ` · Grade ${state.me.grade}` : ''}`;
  document.title = isParent() ? 'Corlia — Parent' : 'Corlia — My homework';
  const so = $('signout');
  so.append(icons.out(), h('span', {}, 'Sign out'));
  so.addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.href = LOGIN_URL; });

  addEventListener('scroll', () => $('top').classList.toggle('scrolled', scrollY > 4), { passive: true });
  addEventListener('hashchange', route);
  addEventListener('corlia:synced', () => refreshAll(true));
  addEventListener('resize', () => document.querySelectorAll('.seg').forEach(syncThumb));
  setupItemDialog();
  if (STATIC) document.querySelector('.nav a[data-section="account"]')?.remove();

  // Messages coming back from OAuth redirects
  const p = new URLSearchParams(location.search);
  if (p.get('connected')) toast(`${p.get('connected')} connected. Pulling in assignments…`);
  if (p.get('connectError')) toast(p.get('connectError'), { error: true, ms: 6000 });
  if (p.get('linked')) toast(`You’re linked to ${p.get('linked')}. Here’s their homework.`);
  if (p.has('linkError')) toast('That invite link has expired. Ask for a new one, or type their family code below.', { error: true, ms: 7000 });
  if (p.has('welcome') && !p.has('connected') && !isParent()) toast('Welcome to Corlia.');
  if (['connected', 'connectError', 'linked', 'linkError', 'welcome'].some((k) => p.has(k))) history.replaceState(null, '', location.pathname + location.hash);

  // Tell the server which time zone this family is in, so "today" is their today.
  let tzChanged = false;
  if (!STATIC) {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz !== state.me.tz) {
      try { tzChanged = (await api('/api/me/timezone', { method: 'POST', body: { tz } })).changed; } catch { /* keep going */ }
    }
  }

  renderChildren();
  route();
  await loadChecklist();
  if (!STATIC) autoSync(tzChanged);
  // Keep the page fresh while it's open.
  setInterval(() => { if (document.visibilityState === 'visible') refreshAll(true); }, 5 * 60_000);
}

// When the page opens, have the agent check for new work if it hasn't lately
// (servers on free hosting sleep, so the timed sync may not have run).
async function autoSync(force = false) {
  const s = active();
  if (!s || !hasConnection(s)) return;
  if (!force && s.lastSyncAt && Date.now() - new Date(s.lastSyncAt) < 15 * 60_000) return;
  try {
    const out = await api(`/api/students/${s.id}/sync`, { method: 'POST' });
    Object.assign(s, out.student);
    if (state.activeId === s.id) await loadChecklist(true);
  } catch { /* the Sync button still works */ }
}

async function refreshAll(quiet = false) {
  try {
    const me = await api('/api/me');
    state.students = me.students;
    if (!active()) state.activeId = state.students[0]?.id || null;
    renderChildren();
    renderSection(currentSection());
    await loadChecklist(quiet);
  } catch (err) { if (!quiet) toast(err.message, { error: true }); }
}

// ───────────────────────── routing ─────────────────────────
const SECTIONS = STATIC ? ['checklist', 'connections', 'family'] : ['checklist', 'connections', 'family', 'account'];
const currentSection = () => (SECTIONS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'checklist');

function route() {
  const sec = currentSection();
  document.querySelectorAll('.nav a').forEach((a) => { if (a.dataset.section === sec) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  for (const s of ['checklist', 'connections', 'family', 'account']) $(`sec-${s}`).classList.toggle('active', s === sec);
  $('children').hidden = !isParent() || state.students.length < 1 || sec === 'family' || sec === 'account';
  renderSection(sec);
  scrollTo({ top: 0 });
}

function renderSection(sec) {
  if (sec === 'checklist') renderChecklist();
  if (sec === 'connections') renderConnections();
  if (sec === 'family') renderFamily();
  if (sec === 'account') renderAccount();
}

// ───────────────────────── parent: child switcher ─────────────────────────
function renderChildren() {
  const host = $('children');
  host.replaceChildren();
  if (!isParent()) return;
  for (const s of state.students) {
    host.append(h('button', {
      class: 'child-tab', type: 'button', 'aria-pressed': String(s.id === state.activeId),
      onclick: async () => {
        if (s.id === state.activeId) return;
        state.activeId = s.id;
        localStorage.setItem('corlia.child', s.id);
        state.open.clear();
        state.checklist = null;
        state.firstPaint = true;
        renderChildren();
        renderSection(currentSection());
        await loadChecklist();
      },
    }, h('span', { class: 'initial' }, s.name.trim()[0]?.toUpperCase() || '?'), s.name));
  }
}

// ───────────────────────── checklist ─────────────────────────
async function loadChecklist(quiet = false) {
  const s = active();
  if (!s) { state.checklist = null; if (currentSection() === 'checklist') renderChecklist(); return; }
  if (!quiet && !state.checklist) renderChecklist(true);
  try {
    state.checklist = await api(`/api/students/${s.id}/checklist?range=${state.range}`);
  } catch (err) {
    toast(err.message, { error: true });
    return;
  }
  if (currentSection() === 'checklist') renderChecklist();
}

function hasConnection(s) {
  const c = s?.connections || {};
  return c.google?.connected || c.blackbaudIcal?.connected || c.blackbaudLogin?.connected || c.blackbaudSky?.connected;
}

function summaryLine(stats, who) {
  const left = stats.total - stats.done;
  if (!stats.total) return h('p', { class: 'summary' }, 'Nothing on the list. A rare and beautiful thing.');
  if (!left) return h('p', { class: 'summary' }, `Everything’s done${state.range === 'today' ? ' for today' : ''}. Nicely handled.`);
  const parts = [`${countWord(left)} ${left === 1 ? 'thing' : 'things'} left ${state.range === 'today' ? 'today' : state.range === 'week' ? 'this week' : 'in all'}`];
  const line = h('p', { class: 'summary' }, who ? `${who} has ` : '', who ? parts[0].replace(/^./, (c) => c.toLowerCase()) : parts[0]);
  if (stats.overdue) line.append(', ', h('span', { class: 'hot' }, `${countWord(stats.overdue).toLowerCase()} overdue`));
  line.append('.');
  return line;
}

function ring(pct) {
  const r = 52, c = 2 * Math.PI * r;
  const meter = h('circle', { class: 'meter', cx: 60, cy: 60, r, fill: 'none', 'stroke-width': 5, 'stroke-dasharray': c.toFixed(2), 'stroke-dashoffset': c.toFixed(2) });
  const svg = h('svg', { viewBox: '0 0 120 120', 'aria-hidden': 'true' },
    h('circle', { class: 'track', cx: 60, cy: 60, r, fill: 'none', 'stroke-width': 5 }), meter);
  const val = h('b', {}, '0');
  const el = h('div', { class: 'ring', role: 'img', 'aria-label': `${pct}% finished` }, svg,
    h('div', { class: 'val' }, h('div', {}, val, h('span', { class: 'eyebrow' }, '% done'))));
  requestAnimationFrame(() => requestAnimationFrame(() => {
    meter.setAttribute('stroke-dashoffset', (c * (1 - pct / 100)).toFixed(2));
    countUp(val, pct);
  }));
  return el;
}

function countUp(el, to, ms = 1100) {
  const from = Number(el.dataset.v || 0);
  el.dataset.v = to;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || from === to) { el.textContent = to; return; }
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms);
    const e = 1 - Math.pow(1 - k, 4);
    el.textContent = Math.round(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function renderChecklist(loading = false) {
  const host = $('sec-checklist');
  host.replaceChildren();
  const s = active();

  if (!s) {
    host.append(emptyState('Link your child to begin',
      'Ask your child for the family code on their Corlia Family page, then enter it here. You’ll see the same checklist they do.',
      [h('a', { class: 'btn btn-ink', href: '#family' }, 'Enter a family code')]));
    return;
  }

  const cl = state.checklist;
  if (!cl) loading = true; // data not here yet: show the skeleton, never crash
  const stats = cl?.stats || { total: 0, done: 0, overdue: 0, dueToday: 0, mergedDuplicates: 0 };
  const pct = stats.total ? Math.round((stats.done / stats.total) * 100) : 0;
  const today = new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
  const title = isParent() ? `${firstName(s.name)}’s homework` : `${greeting()}, ${firstName(s.name)}.`;

  host.append(
    h('div', { class: 'hero' },
      h('div', {},
        h('div', { class: `eyebrow${state.firstPaint ? ' rise' : ''}`, style: { '--i': 0 } }, today),
        h('h1', { id: 'hero-title', class: state.firstPaint ? 'rise' : '', style: { '--i': 1 } }, title),
        loading ? h('p', { class: 'summary' }, 'Gathering everything…') : summaryLine(stats, isParent() ? firstName(s.name) : null)),
      ring(pct)),
    h('div', { class: 'figures' },
      figure(stats.total - stats.done, 'Still to do', 0),
      figure(stats.overdue, 'Overdue', 1, stats.overdue > 0),
      figure(stats.dueToday, 'Due today', 2),
      figure(stats.mergedDuplicates, 'Duplicates merged', 3)),
    toolbar(s),
  );

  if (loading) {
    host.append(h('div', { class: 'group' }, ...Array.from({ length: 4 }, () => h('div', { class: 'skeleton' }))));
    return;
  }

  if (!cl.groups.length) {
    if (!hasConnection(s)) {
      host.append(emptyState(isParent() ? 'Nothing connected yet' : 'Let’s bring your homework in',
        isParent()
          ? `${firstName(s.name)} hasn’t connected Google Classroom or Blackbaud yet. You can add the Blackbaud calendar feed yourself, or type assignments in by hand.`
          : 'Connect Google Classroom and Blackbaud and Corlia will gather everything here, with duplicates folded together. You can also type assignments in by hand.',
        [h('a', { class: 'btn btn-ink', href: '#connections' }, 'Connect accounts'), addButton('btn')]));
    } else {
      host.append(emptyState('All clear', state.range === 'today' ? 'Nothing due today. Check the week ahead, or add something of your own.' : 'Nothing due in this window. Enjoy it, or add something of your own.',
        [addButton('btn')]));
    }
    state.firstPaint = false;
    return;
  }

  let i = 0;
  for (const g of cl.groups) {
    const cls = g.key === 'a-overdue' ? 'overdue' : g.key === 'a0-recent' ? 'recent' : '';
    const left = g.items.filter((x) => !x.done).length;
    const group = h('section', { class: `group ${cls}`, 'aria-label': g.label },
      h('div', { class: 'group-head' }, h('h2', {}, g.label), h('span', { class: 'eyebrow' }, left ? `${left} of ${g.items.length} left` : 'All done')));
    for (const it of g.items) group.append(itemEl(it, g, state.firstPaint ? i++ : -1));
    host.append(group);
  }
  state.firstPaint = false;
}

function figure(n, label, i, hot = false) {
  const b = h('b', {}, String(n));
  return h('div', { class: `figure${hot ? ' hot' : ''}${state.firstPaint ? ' rise' : ''}`, style: { '--i': i + 2 } }, b, h('span', { class: 'eyebrow' }, label));
}

function addButton(cls = 'btn btn-ink') {
  return h('button', { class: cls, type: 'button', onclick: () => openItemDialog() }, icons.plus(), 'Add assignment');
}

function toolbar(s) {
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, h('span', { class: 'thumb', 'aria-hidden': 'true' }));
  for (const [val, label] of [['today', 'Today'], ['week', 'This week'], ['all', 'Everything']]) {
    seg.append(h('button', {
      type: 'button', 'aria-pressed': String(state.range === val), dataset: { val },
      onclick: async () => {
        if (state.range === val) return;
        state.range = val;
        localStorage.setItem('corlia.range', val);
        seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.val === val)));
        syncThumb(seg);
        state.firstPaint = true;
        await loadChecklist(true);
      },
    }, label));
  }
  requestAnimationFrame(() => syncThumb(seg));

  const syncBtn = h('button', { class: 'btn', type: 'button', onclick: () => runSync(syncBtn) }, icons.sync(), 'Sync now');
  const printBtn = STATIC
    ? h('button', { class: 'btn', type: 'button', title: 'Opens a branded PDF you can print or save', onclick: () => STATIC.printPdf(s.id, state.range) }, icons.print(), 'Print checklist')
    : h('a', {
      class: 'btn', href: `/api/students/${s.id}/checklist.pdf?range=${state.range}`, target: '_blank', rel: 'noopener',
      title: 'Opens a branded PDF you can print or save',
    }, icons.print(), 'Print checklist');

  return h('div', { class: 'toolbar' },
    seg,
    h('span', { class: 'sync-meta' }, s.lastSyncAt ? `Synced ${ago(s.lastSyncAt)}` : hasConnection(s) ? 'Not synced yet' : ''),
    h('span', { class: 'spacer' }),
    syncBtn, printBtn, addButton());
}

async function runSync(btn) {
  const s = active();
  if (!s) return;
  if (!hasConnection(s)) {
    toast('Connect Google Classroom or Blackbaud first.', { error: true });
    location.hash = 'connections';
    return;
  }
  btn.classList.add('syncing');
  btn.disabled = true;
  try {
    const { summary, student } = await api(`/api/students/${s.id}/sync`, { method: 'POST' });
    Object.assign(s, student);
    const merged = summary.autoMerged + summary.aiMerged;
    const bits = [`${plural(summary.fetched, 'item')} checked`];
    if (summary.created) bits.push(`${summary.created} new`);
    if (merged) bits.push(`${plural(merged, 'duplicate')} merged`);
    toast(`Synced: ${bits.join(', ')}.`);
    if (summary.errors.length) toast(`Couldn’t reach ${summary.errors.map((e) => feedName(e.feed)).join(' and ')}: ${summary.errors[0].error}`, { error: true, ms: 7000 });
    await loadChecklist(true);
  } catch (err) {
    toast(err.message, { error: true });
  } finally {
    btn.classList.remove('syncing');
    btn.disabled = false;
  }
}

const feedName = (f) => ({ google: 'Google Classroom', 'blackbaud-ical': 'the Blackbaud feed', 'blackbaud-sky': 'Blackbaud', 'blackbaud-login': 'Blackbaud' }[f] || f);

function itemEl(it, group, i) {
  const late = !it.done && it.dueAt && new Date(it.dueAt) < new Date();
  const inDayGroup = group.key.startsWith('b-');
  let dueText = '', dueSub = '';
  if (it.dueAt) {
    dueText = inDayGroup ? fmtTime(it.dueAt) : fmtDay(it.dueAt);
    if (late) {
      const days = Math.floor((Date.now() - new Date(it.dueAt)) / 864e5);
      dueSub = days >= 1 ? `${plural(days, 'day')} late` : 'late';
    }
  }

  const box = h('input', { type: 'checkbox', class: 'check', checked: it.done, 'aria-label': `Mark “${it.title}” ${it.done ? 'not done' : 'done'}` });
  const wrap = h('span', { class: 'check-wrap' }, box, svgTick(), h('span', { class: 'burst' }));

  const meta = h('div', { class: 'item-meta' },
    h('span', {}, it.course),
    ...it.sources.map((src) => h('span', { class: `tag ${src}` }, h('i'), SOURCE[src] || src)),
    it.merged ? h('span', { class: 'tag merged', title: 'Posted in more than one place; Corlia merged them' }, 'merged') : null,
    it.parentReviewed ? h('span', { class: 'tag reviewed' }, 'Reviewed') : null,
  );

  const row = h('div', { class: 'item-row' },
    wrap,
    h('div', {}, h('span', { class: 'item-title' }, it.title), meta),
    h('div', { class: `due${late ? ' late' : ''}` }, dueText, dueSub ? h('small', {}, dueSub) : null));

  const el = h('article', {
    class: `item${it.done ? ' done' : ''}${state.open.has(it.id) ? ' open' : ''}${i >= 0 ? ' enter' : ''}`,
    style: { '--i': Math.min(Math.max(i, 0), 14) },
    dataset: { id: it.id },
  }, row, details(it));

  row.addEventListener('click', (e) => {
    if (e.target.closest('.check-wrap')) return;
    el.classList.toggle('open');
    if (el.classList.contains('open')) state.open.add(it.id); else state.open.delete(it.id);
  });

  box.addEventListener('change', async () => {
    const done = box.checked;
    el.classList.toggle('done', done);
    if (done) { wrap.classList.remove('pop'); void wrap.offsetWidth; wrap.classList.add('pop'); }
    try {
      await api(`/api/assignments/${it.id}`, { method: 'PATCH', body: { done } });
      it.done = done;
      updateStatsAfterToggle();
    } catch (err) {
      box.checked = !done;
      el.classList.toggle('done', !done);
      toast(err.message, { error: true });
    }
  });
  return el;
}

function svgTick() {
  const s = h('svg', { viewBox: '0 0 20 20', 'aria-hidden': 'true' });
  s.append(h('path', { d: 'M5.5 10.5l3 3 6-7' }));
  return s;
}

function details(it) {
  const s = active();
  const lines = [];
  if (it.description) lines.push(h('p', {}, it.description));

  const prov = h('div', { class: 'provenance' });
  if (it.manual) prov.append(h('span', {}, `Typed in by ${it.addedBy || 'hand'}.`));
  if (it.doneAtSource && it.done) prov.append(h('span', {}, 'Marked turned in at school.'));
  else if (it.done && it.doneBy === 'import') prov.append(h('span', {}, 'Checked off automatically: it was already past due when this account was connected.'));
  else if (it.done && it.doneBy) prov.append(h('span', {}, `Checked off by ${it.doneBy === 'parent' ? 'a parent' : firstName(s?.name) || 'the student'}.`));
  for (const a of it.alsoAs || []) {
    prov.append(h('span', {}, `${a.source === 'google' ? 'Classroom' : a.source === 'blackbaud' ? 'Blackbaud' : 'Also'} listed it as “${a.title}”.`));
  }
  for (const n of it.mergeNotes.slice(-3)) {
    prov.append(h('span', { class: n.by === 'ai' ? 'ai' : '' }, n.by === 'ai' ? `Corlia’s agent: ${n.note}` : n.note));
  }
  if (prov.childNodes.length) lines.push(prov);

  const actions = h('div', { class: 'details-actions' });
  if (it.url) actions.append(h('a', { class: 'btn btn-sm', href: it.url, target: '_blank', rel: 'noopener' }, icons.link(), `Open in ${it.sources.includes('google') ? 'Classroom' : 'Blackbaud'}`));
  if (isParent()) {
    actions.append(h('button', {
      class: 'btn btn-sm', type: 'button',
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await api(`/api/assignments/${it.id}`, { method: 'PATCH', body: { parentReviewed: !it.parentReviewed } });
          it.parentReviewed = !it.parentReviewed;
          toast(it.parentReviewed ? 'Marked as reviewed.' : 'Review cleared.');
          renderChecklist();
        } catch (err) { toast(err.message, { error: true }); btn.disabled = false; }
      },
    }, it.parentReviewed ? 'Clear review' : 'Mark reviewed'));
  }
  if (it.merged) {
    actions.append(h('button', {
      class: 'btn btn-sm btn-quiet', type: 'button', title: 'Corlia joined these because they looked like the same assignment',
      onclick: async (e) => {
        if (!confirm('Show these as separate assignments? Corlia won’t join them again.')) return;
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          await api(`/api/assignments/${it.id}/split`, { method: 'POST' });
          toast('Separated. Corlia will keep them apart.');
          await loadChecklist(true);
        } catch (err) { toast(err.message, { error: true }); btn.disabled = false; }
      },
    }, 'Not the same assignment'));
  }
  if (it.manual) {
    actions.append(
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => openItemDialog(it) }, icons.edit(), 'Edit'),
      h('button', {
        class: 'btn btn-sm btn-danger', type: 'button',
        onclick: async (e) => {
          const article = e.currentTarget.closest('.item');
          if (!confirm(`Delete “${it.title}”?`)) return;
          try {
            await api(`/api/assignments/${it.id}`, { method: 'DELETE' });
            article.classList.add('leaving');
            setTimeout(() => loadChecklist(true), 380);
            toast('Deleted.');
          } catch (err) { toast(err.message, { error: true }); }
        },
      }, icons.trash(), 'Delete'));
  }
  if (actions.childNodes.length) lines.push(actions);
  if (!lines.length) lines.push(h('p', { class: 'muted' }, 'No extra details from the teacher.'));

  return h('div', { class: 'item-details' }, h('div', {}, h('div', { class: 'details-inner' }, lines)));
}

function updateStatsAfterToggle() {
  // Recount locally so the ring and figures animate without a full re-render.
  const cl = state.checklist;
  const all = cl.groups.flatMap((g) => g.items);
  const now = new Date();
  cl.stats.done = all.filter((x) => x.done).length;
  cl.stats.overdue = all.filter((x) => !x.done && x.dueAt && new Date(x.dueAt) < now).length;
  const pct = cl.stats.total ? Math.round((cl.stats.done / cl.stats.total) * 100) : 0;
  const host = $('sec-checklist');
  const meter = host.querySelector('.ring .meter');
  if (meter) {
    const c = Number(meter.getAttribute('stroke-dasharray'));
    meter.setAttribute('stroke-dashoffset', (c * (1 - pct / 100)).toFixed(2));
    host.querySelector('.ring').setAttribute('aria-label', `${pct}% finished`);
    countUp(host.querySelector('.ring .val b'), pct, 700);
  }
  const figs = host.querySelectorAll('.figure');
  if (figs[0]) figs[0].querySelector('b').textContent = cl.stats.total - cl.stats.done;
  if (figs[1]) { figs[1].querySelector('b').textContent = cl.stats.overdue; figs[1].classList.toggle('hot', cl.stats.overdue > 0); }
  const oldSummary = host.querySelector('.hero .summary');
  if (oldSummary) oldSummary.replaceWith(summaryLine(cl.stats, isParent() ? firstName(active()?.name) : null));
  host.querySelectorAll('.group').forEach((g, gi) => {
    const items = cl.groups[gi]?.items || [];
    const left = items.filter((x) => !x.done).length;
    const lbl = g.querySelector('.group-head .eyebrow');
    if (lbl) lbl.textContent = left ? `${left} of ${items.length} left` : 'All done';
  });
}

function emptyState(title, text, buttons) {
  const mark = h('svg', { class: 'empty-mark', viewBox: '0 0 54 54', fill: 'none', 'aria-hidden': 'true' });
  mark.append(
    h('path', { d: 'M8 14h38M8 27h38M8 40h24', stroke: '#C9BFAE', 'stroke-width': '1.5', 'stroke-linecap': 'round' }),
    h('path', { d: 'M36 38l4 4 8-9', stroke: '#5B8A6E', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  return h('div', { class: 'empty rise' }, mark, h('h3', {}, title), h('p', {}, text), h('div', { class: 'btns' }, buttons));
}

// ───────────────────────── add / edit dialog ─────────────────────────
let editing = null;

function setupItemDialog() {
  const dlg = $('dlg-item');
  const form = $('item-form');
  $('item-cancel').addEventListener('click', () => closeDialog(dlg));
  dlg.addEventListener('click', (e) => { if (e.target === dlg) closeDialog(dlg); });
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); closeDialog(dlg); });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('item-error');
    err.textContent = '';
    const f = Object.fromEntries(new FormData(form));
    if (!f.title.trim()) { err.textContent = 'Give the assignment a title.'; form.title.focus(); return; }
    let dueAt = null;
    if (f.date) {
      const d = new Date(`${f.date}T${f.time || '23:59'}`);
      if (Number.isNaN(d.getTime())) { err.textContent = 'That date doesn’t look right.'; return; }
      dueAt = d.toISOString();
    }
    const body = { title: f.title, course: f.course, description: f.description, dueAt };
    const save = $('item-save');
    save.disabled = true;
    try {
      if (editing) {
        await api(`/api/assignments/${editing.id}`, { method: 'PATCH', body });
        toast('Saved.');
      } else {
        await api(`/api/students/${state.activeId}/assignments`, { method: 'POST', body });
        toast(isParent() ? `Added to ${firstName(active()?.name)}’s checklist.` : 'Added to your checklist.');
      }
      closeDialog(dlg);
      await loadChecklist(true);
    } catch (e2) {
      err.textContent = e2.message;
    } finally {
      save.disabled = false;
    }
  });
}

function openItemDialog(item = null) {
  if (!state.activeId) return;
  editing = item;
  const form = $('item-form');
  form.reset();
  $('item-error').textContent = '';
  $('dlg-item-title').textContent = item ? 'Edit assignment' : 'Add an assignment';
  $('dlg-item-eyebrow').textContent = isParent() ? `For ${firstName(active()?.name)}` : 'Typed in by hand';
  $('item-save').textContent = item ? 'Save changes' : 'Add to checklist';

  const courses = [...new Set((state.checklist?.groups || []).flatMap((g) => g.items.map((x) => x.course)).filter(Boolean))].sort();
  $('course-list').replaceChildren(...courses.map((c) => h('option', { value: c })));

  if (item) {
    form.title.value = item.title;
    form.course.value = item.course === 'Personal' ? '' : item.course;
    form.description.value = item.description || '';
    if (item.dueAt) {
      const d = new Date(item.dueAt);
      const pad = (n) => String(n).padStart(2, '0');
      form.date.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      form.time.value = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  } else {
    const t = new Date(Date.now() + 864e5);
    const pad = (n) => String(n).padStart(2, '0');
    form.date.value = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
    form.time.value = '23:59';
  }
  openDialog($('dlg-item'));
  setTimeout(() => form.title.focus(), 50);
}

// ───────────────────────── connections ─────────────────────────
function renderConnections() {
  const host = $('sec-connections');
  host.replaceChildren();
  const s = active();
  if (!s) {
    host.append(sectionHead('Connections', 'Link a child first; their school accounts will show up here.'));
    return;
  }
  if (STATIC) return STATIC.renderConnections(host, { student: s, isParent: isParent(), rerender: renderConnections, reload: () => loadChecklist(true) });
  const c = s.connections;
  const mine = !isParent();

  host.append(sectionHead(
    mine ? 'Your school accounts' : `${firstName(s.name)}’s school accounts`,
    'Corlia’s agent checks these every 30 minutes, merges anything posted in both places, and keeps one list. It only ever reads; it never submits or changes anything.'));

  if (s.lastSyncErrors?.length) {
    host.append(h('div', { class: 'note err' }, `Last sync had trouble with ${s.lastSyncErrors.map((e) => `${feedName(e.feed)} (${e.error})`).join('; ')}.`));
  }

  // Google Classroom
  const gSide = h('div', { class: 'conn-side' }, status(c.google.connected, c.google.connected ? 'Connected' : 'Not connected'));
  if (mine) {
    if (c.google.connected) gSide.append(disconnectBtn(s, 'google', 'Google Classroom'));
    else if (state.config.google) gSide.append(h('a', { class: 'btn btn-ink', href: '/auth/google/start' }, 'Connect Google Classroom'));
  }
  host.append(h('div', { class: 'conn' },
    h('div', { class: 'conn-logo', style: { color: '#3F7D58' } }, 'G'),
    h('div', {},
      h('h3', {}, 'Google Classroom'),
      h('p', {}, c.google.connected ? 'Classes, assignments and what’s been turned in come in automatically.' : 'One click: sign in with your school Google account and tick the boxes. Corlia can only read, never change anything.'),
      !mine && !c.google.connected ? h('p', { class: 'how' }, `${firstName(s.name)} connects this from their own Corlia account, since it uses their school Google login.`) : null,
      mine && !state.config.google && !c.google.connected ? h('div', { class: 'note' }, 'Google Classroom isn’t switched on for this Corlia yet. Blackbaud and typed-in assignments work in the meantime.') : null),
    gSide));

  // Blackbaud: sign in with username + password (default) or paste the calendar link
  host.append(blackbaudCard(s, c));

  // Blackbaud SKY API
  if (state.config.blackbaudSky || c.blackbaudSky.connected) {
    const idInput = h('input', { class: 'input', inputmode: 'numeric', placeholder: 'Blackbaud user ID (numbers only)', value: c.blackbaudSky.userId || '', 'aria-label': 'Blackbaud user ID' });
    const idForm = h('form', { class: 'conn-form' }, idInput, h('button', { class: 'btn', type: 'submit' }, 'Save ID'));
    idForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const out = await api(`/api/students/${s.id}/connections/blackbaud-sky-user`, { method: 'POST', body: { userId: idInput.value } });
        Object.assign(s, out.student);
        toast('Saved.');
        renderConnections();
      } catch (err) { toast(err.message, { error: true }); }
    });
    host.append(h('div', { class: 'conn' },
      h('div', { class: 'conn-logo', style: { color: '#2D5C8C' } }, 'B'),
      h('div', {},
        h('h3', {}, 'Blackbaud: SKY API sign-in'),
        h('p', {}, 'An alternative to the feed. Sign in with the student’s or parent’s Blackbaud account, then add the student’s Blackbaud user ID.'),
        idForm),
      h('div', { class: 'conn-side' },
        status(c.blackbaudSky.connected, c.blackbaudSky.connected ? 'Signed in' : 'Not connected'),
        c.blackbaudSky.connected
          ? disconnectBtn(s, 'blackbaud-sky', 'Blackbaud')
          : h('a', { class: 'btn btn-ink', href: `/auth/blackbaud/start?studentId=${encodeURIComponent(s.id)}` }, 'Sign in to Blackbaud'))));
  }

  host.append(h('div', { class: 'note' },
    state.config.ai
      ? 'Duplicate matching: clear matches merge by rule; anything uncertain is checked by Corlia’s AI agent, which sees only assignment titles, classes, due dates and short descriptions.'
      : 'Duplicate matching: clear matches merge by rule. When unsure, Corlia keeps both entries rather than risk hiding one.'));
}

let bbTab = 'login';
function blackbaudCard(s, c) {
  const connected = c.blackbaudLogin.connected || c.blackbaudIcal.connected;
  const side = h('div', { class: 'conn-side' }, status(connected, connected ? 'Connected' : 'Not connected'));
  const body = h('div', {}, h('h3', {}, 'Blackbaud'));
  const card = h('div', { class: 'conn' }, h('div', { class: 'conn-logo', style: { color: '#2D5C8C' } }, 'B'), body, side);

  const last = (s.lastSyncInfo || []).find((x) => x.feed === (c.blackbaudLogin.connected ? 'blackbaud-login' : 'blackbaud-ical'));
  const lastLine = () => {
    if (!last) return null;
    if (last.found) return h('p', { class: 'how' }, `Last check found ${plural(last.found, 'assignment')}.`);
    return h('div', { class: 'note err' },
      h('b', {}, 'Blackbaud answered, but no assignments came back. '),
      c.blackbaudLogin.connected
        ? 'Try the Calendar link option instead: disconnect, then use the Calendar link tab. If you message support, include this: '
        : 'Check that the link came from the calendar or “Subscribe” icon in Assignment Center. ',
      last.note ? h('code', { class: 'diag' }, last.note) : null);
  };

  if (c.blackbaudLogin.connected) {
    body.append(h('p', { class: 'how' }, `Signed in as ${c.blackbaudLogin.username} at ${c.blackbaudLogin.host}. Corlia’s agent signs in by itself to check for new work.`), lastLine());
    side.append(disconnectBtn(s, 'blackbaud-login', 'Blackbaud'));
    return card;
  }
  if (c.blackbaudIcal.connected) {
    body.append(h('p', { class: 'how' }, `Reading Assignment Center from ${c.blackbaudIcal.host}.`), lastLine());
    side.append(disconnectBtn(s, 'blackbaud-ical', 'the Blackbaud feed'));
    return card;
  }

  const busy = (btn, on, label) => { btn.disabled = on; btn.textContent = on ? 'Checking…' : label; };
  const done = (out) => {
    Object.assign(s, out.student);
    if (out.found) toast(`Blackbaud connected: found ${plural(out.found, 'assignment')}.`);
    else toast('Connected, but Blackbaud sent no assignments. Details are on this page.', { error: true, ms: 8000 });
    renderConnections();
    loadChecklist(true);
  };

  // sign-in form
  const school = h('input', { class: 'input', name: 'school', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, placeholder: 'yourschool.myschoolapp.com', 'aria-label': 'School Blackbaud address' });
  const user = h('input', { class: 'input', name: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: false, placeholder: 'Blackbaud username', 'aria-label': 'Blackbaud username' });
  const pass = h('input', { class: 'input', type: 'password', name: 'password', autocomplete: 'current-password', placeholder: 'Password', 'aria-label': 'Blackbaud password' });
  const loginBtn = h('button', { class: 'btn btn-ink', type: 'submit' }, 'Connect');
  const loginForm = h('form', { class: 'bb-login' }, school, user, pass, loginBtn);
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    for (const el of [school, user, pass]) if (!el.value.trim()) { el.focus(); return; }
    busy(loginBtn, true, 'Connect');
    try {
      done(await api(`/api/students/${s.id}/connections/blackbaud-login`, { method: 'POST', body: { school: school.value, username: user.value, password: pass.value } }));
    } catch (err) {
      toast(err.message, { error: true, ms: 8000 });
      busy(loginBtn, false, 'Connect');
    }
  });

  // calendar-link form
  const feedInput = h('input', { class: 'input', type: 'text', inputmode: 'url', autocomplete: 'off', placeholder: 'Paste the link here', 'aria-label': 'Blackbaud calendar link' });
  const feedBtn = h('button', { class: 'btn btn-ink', type: 'submit' }, 'Connect');
  const feedForm = h('form', { class: 'conn-form' }, feedInput, feedBtn);
  feedForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!feedInput.value.trim()) { feedInput.focus(); return; }
    busy(feedBtn, true, 'Connect');
    try {
      done(await api(`/api/students/${s.id}/connections/blackbaud-ical`, { method: 'POST', body: { url: feedInput.value } }));
    } catch (err) {
      toast(err.message, { error: true, ms: 6000 });
      busy(feedBtn, false, 'Connect');
    }
  });

  const tabBtn = (key, label) => h('button', {
    type: 'button', class: `bb-tab${bbTab === key ? ' on' : ''}`, 'aria-pressed': String(bbTab === key),
    onclick: () => { bbTab = key; renderConnections(); },
  }, label);
  body.append(h('div', { class: 'bb-tabs' }, tabBtn('login', 'Sign in'), tabBtn('link', 'Calendar link')));
  if (bbTab === 'login') {
    body.append(
      h('p', {}, 'Sign in with the same username and password you use for Blackbaud. Corlia’s agent uses them to check Assignment Center for you. It only reads, and your password is stored encrypted.'),
      loginForm,
      h('p', { class: 'how' }, 'If your school signs in through Google or Microsoft, use Calendar link instead.'));
  } else {
    body.append(
      h('p', {}, 'Works at every school. A parent can do it too.'),
      h('ol', { class: 'steps' },
        h('li', {}, 'Open your school’s Blackbaud site and go to Assignment Center.'),
        h('li', {}, 'Click the calendar or “Subscribe” icon and copy the link it shows.'),
        h('li', {}, 'Paste it here and press Connect.')),
      feedForm);
  }
  return card;
}

function status(on, label) {
  return h('span', { class: `status${on ? ' on' : ''}` }, h('i'), label);
}

function disconnectBtn(s, kind, name) {
  return h('button', {
    class: 'btn btn-sm btn-danger', type: 'button',
    onclick: async () => {
      if (!confirm(`Disconnect ${name}? Assignments from it will drop off the list at the next sync.`)) return;
      try {
        const out = await api(`/api/students/${s.id}/connections/${kind}`, { method: 'DELETE' });
        Object.assign(s, out.student);
        toast(`Disconnected ${name}.`);
        renderConnections();
      } catch (err) { toast(err.message, { error: true }); }
    },
  }, 'Disconnect');
}

function sectionHead(title, text) {
  return h('div', { class: 'section-head' }, h('div', { class: 'eyebrow' }, isParent() ? 'Parent' : 'Student'), h('h1', {}, title), text ? h('p', {}, text) : null);
}

// ───────────────────────── family ─────────────────────────
function renderFamily() {
  const host = $('sec-family');
  host.replaceChildren();
  if (STATIC) return STATIC.renderFamily(host, { isParent: isParent(), rerender: renderFamily });

  if (!isParent()) {
    const me = state.students[0];
    const link = me.inviteUrl;
    const copyLink = async () => {
      try { await navigator.clipboard.writeText(link); toast('Invite link copied. Send it to your parent.'); }
      catch { toast('Couldn’t copy. Select the link and copy it by hand.', { error: true }); }
    };
    const shareBtn = navigator.share
      ? h('button', { class: 'btn btn-ink', type: 'button', onclick: () => navigator.share({ title: 'Corlia', text: `See my homework checklist on Corlia:`, url: link }).catch(() => {}) }, 'Share invite')
      : null;
    const smsBody = encodeURIComponent(`See my homework on Corlia: ${link}`);
    host.append(
      sectionHead('Family', 'Invite a parent or guardian. They open the link on their own phone, make an account, and they’re linked to you. They can see your checklist, add assignments and print it.'),
      h('div', { class: 'invite-card' },
        h('div', { class: 'invite-qr' }, h('img', { src: `/api/family/qr.svg?v=${encodeURIComponent(me.familyCode)}`, alt: 'QR code for your invite link', width: 132, height: 132 })),
        h('div', {},
          h('div', { class: 'eyebrow' }, 'Invite a parent'),
          h('h3', {}, 'Scan with their phone camera'),
          h('p', {}, 'Or send them the link. It works for as many parents as you like.'),
          h('div', { class: 'invite-link' }, link),
          h('div', { class: 'invite-actions' },
            shareBtn,
            h('button', { class: shareBtn ? 'btn' : 'btn btn-ink', type: 'button', onclick: copyLink }, icons.copy(), 'Copy link'),
            h('a', { class: 'btn', href: `sms:?&body=${smsBody}` }, 'Text it'),
            h('a', { class: 'btn btn-quiet', href: `mailto:?subject=${encodeURIComponent('My homework on Corlia')}&body=${smsBody}` }, 'Email it')),
          h('div', { class: 'code-line' }, 'Family code: ', h('span', { class: 'mono' }, me.familyCode), ' · ',
            h('button', {
              class: 'linkish', type: 'button',
              onclick: async () => {
                if (!confirm('Make a new invite? The old link and code stop working. Parents already linked stay linked.')) return;
                const out = await api('/api/family/code', { method: 'POST' });
                Object.assign(me, (await api('/api/me')).students[0] || {}, { familyCode: out.familyCode });
                renderFamily();
                toast('New invite ready.');
              },
            }, 'Make a new one')))),
      h('div', { class: 'eyebrow', style: { marginTop: '34px' } }, 'Linked parents'),
      me.parents?.length
        ? h('ul', { class: 'people' }, me.parents.map((p) => h('li', {},
          h('span', {}, h('span', { class: 'avatar' }, p.name[0]?.toUpperCase() || '?'), p.name),
          h('button', {
            class: 'btn btn-sm btn-danger', type: 'button',
            onclick: async () => {
              if (!confirm(`Remove ${p.name}? They’ll lose access to your checklist.`)) return;
              await api('/api/family/unlink', { method: 'POST', body: { parentId: p.id } });
              me.parents = me.parents.filter((x) => x.id !== p.id);
              renderFamily();
              toast('Removed.');
            },
          }, 'Remove'))))
        : h('p', { class: 'muted' }, 'No one yet.'));
    return;
  }

  const input = h('input', { class: 'input', placeholder: 'ABCD-2345', maxlength: 12, autocomplete: 'off', 'aria-label': 'Family code', style: { fontFamily: 'var(--mono)', letterSpacing: '.1em', textTransform: 'uppercase' } });
  const btn = h('button', { class: 'btn btn-ink', type: 'submit' }, 'Link child');
  const form = h('form', { class: 'conn-form' }, input, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value.trim()) { input.focus(); return; }
    btn.disabled = true;
    try {
      const out = await api('/api/family/link', { method: 'POST', body: { code: input.value } });
      if (!state.students.some((x) => x.id === out.student.id)) state.students.push(out.student);
      state.activeId = out.student.id;
      localStorage.setItem('corlia.child', out.student.id);
      state.checklist = null;
      state.firstPaint = true;
      toast(`Linked to ${out.student.name}.`);
      renderChildren();
      location.hash = 'checklist';
      await loadChecklist();
    } catch (err) {
      toast(err.message, { error: true });
      btn.disabled = false;
    }
  });

  host.append(
    sectionHead('Family', 'Open the invite link your child sent you, or type the family code from their Family page. Add one for each child.'),
    h('div', { class: 'code-card' }, h('div', { style: { flex: 1, minWidth: '260px' } }, h('div', { class: 'eyebrow' }, 'Add a child'), form)),
    h('div', { class: 'eyebrow', style: { marginTop: '34px' } }, 'Your children'),
    state.students.length
      ? h('ul', { class: 'people' }, state.students.map((s) => h('li', {},
        h('span', {}, h('span', { class: 'avatar' }, s.name[0]?.toUpperCase() || '?'), s.name, s.grade ? h('span', { class: 'muted' }, ` · Grade ${s.grade}`) : null),
        h('button', {
          class: 'btn btn-sm btn-danger', type: 'button',
          onclick: async () => {
            if (!confirm(`Unlink ${s.name}?`)) return;
            await api('/api/family/unlink', { method: 'POST', body: { studentId: s.id } });
            state.students = state.students.filter((x) => x.id !== s.id);
            if (state.activeId === s.id) { state.activeId = state.students[0]?.id || null; state.checklist = null; }
            renderChildren();
            renderFamily();
            loadChecklist(true);
            toast('Unlinked.');
          },
        }, 'Unlink'))))
      : h('p', { class: 'muted' }, 'No children linked yet.'));
}

// ───────────────────────── account ─────────────────────────
function accountForm(title, fields, button, onSubmit, danger = false) {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: danger ? 'btn btn-danger' : 'btn btn-ink', type: 'submit' }, button);
  const form = h('form', { class: 'account-form', novalidate: true }, ...fields, error, h('div', {}, submit));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    submit.disabled = true;
    try { await onSubmit(Object.fromEntries(new FormData(form)), form); }
    catch (err) { error.textContent = err.message; }
    finally { submit.disabled = false; }
  });
  return h('div', { class: `account-card${danger ? ' danger' : ''}` }, h('div', { class: 'eyebrow' }, title), form);
}
const accField = (label, attrs, hint) => h('label', { class: 'field' }, h('span', {}, label), h('input', { class: 'input', ...attrs }), hint ? h('small', {}, hint) : null);

function renderAccount() {
  const host = $('sec-account');
  host.replaceChildren();
  const me = state.me;
  const student = !isParent();

  const profile = accountForm('Your details', [
    accField('Name', { name: 'name', value: me.name, maxlength: 80, required: true, autocomplete: 'name' }),
    student ? h('div', { class: 'two' },
      accField('Grade', { name: 'grade', value: me.grade || '', maxlength: 12, inputmode: 'numeric' }),
      accField('School', { name: 'school', value: me.school || '', maxlength: 120 })) : null,
    h('p', { class: 'muted small' }, 'Email: ', h('b', {}, me.email)),
  ], 'Save', async (data) => {
    const out = await api('/api/account', { method: 'PATCH', body: data });
    state.me = out.user;
    $('who-name').textContent = out.user.name;
    if (student && state.students[0]) Object.assign(state.students[0], { name: out.user.name, grade: out.user.grade, school: out.user.school });
    toast('Saved.');
  });

  const password = accountForm(me.hasPassword ? 'Change password' : 'Add a password', [
    me.hasPassword ? accField('Current password', { type: 'password', name: 'currentPassword', autocomplete: 'current-password', required: true }) : h('p', { class: 'muted small' }, 'You sign in with Google. Add a password to also sign in with your email.'),
    accField('New password', { type: 'password', name: 'newPassword', autocomplete: 'new-password', minlength: 8, required: true }, 'At least 8 characters. Signs you out on your other devices.'),
  ], me.hasPassword ? 'Change password' : 'Add password', async (data, form) => {
    const out = await api('/api/account/password', { method: 'POST', body: data });
    state.me = out.user;
    form.reset();
    toast('Password updated.');
    renderAccount();
  });

  const del = accountForm('Delete account', [
    h('p', { class: 'small' }, student
      ? 'Deletes your account, your checklist and your saved school connections for good. Linked parents lose access.'
      : 'Deletes your parent account for good. Your children’s accounts and checklists stay as they are.'),
    me.hasPassword
      ? accField('Type your password to confirm', { type: 'password', name: 'password', autocomplete: 'current-password', required: true })
      : accField('Type DELETE to confirm', { name: 'confirm', autocomplete: 'off', required: true }),
  ], 'Delete my account', async (data) => {
    if (!confirm('Delete your Corlia account for good? This can’t be undone.')) return;
    await api('/api/account', { method: 'DELETE', body: data });
    location.href = LOGIN_URL;
  }, true);

  host.append(
    sectionHead('Account', 'Your details, password and privacy.'),
    h('div', { class: 'account-grid' }, profile, password),
    del,
    h('p', { class: 'muted small', style: { marginTop: '28px' } }, 'How Corlia handles your data: ', h('a', { href: '/privacy' }, 'Privacy'), '.'));
}

boot().catch((err) => toast(err.message, { error: true, ms: 8000 }));
