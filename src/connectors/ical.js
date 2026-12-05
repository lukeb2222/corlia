// Minimal iCalendar (RFC 5545) VEVENT parser — enough for LMS assignment feeds
// such as Blackbaud's Student Assignment Center "subscribe" link.

function unfold(text) {
  return String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '');
}

function unescapeText(v) {
  return v.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

/** Parse an iCal date/date-time into { iso, allDay }. */
export function parseIcalDate(value, params = {}) {
  const v = value.trim();
  const isDateOnly = params.VALUE === 'DATE' || /^\d{8}$/.test(v);
  if (isDateOnly) {
    const y = v.slice(0, 4), m = v.slice(4, 6), d = v.slice(6, 8);
    // All-day due dates: treat as end of that day, local time.
    return { iso: new Date(`${y}-${m}-${d}T23:59:00`).toISOString(), allDay: true };
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if (!m) return null;
  const [, Y, Mo, D, H, Mi, S = '00', Z] = m;
  const local = `${Y}-${Mo}-${D}T${H}:${Mi}:${S}`;
  // Floating or TZID times are interpreted in the server's local zone (set TZ to the school's zone).
  return { iso: new Date(Z ? `${local}Z` : local).toISOString(), allDay: false };
}

export function parseIcal(text) {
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
    if (key === 'DTSTART' || key === 'DTEND' || key === 'DUE') cur[key] = parseIcalDate(value, params);
    else cur[key] = unescapeText(value);
  }
  return events;
}
