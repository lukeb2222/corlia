// Blackbaud connector. Two ways in, use either or both:
//
//  1. Assignment Center iCal feed (recommended, works for any student):
//     In Blackbaud (myschoolapp) → Assignment Center → "Subscribe" / calendar feed,
//     copy the link and paste it into Corlia's Connections page.
//
//  2. SKY API (School API) via OAuth, signed in as the student or parent.
//     Needs a SKY developer app + subscription key. Blackbaud only lets the
//     student (or their parent) read a student's assignments, which is exactly
//     who signs in here. Field names vary between School API versions, so
//     mapping below is defensive; the endpoint path is configurable.
import * as db from '../db.js';
import { parseIcal } from './ical.js';

// ---------------- iCal feed ----------------

/** Reject feed URLs that could point the server at internal hosts (SSRF). */
export function validateFeedUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim().replace(/^webcal:\/\//i, 'https://'));
  } catch {
    throw new Error('That does not look like a valid feed link');
  }
  if (url.protocol !== 'https:') throw new Error('Feed link must use https');
  const host = url.hostname.toLowerCase();
  const looksInternal =
    host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || !host.includes('.');
  if (looksInternal) throw new Error('Feed link must be a public Blackbaud address');
  const allow = (process.env.BLACKBAUD_FEED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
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

export async function fetchIcalItems(feedUrl) {
  const url = validateFeedUrl(feedUrl);
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Blackbaud feed returned ${res.status}`);
  const text = await res.text();
  if (text.length > 5_000_000) throw new Error('Blackbaud feed is unexpectedly large');
  return icalToItems(text);
}

export function icalToItems(text) {
  return parseIcal(text).map((ev) => {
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

// ---------------- SKY API ----------------

const SKY_AUTH = 'https://app.blackbaud.com/oauth/authorize';
const SKY_TOKEN = 'https://oauth2.sky.blackbaud.com/token';
const SKY_API = 'https://api.sky.blackbaud.com';

export const skyConfigured = () =>
  Boolean(process.env.BLACKBAUD_CLIENT_ID && process.env.BLACKBAUD_CLIENT_SECRET && process.env.BLACKBAUD_SUBSCRIPTION_KEY);
const skyRedirect = () => `${process.env.BASE_URL || 'http://localhost:3000'}/auth/blackbaud/callback`;

export function skyAuthUrl(state) {
  const p = new URLSearchParams({
    client_id: process.env.BLACKBAUD_CLIENT_ID,
    response_type: 'code',
    redirect_uri: skyRedirect(),
    state,
  });
  return `${SKY_AUTH}?${p}`;
}

async function skyToken(body) {
  const basic = Buffer.from(`${process.env.BLACKBAUD_CLIENT_ID}:${process.env.BLACKBAUD_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(SKY_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}` },
    body: new URLSearchParams(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Blackbaud token error: ${json.error_description || json.error || res.status}`);
  return json;
}

export async function skyExchangeCode(code) {
  const t = await skyToken({ grant_type: 'authorization_code', code, redirect_uri: skyRedirect() });
  return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 };
}

async function skyAccess(student) {
  const s = student.connections.blackbaud.sky;
  if (s.accessToken && s.expiresAt > Date.now() + 60_000) return s.accessToken;
  if (!s.refreshToken) throw new Error('Blackbaud SKY API needs to be reconnected');
  const t = await skyToken({ grant_type: 'refresh_token', refresh_token: s.refreshToken });
  Object.assign(s, { accessToken: t.access_token, refreshToken: t.refresh_token || s.refreshToken, expiresAt: Date.now() + t.expires_in * 1000 });
  db.save();
  return s.accessToken;
}

const pick = (o, ...keys) => keys.map((k) => o?.[k]).find((v) => v !== undefined && v !== null && v !== '');
const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

export async function fetchSkyItems(student, { sinceDays = 21, aheadDays = 60 } = {}) {
  const bb = student.connections.blackbaud;
  if (!bb.skyUserId) throw new Error('Add your Blackbaud user ID on the Connections page');
  const token = await skyAccess(student);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const path = (process.env.BLACKBAUD_ASSIGNMENTS_PATH || '/school/v1/academics/{student_id}/assignments')
    .replace('{student_id}', encodeURIComponent(bb.skyUserId));
  const q = new URLSearchParams({
    start_date: fmt(new Date(Date.now() - sinceDays * 864e5)),
    end_date: fmt(new Date(Date.now() + aheadDays * 864e5)),
  });
  const res = await fetch(`${SKY_API}${path}?${q}`, {
    headers: { Authorization: `Bearer ${token}`, 'Bb-Api-Subscription-Key': process.env.BLACKBAUD_SUBSCRIPTION_KEY },
  });
  if (!res.ok) throw new Error(`Blackbaud SKY API ${res.status}`);
  const json = await res.json();
  const rows = Array.isArray(json) ? json : json.value || json.assignments || [];
  return rows.map((r) => {
    const status = String(pick(r, 'assignment_status', 'status') ?? '').toLowerCase();
    const due = pick(r, 'due_date', 'date_due', 'due');
    return {
      source: 'blackbaud',
      externalId: `sky:${pick(r, 'assignment_index_id', 'assignment_id', 'id')}`,
      title: stripHtml(pick(r, 'short_description', 'title', 'name', 'description')) || 'Untitled assignment',
      course: pick(r, 'section_name', 'group_name', 'class_name', 'course_title') || 'Blackbaud',
      description: stripHtml(pick(r, 'long_description', 'description')).slice(0, 4000),
      dueAt: due ? new Date(due).toISOString() : null,
      url: pick(r, 'url', 'link') || null,
      doneAtSource: ['completed', 'graded', 'turned in', 'submitted'].includes(status),
      late: false,
      points: pick(r, 'max_points', 'points') ?? null,
    };
  });
}
