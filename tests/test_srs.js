'use strict';
const assert = require('node:assert/strict');
const { SRS } = require('../js/srs.js');
const day = '2026-12-01';
const rec = (s, rating, date = day, extra = {}) => SRS.record(s, { rating, date, word: extra.word || 'retain', ...extra });
let tests = 0;
function test(name, fn) { fn(); tests++; console.log('✓ ' + name); }

test('FSRS-6 preview provides 4 monotonic intervals with deterministic anti-clump fuzz', () => {
  const s0 = SRS.init(day);
  const p = SRS.preview(s0, day, 0.9, 'remnant');
  assert.equal(p.again.days, 1);
  assert.ok(p.hard.days >= 1 && p.hard.days <= p.good.days);
  assert.ok(p.good.days >= 2 && p.good.days <= 4);
  assert.ok(p.easy.days > p.good.days);
  // Deterministic across repeated calls
  assert.deepEqual(SRS.preview(s0, day, 0.9, 'remnant'), p);
  // 15 words learned on the same day spread across multiple return days (no herd clumping!)
  const dueDates = new Set(Array.from({ length: 15 }, (_, i) => SRS.preview(s0, day, 0.9, 'word_' + i).good.due));
  assert.ok(dueDates.size >= 2, 'Expected anti-clump fuzz to spread cohort across days');
});

test('unified FSRS-6 stability expands rapidly on Good/Easy and shrinks on Again', () => {
  let s = rec(SRS.init(day), 'good', day);
  const d1 = SRS.diffDays(day, s.due);
  assert.ok(d1 >= 2 && d1 <= 4);
  const s1 = SRS.stability(s);
  s = rec(s, 'good', s.due);
  const d2 = SRS.diffDays(s.lastScored, s.due);
  assert.ok(d2 > d1 && d2 >= 10, 'Second Good review should expand interval past 10 days, got ' + d2);
  assert.ok(SRS.stability(s) > s1 * 3);
  const stableBefore = SRS.stability(s);
  s = rec(s, 'again', s.due);
  assert.ok(SRS.stability(s) < stableBefore);
  assert.equal(SRS.diffDays(s.lastScored, s.due), 1);
  assert.equal(s.lapses, 1);
});

test('progressive retrieval ladder upgrades with stability and steps down for leeches', () => {
  let s = SRS.init(day);
  assert.equal(SRS.ladderStage(s), 'new');
  s = rec(s, 'good', day);
  assert.equal(SRS.ladderStage(s), 'recall'); // S ~ 2.3d < 6d
  s = rec(s, 'good', s.due);
  assert.equal(SRS.ladderStage(s), 'cloze'); // S ~ 13.8d (6..21d)
  s = rec(s, 'good', s.due);
  assert.equal(SRS.ladderStage(s), 'dictation'); // S ~ 57d >= 21d
  assert.equal(SRS.isMastered(s), true);
  // Repeated lapses trigger leech detection and step back down to gentle recall scaffolding
  let curDate = s.due;
  for (let i = 0; i < 3; i++) {
    s = rec(s, 'again', curDate);
    curDate = SRS.addDays(curDate, 1);
  }
  assert.equal(SRS.isLeech(s), true);
  assert.equal(SRS.ladderStage(s), 'recall');
  assert.equal(SRS.isMastered(s), false);
});

test('legacy v1 and v2 fragmented 3-skill records migrate cleanly without losing progress or custom metadata', () => {
  const v1 = { stage: 4, due: '2026-12-10', last: '2026-11-26', reps: 12, lapses: 2, qn: 17, added: '2026-10-01', custom: { kept: true } };
  const m1 = SRS.normalize(v1, day);
  assert.equal(m1.version, 3);
  assert.equal(m1.due, '2026-12-10');
  assert.ok(SRS.stability(m1) >= 20);
  assert.deepEqual(m1.custom, v1.custom);
  assert.deepEqual(SRS.normalize(JSON.parse(JSON.stringify(m1)), day), m1);

  // Legacy v2 where dictation was advanced to Dec 15 while meaning stayed stuck overdue on Nov 10
  const v2 = {
    version: 2, stage: 1, due: '2026-11-10', reps: 4, lapses: 1, last: '2026-11-28', added: '2026-11-01',
    skills: {
      meaning: { active: true, stage: 0, due: '2026-11-10', reps: 0, lapses: 0 },
      spelling: { active: true, stage: 3, due: '2026-12-15', reps: 4, lapses: 1, last: '2026-11-28', lastScored: '2026-11-28',
        fsrs: { version: 6, stability: 15.2, difficulty: 9.4, reps: 4, lapses: 1, scheduled_days: 17, last_review: '2026-11-28' } }
    }
  };
  const m2 = SRS.normalize(v2, day);
  assert.equal(m2.due, '2026-12-15', 'Should preserve the active spelling due date instead of reviving stale meaning backlog');
  assert.equal(m2.fsrs.stability, 15.2);
  assert.ok(m2.fsrs.difficulty <= 7.5, 'Extreme legacy dictation difficulty should be gently smoothed on migration');
});

