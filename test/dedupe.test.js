import test from 'node:test';
import assert from 'node:assert/strict';

const { matchScore, AUTO_MERGE, isPointer } = await import('../src/dedupe.js');
const { mergeItems, splitCanonical, detachFeed } = await import('../src/merge.js');
const { parseUsDateTime, zonedTime, dayKey } = await import('../src/tz.js');

const TZ = 'America/Los_Angeles';
let n = 0;
const newId = () => `a${++n}`;
const day = (h) => zonedTime(2026, 12, 9, h, 0, 0, TZ).toISOString();

test('"Check GC" placeholder matches the real Classroom assignment', () => {
  const bb = { title: 'Check GC', course: 'Math 6 - A', dueAt: day(23) };
  const gc = { title: 'pp. 97-103', course: '6th Grade Math', dueAt: day(8) };
  assert.ok(matchScore(bb, gc, { tz: TZ }) >= AUTO_MERGE);
  assert.equal(matchScore({ title: 'Homework', course: 'Math 6', dueAt: day(23) }, { title: 'Read ch 4', course: 'English 6', dueAt: day(23) }, { tz: TZ }), 0);
  assert.equal(isPointer({ title: 'Research on Google Earth' }), false);
});

test('time-zone parsing', () => {
  assert.equal(parseUsDateTime('12/5/2026 11:59 PM', TZ), '2026-12-06T07:59:00.000Z');
  assert.equal(dayKey(parseUsDateTime('12/5/2026', TZ), TZ), '2026-12-05');
});

test('merge, first-import pre-check, consolidation and split', async () => {
  const all = [];
  const past = zonedTime(2026, 11, 1, 23, 59, 0, TZ).toISOString();
  const bbItems = [
    { source: 'blackbaud', feed: 'blackbaud', externalId: 'b1', title: 'Check GC', course: 'Math 6 - A', dueAt: day(23) },
    { source: 'blackbaud', feed: 'blackbaud', externalId: 'b0', title: 'Old essay', course: 'English 6', dueAt: past },
  ];
  const r1 = await mergeItems(all, 's', bbItems, ['blackbaud'], { newId, tz: TZ, initialFeeds: ['blackbaud'] });
  assert.equal(all.length, 2);
  assert.equal(all.find((a) => a.title === 'Old essay').done, true);
  assert.notEqual(all.find((a) => a.title === 'Check GC').done, true);
  assert.ok(r1.preChecked >= 1 || r1.preChecked === undefined);

  const gcItems = [{ source: 'google', feed: 'google', externalId: 'g1', title: 'pp. 97-103', course: '6th Grade Math', dueAt: day(8) }];
  await mergeItems(all, 's', [...gcItems], ['google'], { newId, tz: TZ });
  assert.equal(all.length, 2, 'placeholder merged into the Classroom item');
  const math = all.find((a) => a.sources.length === 2);
  assert.ok(math);

  const made = splitCanonical(all, math, { newId });
  assert.equal(made.length, 1);
  assert.equal(all.length, 3);
  await mergeItems(all, 's', [...bbItems.slice(0, 1)], ['blackbaud'], { newId, tz: TZ });
  await mergeItems(all, 's', [...gcItems], ['google'], { newId, tz: TZ });
  assert.equal(all.length, 3, 'split items stay apart');
});

test('Blackbaud sign-in and calendar link merge; a disconnected feed hands over its check marks', async () => {
  const all = [];
  const ical = [
    { source: 'blackbaud', feed: 'blackbaud-ical', externalId: 'ical:1', title: 'Vocab quiz study', course: 'Spanish 6', dueAt: day(23) },
    { source: 'blackbaud', feed: 'blackbaud-ical', externalId: 'ical:2', title: 'Read pp. 40-52', course: 'History 6', dueAt: day(23) },
  ];
  await mergeItems(all, 's', ical, ['blackbaud-ical'], { newId, tz: TZ });
  all[0].done = true; all[0].doneBy = 'student';
  const login = [{ source: 'blackbaud', feed: 'blackbaud-login', externalId: 'bbl:1', title: 'Vocab quiz study', course: 'Spanish 6 - B', dueAt: day(23) }];
  await mergeItems(all, 's', [...ical, ...login], ['blackbaud-ical', 'blackbaud-login'], { newId, tz: TZ });
  assert.equal(all.length, 2, 'same assignment from both Blackbaud feeds is one item');

  // Switch to sign-in only.
  detachFeed(all, 's', 'blackbaud-ical');
  await mergeItems(all, 's', login, ['blackbaud-login'], { newId, tz: TZ });
  const live = all.filter((a) => !a.archived);
  assert.equal(live.length, 1);
  assert.equal(live[0].done, true, 'check mark kept');
  assert.ok(live[0].sources.every((s) => s.feed === 'blackbaud-login'));
});

test('Blackbaud calendar text: HTML cleaned, class from the title, all-day date not shifted', async () => {
  const { icalToItems } = await import('../src/connectors/blackbaudFeed.js');
  const ics = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:x1', 'CATEGORIES:podium', 'DTSTART;VALUE=DATE:20261203', 'DTEND;VALUE=DATE:20261204',
    'SUMMARY:Class VI Math - VI-L Adv Math: check GC for all assignments &amp; due dates&#160;', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const [it] = icalToItems(ics, { tz: 'America/Los_Angeles' });
  assert.equal(it.course, 'Class VI Math - VI-L Adv Math');
  assert.equal(it.title, 'check GC for all assignments & due dates');
  assert.equal(dayKey(it.dueAt, 'America/Los_Angeles'), '2026-12-03');
});

test('the same entry posted twice in one feed shows once', async () => {
  const all = [];
  const items = [
    { source: 'blackbaud', feed: 'blackbaud-ical', externalId: 'ical:a', title: 'Read "Gentle Ben" pp. 65-94.', course: 'English', dueAt: day(23) },
    { source: 'blackbaud', feed: 'blackbaud-ical', externalId: 'ical:b', title: 'Read "Gentle Ben" pp. 65-94.', course: 'English', dueAt: day(22) },
    { source: 'blackbaud', feed: 'blackbaud-ical', externalId: 'ical:c', title: 'Read "Gentle Ben" pp. 95-118.', course: 'English', dueAt: day(23) },
  ];
  await mergeItems(all, 's', items, ['blackbaud-ical'], { newId, tz: TZ });
  await mergeItems(all, 's', items, ['blackbaud-ical'], { newId, tz: TZ });
  assert.equal(all.filter((a) => !a.archived).length, 2);
});
