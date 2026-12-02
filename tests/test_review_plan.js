'use strict';
const assert = require('node:assert/strict');
const { SRS } = require('../js/srs.js');
globalThis.SRS = SRS;
require('../js/review-plan.js');
const P = globalThis.ReviewPlan;

const day = '2026-12-01';
const settings = { reviewMode: 'adaptive', reviewLimit: 40, newPerDay: 10, retention: 0.9 };
let n = 0;
function test(name, fn) { fn(); console.log('PASS ' + name); n++; }

function makeLearned(word, due, opts = {}) {
  let s = SRS.record(SRS.init('2026-11-10'), { rating: 'good', date: '2026-11-10', word });
  s.due = due;
  if (opts.lapses) { s.lapses = opts.lapses; s.lapsesSinceReset = opts.lapses; }
  if (opts.suspended) s.suspended = true;
  return { word, type: opts.type || (word.includes(' ') ? 'phrase' : 'word'), source: opts.source || 'reading', article: opts.article, srs: s };
}

test('STRICT ZERO PADDING: not-due future words are NEVER dragged into daily review', () => {
  const future = Array.from({ length: 25 }, (_, i) => makeLearned('future' + i, '2026-12-10'));
  const p = P.plan(future, day, { reviewLimit: 40, newPerDay: 0 }, {});
  assert.equal(p.dueSelected, 0);
  assert.equal(p.items.length, 0);
  assert.equal(p.futureCount, 25);
  assert.equal(p.practiceWords.length, 0);
});

test('14-day multi-day simulation proves words spread out instead of repeating every day', () => {
  const vocab = Array.from({ length: 10 }, (_, i) => ({ word: 'w' + i, type: 'word', source: 'reading', srs: SRS.init(day) }));
  // Day 1: learn all 10 new words with Good
  const p1 = P.plan(vocab, day, { reviewLimit: 40, newPerDay: 10 }, {});
  assert.equal(p1.introductions.length, 10);
  p1.introductions.forEach(v => { v.srs = SRS.record(v.srs, { rating: 'good', date: day, word: v.word }); });
  // Day 2: ZERO of those 10 words should repeat!
  const p2 = P.plan(vocab, SRS.addDays(day, 1), { reviewLimit: 40, newPerDay: 0 }, {});
  assert.equal(p2.dueSelected, 0, 'Good new words must NOT repeat on Day 2!');
  // Over Days 2..5, they return naturally spread across multiple days
  let returnedTotal = 0, returnDays = 0;
  for (let d = 1; d <= 5; d++) {
    const dt = SRS.addDays(day, d);
    const pd = P.plan(vocab, dt, { reviewLimit: 40, newPerDay: 0 }, {});
    if (pd.dueSelected > 0) {
      returnDays++;
      returnedTotal += pd.dueSelected;
      pd.dueItems.forEach(v => { v.srs = SRS.record(v.srs, { rating: 'good', date: dt, word: v.word }); });
    }
  }
  assert.equal(returnedTotal, 10);
  assert.ok(returnDays >= 2, 'Anti-clump fuzz should distribute returns across >=2 days');
  // Next 7 days: zero repeats because stability jumped to ~14 days!
  for (let d = 6; d <= 11; d++) {
    const pd = P.plan(vocab, SRS.addDays(day, d), { reviewLimit: 40, newPerDay: 0 }, {});
    assert.equal(pd.dueSelected, 0, 'After 2nd Good review, words should rest for ~2 weeks');
  }
});

test('default vocab-only newSource never auto-adds CET words and only teaches saved unlearned words', () => {
  const saved = [
    { word: 'remnant', type: 'word', source: 'reading', srs: SRS.init(day) },
    { word: 'ice sheet', type: 'phrase', source: 'reading', srs: SRS.init(day) }
  ];
  const p = P.plan(saved, day, settings, {});
  assert.equal(p.newSource, 'vocab');
  assert.equal(p.introductions.length, 2);
  assert.equal(p.cetSlots, 0);
  assert.equal(p.newScheduled, 2);
  assert.equal(p.scheduled, 2);

  // Even when vocab book has 0 unlearned words, vocab-only mode never injects CET slots
  const learnedOnly = [makeLearned('known1', '2026-12-10')];
  const pEmpty = P.plan(learnedOnly, day, settings, {});
  assert.equal(pEmpty.cetSlots, 0);
  assert.equal(pEmpty.newScheduled, 0);
  assert.equal(pEmpty.scheduled, 0);

  // Unlimited newPerDay (999) schedules all unlearned words from the vocab book
  const manySaved = Array.from({ length: 18 }, (_, i) => ({ word: 'u' + i, type: 'word', source: 'reading', srs: SRS.init(day) }));
  const pAll = P.plan(manySaved, day, { reviewLimit: 40, newPerDay: 999, newSource: 'vocab' }, {});
  assert.equal(pAll.introductions.length, 18);
  assert.equal(pAll.cetSlots, 0);
});

