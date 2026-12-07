import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CORLIA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'corlia-test-'));
process.env.GOOGLE_CLIENT_ID = 'x'; process.env.GOOGLE_CLIENT_SECRET = 'y';
delete process.env.ANTHROPIC_API_KEY;

const { titleSimilarity, matchScore, AUTO_MERGE } = await import('../src/dedupe.js');
const { parseIcal } = await import('../src/connectors/ical.js');
const { icalToItems, validateFeedUrl } = await import('../src/connectors/blackbaud.js');
const { buildChecklist } = await import('../src/checklist.js');
const db = await import('../src/db.js');
const { syncStudent } = await import('../src/agent.js');
const { renderChecklistPdf } = await import('../src/pdf.js');
const { installFakeFetch, blackbaudIcs } = await import('./fixtures.js');

test('different numbered work never matches', () => {
  assert.equal(titleSimilarity('Problem Set 11 (Limits)', 'Problem Set 12 (Derivatives)'), 0);
  assert.equal(titleSimilarity('Read Chapter 5', 'Read Chapter 6'), 0);
});

test('reworded duplicates score above auto-merge', () => {
  const due = new Date().toISOString();
  const pairs = [
    [['Lab Report: Enzyme Activity', 'AP Biology – Period 2'], ['Enzyme Lab Write-Up', 'AP Bio (2)']],
    [['Problem Set 12 (Derivatives)', 'AP Calculus AB'], ['PS 12 – derivatives', 'Calculus AB']],
    [['Gatsby Essay – Final Draft', 'English 11 Honors'], ['The Great Gatsby essay (final)', 'English 11H']],
  ];
  for (const [[t1, c1], [t2, c2]] of pairs) {
    const s = matchScore({ title: t1, course: c1, dueAt: due }, { title: t2, course: c2, dueAt: due });
    assert.ok(s >= AUTO_MERGE, `${t1} vs ${t2} scored ${s}`);
  }
});

test('same title on far-apart dates is not a match', () => {
  const a = { title: 'Weekly Reading Log', course: 'English', dueAt: new Date().toISOString() };
  const b = { ...a, dueAt: new Date(Date.now() + 7 * 864e5).toISOString() };
  assert.equal(matchScore(a, b), 0);
});

test('iCal parsing handles folding, escapes, all-day dates', () => {
  const ev = parseIcal('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY:Long title that\r\n  continues\r\nDESCRIPTION:a\\, b\\nc\r\nDTSTART;VALUE=DATE:20261210\r\nEND:VEVENT\r\nEND:VCALENDAR');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].SUMMARY, 'Long title that continues');
  assert.equal(ev[0].DESCRIPTION, 'a, b\nc');
  assert.equal(new Date(ev[0].DTSTART.iso).getDate(), 10);
  const items = icalToItems(blackbaudIcs());
  assert.equal(items.length, 7);
  assert.equal(items[0].course, 'AP Bio (2)');
  assert.equal(items[0].title, 'Enzyme Lab Write-Up');
});

test('feed URL validation blocks internal hosts', () => {
  assert.throws(() => validateFeedUrl('http://example.com/feed'), /https/);
  assert.throws(() => validateFeedUrl('https://localhost/feed'));
  assert.throws(() => validateFeedUrl('https://169.254.169.254/latest'));
  assert.throws(() => validateFeedUrl('https://intranet/feed'));
  assert.equal(validateFeedUrl('webcal://school.myschoolapp.com/podium/feed/iCal.aspx?z=abc'), 'https://school.myschoolapp.com/podium/feed/iCal.aspx?z=abc');
});

