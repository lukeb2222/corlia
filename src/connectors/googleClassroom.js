// Google Classroom connector (read-only). Uses the student's own OAuth grant.
// Docs: https://developers.google.com/classroom/reference/rest
import * as db from '../db.js';
import { fetchClassroomItems, SCOPES } from './classroomApi.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

export const isConfigured = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => `${process.env.BASE_URL || 'http://localhost:3000'}/auth/google/callback`;

export function authUrl(state) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `${AUTH_URL}?${p}`;
}

async function tokenRequest(body) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      ...body,
    }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Google token error: ${json.error_description || json.error || res.status}`);
  return json;
}

export async function exchangeCode(code) {
  const t = await tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() });
  return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Date.now() + t.expires_in * 1000 };
}

async function accessToken(student) {
  const g = student.connections.google;
  if (g.accessToken && g.expiresAt > Date.now() + 60_000) return g.accessToken;
  if (!g.refreshToken) throw new Error('Google Classroom needs to be reconnected');
  const t = await tokenRequest({ refresh_token: g.refreshToken, grant_type: 'refresh_token' });
  g.accessToken = t.access_token;
  g.expiresAt = Date.now() + t.expires_in * 1000;
  db.save();
  return g.accessToken;
}

/** Fetch this student's coursework as normalized items. */
export async function fetchItems(student, opts) {
  return fetchClassroomItems(await accessToken(student), opts);
}