test('optional CET newSource fills remaining slots after saved reading/manual new words', () => {
  const saved = [
    { word: 'remnant', type: 'word', source: 'reading', srs: SRS.init(day) },
    { word: 'ice sheet', type: 'phrase', source: 'reading', srs: SRS.init(day) }
  ];
  const p = P.plan(saved, day, Object.assign({}, settings, { newSource: 'cet4' }), {});
  assert.equal(p.newSource, 'cet4');
  assert.equal(p.introductions.length, 2);
  assert.equal(p.cetSlots, 8);
  assert.equal(p.newLeft, 10);
});

test('backlog selection caps daily due load and mixes rescue + oldest overdue items', () => {
  const words = Array.from({ length: 60 }, (_, i) => {
    const v = makeLearned('due' + String(i).padStart(2, '0'), SRS.addDays(day, -i));
    return v;
  });
  const p = P.plan(words, day, { reviewLimit: 20, newPerDay: 5, newSource: 'cet4' }, {});
  assert.equal(p.dueSelected, 20);
  assert.equal(p.backlog, 40);
  assert.equal(p.totalDue, 60);
  assert.equal(p.cetSlots, 5);
  assert.equal(new Set(p.dueItems.map(v => v.word)).size, 20);

  const pVocabOnly = P.plan(words, day, { reviewLimit: 20, newPerDay: 5 }, {});
  assert.equal(pVocabOnly.cetSlots, 0);
  assert.equal(pVocabOnly.scheduled, 20);
});

test('spreadBacklog smoothly distributes excess overdue cards across future days without resetting stability', () => {
  const words = Array.from({ length: 45 }, (_, i) => makeLearned('old' + i, SRS.addDays(day, -10 - i)));
  const stabilitiesBefore = words.map(v => SRS.stability(v.srs));
  const moved = P.spreadBacklog(words, day, 5, 15);
  assert.equal(moved, 30);
  assert.deepEqual(words.map(v => SRS.stability(v.srs)), stabilitiesBefore);
  const todayDue = words.filter(v => v.srs.due <= day).length;
  assert.equal(todayDue, 15);
  const futureBuckets = new Set(words.filter(v => v.srs.due > day).map(v => v.srs.due));
  assert.equal(futureBuckets.size, 5);
});

test('suspended words are excluded from due plan and forecast', () => {
  const words = [makeLearned('active', day), makeLearned('paused', day, { suspended: true })];
  const p = P.plan(words, day, { reviewLimit: 40, newPerDay: 0 }, {});
  assert.equal(p.dueSelected, 1);
  assert.equal(p.dueItems[0].word, 'active');
  assert.equal(p.stats.tiers.suspended, 1);
  assert.equal(P.forecast(words, day, settings, 3, {})[0].count, 1);
});

test('optional extraPack filters leech, phrase, article, and at_risk accurately', () => {
  const words = [
    makeLearned('stubborn', '2026-12-05', { lapses: 4 }),
    makeLearned('take into account', '2026-12-06', { type: 'phrase', article: '2026-12-01' }),
    makeLearned('glacier', '2026-12-02', { article: '2026-12-01' })
  ];
  assert.deepEqual(P.extraPack(words, day, 'leech', 10).map(v => v.word), ['stubborn']);
  assert.deepEqual(P.extraPack(words, day, 'phrase', 10).map(v => v.word), ['take into account']);
  assert.equal(P.extraPack(words, day, 'article', 10, '2026-12-01').length, 2);
  assert.ok(P.extraPack(words, day, 'at_risk', 10).length >= 1);
});

test('forecast shows true upcoming due counts without fake padding', () => {
  const words = [
    makeLearned('a', day),
    makeLearned('b', SRS.addDays(day, 2)),
    makeLearned('c', SRS.addDays(day, 2)),
    makeLearned('d', SRS.addDays(day, 5))
  ];
  const fc = P.forecast(words, day, settings, 7, {});
  assert.deepEqual(fc.map(d => d.count), [1, 0, 2, 0, 0, 1, 0]);
});

test('interleave mixes words and phrases across retrieval stages', () => {
  const list = [
    makeLearned('w1', day),
    makeLearned('w2', day),
    makeLearned('in the long run', day, { type: 'phrase' }),
    makeLearned('make ends meet', day, { type: 'phrase' })
  ];
  const mixed = P.interleave(list);
  assert.equal(mixed.length, 4);
  assert.notEqual(mixed[0].type, mixed[1].type);
});

console.log(n + ' review planning tests passed');