test('agent merges cross-platform duplicates and keeps distinct work', async () => {
  const restore = installFakeFetch();
  try {
    db.load();
    const student = { id: 'stu_t', role: 'student', name: 'Test Student', connections: {
      google: { accessToken: 'tok', refreshToken: 'r', expiresAt: Date.now() + 3600e3 },
      blackbaud: { icalUrl: 'https://school.myschoolapp.example.com/feed.ics' },
    } };
    db.users().push(student);
    const s1 = await syncStudent(student);
    assert.deepEqual(s1.errors, []);
    assert.equal(s1.fetched, 13);
    assert.equal(s1.autoMerged, 4, JSON.stringify(s1));
    const list = db.assignmentsFor('stu_t').filter((a) => !a.archived);
    assert.equal(list.length, 9);
    const titles = list.map((a) => a.title).sort();
    assert.ok(titles.includes('Read Act II'));
    assert.ok(titles.includes('Bring signed permission slip'));
    const lab = list.find((a) => a.title === 'Lab Report: Enzyme Activity');
    assert.deepEqual(lab.sources.map((s) => s.source).sort(), ['blackbaud', 'google']);
    const museum = list.find((a) => a.title === 'Museum Reflection');
    assert.equal(museum.doneAtSource, true);

    // A second sync must not create anything new.
    const s2 = await syncStudent(student);
    assert.equal(s2.created, 0);
    assert.equal(db.assignmentsFor('stu_t').filter((a) => !a.archived).length, 9);

    // First connection: work already past due starts checked off (no backlog to tick through).
    assert.ok(s1.preChecked >= 1, JSON.stringify(s1));
    const ps11 = list.find((a) => a.title === 'Problem Set 11 (Limits)');
    assert.equal(ps11.done, true);
    assert.equal(ps11.doneBy, 'import');
    const cl = buildChecklist(db.assignmentsFor('stu_t'), { range: 'week' });
    assert.equal(cl.stats.mergedDuplicates, 3); // PS11 was checked off on import, so it isn’t shown
    assert.ok(!cl.groups.some((g) => g.label === 'Overdue'));
    assert.ok(cl.groups.some((g) => g.label === 'Recently finished'));
    assert.equal(cl.stats.overdue, 0);
    // Upcoming work is untouched.
    assert.equal(list.find((a) => a.title === 'Read Act II').done, null);

    // A typed-in entry merges with the real one when it later appears.
    const manual = { id: 'hw_manual', studentId: 'stu_t', title: 'Chem ch 9 worksheet', course: 'Chemistry Honors', description: '',
      dueAt: new Date(Date.now() + 4 * 864e5).toISOString(), sources: [], done: true, manual: true, addedByRole: 'student', archived: false, mergeNotes: [] };
    const restore2 = installFakeFetch();
    // remove the existing chem worksheet so it arrives as "new" again
    const all = db.load().assignments;
    const chem = all.find((a) => a.studentId === 'stu_t' && a.title === 'Chem Ch. 9 Worksheet');
    all.splice(all.indexOf(chem), 1);
    manual.dueAt = chem.dueAt;
    all.push(manual);
    await syncStudent(student);
    restore2();
    const merged = db.assignmentById('hw_manual');
    assert.equal(merged.manual, false);
    assert.equal(merged.sources[0].source, 'blackbaud');
    assert.equal(merged.done, true, 'keeps the checkmark the student made');
    assert.equal(db.assignmentsFor('stu_t').filter((a) => !a.archived).length, 9);

    // PDF renders for both audiences
    for (const audience of ['student', 'parent']) {
      const doc = renderChecklistPdf({ student: { name: 'Test Student', grade: '11', school: 'Example School' }, checklist: cl, audience });
      const chunks = [];
      await new Promise((res) => { doc.on('data', (c) => chunks.push(c)); doc.on('end', res); });
      const buf = Buffer.concat(chunks);
      assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
      assert.ok(buf.length > 10_000);
    }
  } finally { restore(); }
});

