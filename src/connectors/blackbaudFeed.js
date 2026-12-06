// Blackbaud Assignment Center calendar feed: URL checks and parsing.
// No server dependencies (shared with the static edition).
import { parseIcal } from './ical.js';

/** Reject feed URLs that could point the server at internal hosts (SSRF). */
export function validateFeedUrl(raw) {
  let url;
  try {
    let text = String(raw ?? '').trim().replace(/^webcals?:\/\//i, 'https://');
    if (text && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
    url = new URL(text);
  } catch {
    throw new Error('That does not look like a valid feed link');
  }
  if (url.protocol !== 'https:') throw new Error('Feed link must use https');
  const host = url.hostname.toLowerCase();
  const looksInternal =
    host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || !host.includes('.');
  if (looksInternal) throw new Error('Feed link must be a public Blackbaud address');
  const allow = ((typeof process !== 'undefined' && process.env?.BLACKBAUD_FEED_HOSTS) || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allow.length && !allow.some((a) => host === a || host.endsWith(`.${a}`))) {
    throw new Error(`Feed host ${host} is not in BLACKBAUD_FEED_HOSTS`);
  }
  return url.toString();
}

function splitCourse(summary, ev) {
  if (ev.CATEGORIES) return { course: ev.CATEGORIES.split(',')[0].trim(), title: summary };
  // Feeds commonly prefix the class: "AP Biology - 2: Read Chapter 5"
  const m = summary.match(/^(.{2,60}?):\s+(.+)$/);
  if (m) return { course: m[1].trim(), title: m[2].trim() };
  return { course: ev.LOCATION || 'Blackbaud', title: summary };
}

/** Throws a clear message when a "feed" link actually returned a web page or something else. */
export function checkIcalText(text, contentType = '') {
  if (!String(text).replace(/^\uFEFF/, '').trim()) {
    throw new Error('Blackbaud sent back an empty calendar. That usually means the link has expired or isn’t your Assignment Center feed. Get a fresh link from the calendar or “Subscribe” icon in Assignment Center, or use the Sign in tab instead.');
  }
  const head = String(text).replace(/^\uFEFF/, '').slice(0, 4000).trimStart();
  if (/(^|\n)\s*BEGIN:VCALENDAR/i.test(head) || /BEGIN:VEVENT/i.test(String(text))) return;
  if (/text\/calendar/i.test(contentType) && !/^</.test(head)) return;
  if (/^</.test(head) || /html/i.test(contentType)) {
    throw new Error('That link opens a Blackbaud web page, not the calendar feed. In Assignment Center, click the calendar or “Subscribe” icon and copy the link it gives you (it usually starts with webcal:// and contains “iCal”). Or use the Sign in tab instead.');
  }
  throw new Error('That link didn’t return a calendar. Copy the calendar feed link from Assignment Center, or use the Sign in tab instead.');
}

export function icalToItems(text, { tz } = {}) {
  return parseIcal(text, { tz }).map((ev) => {
    const { course, title } = splitCourse(ev.SUMMARY || 'Untitled assignment', ev);
    const when = ev.DUE || ev.DTEND || ev.DTSTART;
    return {
      source: 'blackbaud',
      externalId: `ical:${ev.UID || `${title}|${when?.iso}`}`,
      title,
      course,
      description: (ev.DESCRIPTION || '').slice(0, 4000),
      dueAt: when?.iso || null,
      url: ev.URL || null,
      doneAtSource: /COMPLETED/i.test(ev.STATUS || ''),
      late: false,
      points: null,
    };
  });
}
