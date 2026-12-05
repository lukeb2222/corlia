// Small shared helpers. Everything is built with DOM nodes (never innerHTML with data).

export function h(tag, attrs = {}, ...children) {
  const el = document.createElementNS(
    ['svg', 'path', 'circle', 'rect', 'line', 'polyline'].includes(tag) ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml',
    tag,
  );
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'style' && typeof v === 'object') {
      for (const [prop, val] of Object.entries(v)) {
        if (prop.startsWith('--')) el.style.setProperty(prop, String(val));
        else el.style[prop] = val;
      }
    }
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && !(el instanceof SVGElement) && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export async function api(path, { method = 'GET', body } = {}) {
  // The static (GitHub Pages) edition answers these calls in the browser.
  if (window.CORLIA_STATIC) return window.CORLIA_STATIC.api(path, { method, body });
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && !path.startsWith('/api/login')) {
    location.href = '/login';
    throw new Error('Please sign in again');
  }
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status})`);
  return data;
}

export function toast(message, { error = false, ms = 3800 } = {}) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const t = h('div', { class: `toast${error ? ' err' : ''}`, role: error ? 'alert' : 'status' }, h('span', { class: 'dot' }), h('span', {}, message));
  host.append(t);
  setTimeout(() => {
    t.classList.add('out');
    t.addEventListener('animationend', () => t.remove(), { once: true });
  }, ms);
}

export const icons = {
  plus: () => svgIcon('M8 3v10M3 8h10'),
  sync: () => svgIcon('M13.5 6.5A5.5 5.5 0 0 0 3.2 5M2.5 9.5A5.5 5.5 0 0 0 12.8 11M3 2v3h3M13 14v-3h-3', 'spin-icon'),
  print: () => svgIcon('M4.5 6V2.5h7V6M4.5 11.5h-2v-5h11v5h-2M4.5 9.5h7v4h-7z'),
  link: () => svgIcon('M9.5 2.5h4v4M13.5 2.5 7.5 8.5M11.5 9.5v4h-9v-9h4'),
  copy: () => svgIcon('M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3'),
  trash: () => svgIcon('M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.7 9h6.6l.7-9'),
  edit: () => svgIcon('M10 3l3 3-7.5 7.5H2.5v-3z'),
  out: () => svgIcon('M6 13.5H2.5v-11H6M10.5 11l3-3-3-3M13.5 8H6'),
};

function svgIcon(d, cls) {
  const s = h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', class: cls || null });
  s.append(h('path', { d, stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  return s;
}

/** Animate a segmented control's thumb under the pressed button. */
export function syncThumb(seg) {
  const thumb = seg.querySelector('.thumb');
  const on = seg.querySelector('[aria-pressed="true"]');
  if (!thumb || !on) return;
  thumb.style.width = `${on.offsetWidth}px`;
  thumb.style.transform = `translateX(${on.offsetLeft}px)`;
}

export function openDialog(dlg) {
  dlg.classList.remove('closing');
  dlg.showModal();
}
export function closeDialog(dlg) {
  if (!dlg.open) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return dlg.close();
  dlg.classList.add('closing');
  dlg.addEventListener('animationend', () => { dlg.classList.remove('closing'); dlg.close(); }, { once: true });
}
