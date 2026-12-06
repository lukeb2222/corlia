// Minimal iCalendar (RFC 5545) VEVENT parser — enough for LMS assignment feeds
// such as Blackbaud's Student Assignment Center "subscribe" link.
import { defaultTz, validTz, zonedTime } from '../tz.js';

function unfold(text) {
  return String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '');
}

function unescapeText(v) {
  return v.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

/** Parse an iCal date/date-time into { iso, allDay }, reading floating times in `tz`. */
export function parseIcalDate(value, params = {}, tz = defaultTz()) {
  const v = value.trim();
  const isDateOnly = params.VALUE === 'DATE' || /^\d{8}$/.test(v);
  if (isDateOnly) {
    // All-day due dates: treat as the end of that day where the family lives.
    return { iso: zonedTime(+v.slice(0, 4), +v.slice(4, 6), +v.slice(6, 8), 23, 59, 0, tz).toISOString(), allDay: true };
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if (!m) return null;
  const [, Y, Mo, D, H, Mi, S = '00', Z] = m;
  if (Z) return { iso: new Date(Date.UTC(+Y, +Mo - 1, +D, +H, +Mi, +S)).toISOString(), allDay: false };
  const zone = params.TZID && validTz(params.TZID.replace(/^"|"$/g, '')) ? params.TZID.replace(/^"|"$/g, '') : tz;
  return { iso: zonedTime(+Y, +Mo, +D, +H, +Mi, +S, zone).toISOString(), allDay: false };
}

export function parseIcal(text, { tz = defaultTz() } = {}) {
  const lines = unfold(text).split('\n');
  const events = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT') { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const [name, ...paramParts] = line.slice(0, colon).split(';');
    const params = Object.fromEntries(paramParts.map((p) => p.split('=')).map(([k, val]) => [k.toUpperCase(), val]));
    const value = line.slice(colon + 1);
    const key = name.toUpperCase();
    if (key === 'DTSTART' || key === 'DTEND' || key === 'DUE') cur[key] = parseIcalDate(value, params, tz);
    else cur[key] = unescapeText(value);
  }
  return events;
}
