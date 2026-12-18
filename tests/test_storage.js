/* App data integration tests. Run: node tests/test_storage.js
 * The DOM stub only hosts app initialization; all persistence code is real. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const clone = value => JSON.parse(JSON.stringify(value));

function app(seed = {}, raw = {}) {
  const stored = new Map(Object.entries(seed).map(([key, value]) => [key, JSON.stringify(value)]));
  for (const [key, value] of Object.entries(raw)) stored.set(key, String(value));
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', textContent: '', innerHTML: '', hidden: false, dataset: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      style: { setProperty() {} }, addEventListener() {},
      querySelectorAll() { return []; }, querySelector() { return null; }, focus() {}
    });
    return elements.get(id);
  }
  const ctx = vm.createContext({
    console, URLSearchParams, Date, setTimeout() { return 1; }, clearTimeout() {},
    location: { search: '?today=2026-12-01', hash: '#/vocab', protocol: 'http:' },
    navigator: { maxTouchPoints: 0 }, Audio: function () {},
    document: {
      getElementById: element, documentElement: element('html'),
      addEventListener() {}, querySelectorAll() { return []; }, createElement: element
    },
    localStorage: {
      getItem: key => stored.has(key) ? stored.get(key) : null,
      setItem: (key, value) => stored.set(key, String(value)), removeItem: key => stored.delete(key)
    },
    addEventListener() {}
  });
  ctx.window = ctx;
  vm.runInContext(fs.readFileSync(path.join(root, 'js/vendor/ts-fsrs-5.2.3.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/srs.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/review-plan.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/app.js'), 'utf8'), ctx);
  return { ER: ctx.ER, SRS: ctx.SRS, stored, element };
}

let count = 0;
function test(name, fn) { fn(); count++; console.log('PASS ' + name); }

test('Policy 9 defaults to vocab-only newSource and migrates legacy Policy 6/7/8 settings cleanly', () => {
  const fresh = app();
  assert.equal(fresh.ER.settings.reviewPolicy, 9);
  assert.equal(fresh.ER.settings.newPerDay, 10);
  assert.equal(fresh.ER.settings.newSource, 'vocab');
  assert.equal(fresh.ER.settings.reviewMode, 'adaptive');
  assert.equal(fresh.ER.settings.reviewLimit, 40);
  assert.equal(fresh.ER.settings.retention, 0.9);

  // Legacy policy 7 user with forced newPerDay=3 gets upgraded cleanly to adaptive + vocab-only + 10 new/day
  const fromV7 = app({ er_settings: { reviewPolicy: 7, reviewMode: 'dictation', reviewLimit: 30, newPerDay: 3 } });
  assert.equal(fromV7.ER.settings.reviewPolicy, 9);
  assert.equal(fromV7.ER.settings.reviewMode, 'adaptive');
  assert.equal(fromV7.ER.settings.newSource, 'vocab');
  assert.equal(fromV7.ER.settings.newPerDay, 10);

  // Policy 8 user who previously set newPerDay=0 to block CET gets migrated to vocab-only + 10 new/day while keeping mode/limit
  const fromV8Zero = app({ er_settings: { reviewPolicy: 8, reviewMode: 'recall', reviewLimit: 0, retention: 0.9, newPerDay: 0 } });
  assert.equal(fromV8Zero.ER.settings.reviewPolicy, 9);
  assert.equal(fromV8Zero.ER.settings.reviewMode, 'recall');
  assert.equal(fromV8Zero.ER.settings.reviewLimit, 0);
  assert.equal(fromV8Zero.ER.settings.newSource, 'vocab');
  assert.equal(fromV8Zero.ER.settings.newPerDay, 10);

  // Explicit Policy 9 settings (including newPerDay=0 or opt-in cet4) are never overwritten
  const explicit = app({ er_settings: { reviewPolicy: 9, reviewMode: 'context', reviewLimit: 60, newPerDay: 0, newSource: 'vocab', retention: 0.85 } });
  assert.equal(explicit.ER.settings.reviewMode, 'context');
  assert.equal(explicit.ER.settings.reviewLimit, 60);
  assert.equal(explicit.ER.settings.newPerDay, 0);
  assert.equal(explicit.ER.settings.newSource, 'vocab');
  assert.equal(explicit.ER.settings.retention, 0.85);
});

test('Unified FSRS state, notes, and custom metadata survive backup, replacement, and reload', () => {
  const a = app();
  const v = a.ER.addWord({ word: 'retain', zh: '记住；保留', note: '词根 re + tain 拿住' });
  v.srs = a.SRS.record(v.srs, { rating: 'good', date: '2026-12-01', word: 'retain' });
  v.srs.customMetadata = { source: 'future-extension' };
  a.ER.saveVocab();
  const expected = clone(v.srs);
  const b = app();
  b.ER.applyBackup(clone(a.ER.buildBackup()), 'replace');
  assert.deepEqual(clone(b.ER.findWord('retain').srs), expected);
  assert.equal(b.ER.findWord('retain').note, '词根 re + tain 拿住');
  const reloaded = app({ er_vocab: JSON.parse(b.stored.get('er_vocab')) });
  assert.deepEqual(clone(reloaded.ER.findWord('retain').srs), expected);
});

test('Device-local keys (DeepSeek API key, sync token, session, cache) stay out of backup and sync', () => {
  const vocab = [{
    word: 'retain', type: 'word', zh: '记住', source: 'manual', date: '2026-11-20', updatedAt: 10,
    srs: {
      version: 2, stage: 2, due: '2026-12-20', reps: 2, lapses: 0, last: '2026-11-28', added: '2026-11-20',
      skills: {
        meaning: { active: true, stage: 2, due: '2026-12-20', reps: 2, lapses: 0, last: '2026-11-28',
          fsrs: { version: 6, stability: 14.5, difficulty: 4.2, reps: 2, lapses: 0, scheduled_days: 22, last_review: '2026-11-28' } }
      }
    }
  }];
  const seed = {
    er_vocab: vocab,
    er_settings: { reviewPolicy: 8, reviewMode: 'adaptive', reviewLimit: 40, newPerDay: 10, retention: 0.9 },
    er_cache: { retain: 'cache-marker-only' },
    er_review_session_v3: { version: 3, date: '2026-12-01', session: { marker: 'session-only-marker' } },
    er_sync_meta: { gistId: 'gist-kept', marker: 'sync-meta-marker' }
  };
  const raw = { er_ds_key: 'sk-test-only-compat', er_sync_token: 'device-sync-token-test-only' };
  const a = app(seed, raw);
  // Migrated stability & due date preserved cleanly
  assert.equal(a.ER.findWord('retain').srs.fsrs.stability, 14.5);
  assert.equal(a.ER.findWord('retain').srs.due, '2026-12-20');
  const exported = JSON.stringify(a.ER.buildBackup());
  const synced = JSON.stringify(a.ER.syncState());
  for (const blob of [exported, synced]) {
    assert.equal(blob.includes('sk-test-only-compat'), false);
    assert.equal(blob.includes('device-sync-token-test-only'), false);
    assert.equal(blob.includes('session-only-marker'), false);
    assert.equal(blob.includes('cache-marker-only'), false);
    assert.equal(blob.includes('sync-meta-marker'), false);
  }
});

test('Empty in-memory vocabulary cannot replace a stored list', () => {
  const a = app({ er_vocab: [{ word: 'retain', zh: '记住', srs: { added: '2026-12-01' } }] });
  a.ER.getVocab().length = 0;
  assert.equal(a.ER.saveVocab(), false);
  assert.equal(JSON.parse(a.stored.get('er_vocab'))[0].word, 'retain');
});

test('Remote merge keeps the newer whole SRS record and its history', () => {
  const a = app();
  a.ER.addWord({ word: 'retain', zh: '记住' });
  const remote = clone(a.ER.syncState());
  remote.vocab[0].srs = a.SRS.record(remote.vocab[0].srs, { rating: 'easy', date: '2026-12-01', word: 'retain' });
  remote.vocab[0].updatedAt += 100;
  a.ER.mergeRemoteState(remote);
  assert.deepEqual(clone(a.ER.findWord('retain').srs), clone(remote.vocab[0].srs));
});

test('Old known words restore with 21-day check and survive stale remote tombstones', () => {
  const tomb = Date.now() + 1000;
  const a = app({ er_cet_seen: { retain: 'known', existing: 'known' }, er_vocab_deleted: { retain: tomb } });
  a.ER.addWord({ word: 'existing', zh: '现有的' });
  const entries = [{ word: 'retain', level: 'cet4', zh: '记住', ex: 'We retain the key facts.' }, { word: 'existing', level: 'cet4', zh: '现有的' }];
  assert.equal(a.ER.restoreKnownWords(entries), 1);
  const restored = a.ER.findWord('retain');
  const gap = a.SRS.diffDays('2026-12-01', restored.srs.due);
  assert.ok(gap >= 19 && gap <= 23);
  assert.ok(restored.updatedAt > tomb);
  a.ER.mergeRemoteState({ app: 'english-reader', vocab: [], tombstones: { retain: tomb } });
  assert.ok(a.ER.findWord('retain'));
});

test('Badge only counts genuinely due/unlearned words (zero when all scheduled in future)', () => {
  const a = app();
  const v = a.ER.addWord({ word: 'retain', zh: '记住' });
  assert.equal(a.element('dueBadge').hidden, false);
  assert.equal(a.element('dueBadge').textContent, 1);
  v.srs = a.SRS.record(v.srs, { rating: 'good', date: '2026-12-01', word: 'retain' });
  a.ER.saveVocab();
  // Next day: not due yet! Badge MUST be hidden (0), NOT padded!
  a.ER.setToday('2026-12-02');
  assert.equal(a.element('dueBadge').hidden, true);
});

test('Daily admissions merge cleanly across devices', () => {
  const a = app({ er_daily: { date: '2026-12-01', newDone: 1, reviewWords: ['alpha'], introducedWords: ['alpha'] } });
  a.ER.mergeRemoteState({ app: 'english-reader', daily: { date: '2026-12-01', newDone: 1, reviewWords: ['beta'], introducedWords: ['beta'] } });
  const d = JSON.parse(a.stored.get('er_daily'));
  assert.deepEqual(d.reviewWords.sort(), ['alpha', 'beta']);
  assert.deepEqual(d.introducedWords.sort(), ['alpha', 'beta']);
  assert.equal(d.newDone, 2);
});

test('Gist sync JSON imports directly via applyBackup and fresh browsers preserve remote settings', () => {
  const fresh = app();
  assert.equal(fresh.stored.get('er_settings_at'), undefined);
  const gist = {
    app: 'english-reader', format: 1, settingsAt: 1700000000000,
    vocab: [{ word: 'resilient', zh: '有韧性的', source: 'reading', date: '2026-12-01', srs: { added: '2026-12-01' } }],
    cetSeen: { resilient: 'learn' },
    daily: { date: '2026-12-01', newDone: 2, reviewWords: ['resilient'], introducedWords: ['resilient'] },
    settings: { accent: 'en-GB', newPerDay: 999, reviewLimit: 0, reviewPolicy: 9 }
  };
  assert.equal(fresh.ER.applyBackup(clone(gist), 'merge'), 1);
  assert.equal(fresh.ER.findWord('resilient').zh, '有韧性的');
  assert.equal(fresh.ER.settings.accent, 'en-GB');
  assert.equal(fresh.ER.settings.newPerDay, 999);

  const freshSync = app();
  freshSync.ER.mergeRemoteState(clone(gist));
  assert.equal(freshSync.ER.settings.accent, 'en-GB');
  assert.equal(freshSync.ER.settings.newPerDay, 999);
});

console.log(`${count} storage integration tests passed.`);