test('assisted answers cap effective rating and optional practice never alters FSRS schedule', () => {
  let s = rec(SRS.init(day), 'good', day);
  const beforeDue = s.due, beforeFsrs = JSON.stringify(s.fsrs);
  const prac = rec(s, 'good', day, { practice: true });
  assert.equal(prac.due, beforeDue);
  assert.equal(JSON.stringify(prac.fsrs), beforeFsrs);
  assert.equal(prac.history.at(-1).practice, true);

  // Hint/assisted caps Good -> Hard
  const assisted = rec(s, 'good', s.due, { assisted: true });
  assert.equal(assisted.lastRating, 'hard');
  assert.equal(assisted.history.at(-1).assisted, true);
});

test('same-day retries do not double-promote stability or double-count lapses', () => {
  let s = rec(SRS.init(day), 'good', day);
  const dueAfterFirst = s.due, stabAfterFirst = SRS.stability(s);
  s = rec(s, 'good', day);
  assert.equal(s.due, dueAfterFirst);
  assert.equal(SRS.stability(s), stabAfterFirst);
  assert.equal(s.history[1].first, false);

  let bad = rec(SRS.init(day), 'again', day);
  bad = rec(bad, 'again', day);
  assert.equal(bad.lapses, 1);
});

test('forgettingCurve and retrievability decrease monotonically over elapsed days', () => {
  const s = rec(SRS.init(day), 'good', day);
  const r0 = SRS.retrievability(s, day);
  const r3 = SRS.retrievability(s, SRS.addDays(day, 3));
  const r20 = SRS.retrievability(s, SRS.addDays(day, 20));
  assert.ok(r0 > r3 && r3 > r20 && r20 > 0);
  const curve = SRS.forgettingCurve(14, 30, 0.9);
  assert.equal(curve.length, 31);
  assert.equal(curve[0].r, 1);
  assert.ok(Math.abs(curve[14].r - 0.9) < 0.01);
});

test('stricter retention produces shorter intervals', () => {
  const s = rec(SRS.init(day), 'good', day);
  const low = rec(s, 'good', s.due, { retention: 0.85 });
  const high = rec(s, 'good', s.due, { retention: 0.95 });
  assert.ok(low.due > high.due);
});

test('markKnown schedules low-frequency 21-day check and suspend excludes from dueList', () => {
  const known = SRS.markKnown(SRS.init(day), day, 'familiar');
  const gap = SRS.diffDays(day, known.due);
  assert.ok(gap >= 19 && gap <= 23);
  const susp = SRS.setSuspended(rec(SRS.init(day), 'again', day), true, day);
  assert.equal(SRS.isDue(susp, SRS.addDays(day, 5)), false);
  assert.equal(SRS.dueList([{ word: 'x', srs: susp }], SRS.addDays(day, 5)).length, 0);
});

test('history is bounded, source objects are immutable, and invalid dates are rejected', () => {
  const orig = SRS.init(day);
  let s = orig;
  for (let i = 0; i < 220; i++) s = rec(s, 'good', day, { practice: true, response: '词'.repeat(600) });
  assert.equal(s.history.length, 200);
  assert.equal(s.history.at(-1).response.length, 500);
  assert.equal(orig.history.length, 0);
  assert.equal(SRS.isYmd('2026-02-31'), false);
  assert.throws(() => rec({}, 'good', '2026-02-31'), /valid date/);
});

console.log(tests + ' SRS tests passed');