test('items deleted upstream are archived; failed feeds leave items alone', async () => {
  const student = db.userById('stu_t');
  const restore = installFakeFetch({ ics: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR' });
  try {
    await syncStudent(student);
    const live = db.assignmentsFor('stu_t').filter((a) => !a.archived);
    // Blackbaud-only items gone (permission slip, Act II); merged ones remain via Google.
    assert.ok(!live.some((a) => a.title === 'Read Act II'));
    assert.ok(live.some((a) => a.title === 'Lab Report: Enzyme Activity'));
  } finally { restore(); }

  const before = db.assignmentsFor('stu_t').filter((a) => !a.archived).length;
  const restore2 = installFakeFetch();
  const real = globalThis.fetch;
  globalThis.fetch = async (u, i) => (String(u).includes('classroom') ? new Response('{}', { status: 503 }) : real(u, i));
  try {
    const s = await syncStudent(student);
    assert.equal(s.errors.length, 1);
    assert.equal(s.errors[0].feed, 'google');
    const after = db.assignmentsFor('stu_t').filter((a) => !a.archived);
    assert.ok(after.length >= before, 'a failed Google sync must not archive Google items');
    assert.ok(after.some((a) => a.title === 'Problem Set 12 (Derivatives)'));
  } finally { restore2(); }
});

test('ambiguous pairs go to Claude; low confidence stays separate', async () => {
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const calls = [];
  const due = new Date(Date.now() + 3 * 864e5); due.setHours(8, 0, 0, 0);
  const g = { courses: [{ id: 'k1', name: 'Physics' }], work: { k1: [
    { id: 'q1', title: 'Momentum worksheet', dueDate: { year: due.getUTCFullYear(), month: due.getUTCMonth() + 1, day: due.getUTCDate() }, dueTime: { hours: due.getUTCHours(), minutes: due.getUTCMinutes() } },
    { id: 'q2', title: 'Energy unit review', dueDate: { year: due.getUTCFullYear(), month: due.getUTCMonth() + 1, day: due.getUTCDate() }, dueTime: { hours: due.getUTCHours(), minutes: due.getUTCMinutes() } },
  ] }, subs: {} };
  const ts = due.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const icsText = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:z1\r\nDTSTART:${ts}\r\nSUMMARY:Physics: Conservation of momentum practice sheet\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:z2\r\nDTSTART:${ts}\r\nSUMMARY:Physics: Energy review packet\r\nEND:VEVENT\r\nEND:VCALENDAR`;
  const restore = installFakeFetch({ g, ics: icsText, onAnthropic: async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const pairs = [...body.messages[0].content.matchAll(/"pair_id": "(p\d+)"/g)].map((m) => m[1]);
    const decisions = pairs.map((id, i) => ({ pair_id: id, same_assignment: true, confidence: i === 0 ? 'high' : 'low', reason: i === 0 ? 'Same worksheet' : 'Unsure' }));
    return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify({ decisions }) }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  try {
    const student = { id: 'stu_ai', role: 'student', name: 'AI Student', connections: {
      google: { accessToken: 'tok', refreshToken: 'r', expiresAt: Date.now() + 3600e3 },
      blackbaud: { icalUrl: 'https://school.myschoolapp.example.com/feed.ics' } } };
    db.users().push(student);
    const s = await syncStudent(student);
    assert.equal(calls.length, 1, 'one batched Claude call');
    assert.equal(calls[0].model, 'claude-opus-5-5');
    assert.equal(calls[0].output_config.format.type, 'json_schema');
    assert.equal(calls[0].fallbacks, 'default');
    assert.equal(s.aiAsked, 2);
    assert.equal(s.aiMerged, 1);
    assert.equal(s.aiSeparate, 1);
    assert.equal(db.assignmentsFor('stu_ai').length, 3);
  } finally { restore(); delete process.env.ANTHROPIC_API_KEY; }
});

test('real-world calendar quirks: byte-order mark, bare CR line ends, all-day dates', async () => {
  const { checkIcalText, icalToItems } = await import('../src/connectors/blackbaudFeed.js');
  const text = '﻿BEGIN:VCALENDAR\rVERSION:2.0\rBEGIN:VEVENT\rUID:a1\rDTSTART;VALUE=DATE:20261207\rSUMMARY:Math 6 - A: Worksheet 4.2\rEND:VEVENT\rEND:VCALENDAR\r';
  assert.doesNotThrow(() => checkIcalText(text, 'text/calendar; charset=utf-8'));
  const items = icalToItems(text);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Math 6 - A: Worksheet 4.2'.split(': ')[1]);
  assert.throws(() => checkIcalText('<!DOCTYPE html><html></html>', 'text/html'), /web page/);
});
