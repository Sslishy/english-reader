/* Zero-repetition FSRS-6 daily planner, backlog relief, interleaving, and optional focused practice.
 * Core principle (Cepeda et al., 2006; Ye et al., 2022):
 *   - NEVER pad mandatory daily sessions with not-yet-due words.
 *   - Review items right as Retrievability R approaches target retention.
 *   - Interleave due items across stages and word/phrase types (Kornell & Bjork, 2008). */
(function (root) {
  'use strict';

  var SRS = root.SRS || (typeof require === 'function' ? require('./srs.js').SRS : null);
  var MODES = ['adaptive', 'recall', 'context', 'dictation'];

  function key(w) { return String(w || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
  function isPhrase(v) { return v && (v.type === 'phrase' || /\s/.test(String(v.word || '').trim())); }

  function mode(settings) {
    var m = settings && settings.reviewMode;
    if (MODES.indexOf(m) >= 0) return m;
    // Map legacy modes seamlessly to the new unified adaptive/focus modes
    if (m === 'reading') return 'recall';
    if (m === 'balanced') return 'adaptive';
    return 'adaptive';
  }

  function limit(settings) {
    var raw = settings && settings.reviewLimit;
    if (raw === 0 || raw === '0') return 999; // unlimited
    var n = Math.floor(+raw || 40);
    return Math.max(10, Math.min(200, n));
  }

  function newPerDay(settings) {
    if (!settings || settings.newPerDay == null) return 10;
    var raw = +settings.newPerDay;
    if (raw >= 999) return 999;
    return Math.max(0, Math.min(50, Math.floor(raw)));
  }

  function newSource(settings) {
    var s = settings && settings.newSource;
    if (s === 'vocab' || s === 'cet4' || s === 'cet46') return s;
    if (settings && settings.includeCet) return settings.cet6 ? 'cet46' : 'cet4';
    return 'vocab';
  }

  function retention(settings) {
    var r = +(settings && settings.retention);
    if (!Number.isFinite(r) || r < 0.8 || r > 0.95) return 0.9;
    return Math.round(r * 100) / 100;
  }

  function dueDate(v) {
    if (!v || !v.srs) return '';
    return SRS.dueDate(v.srs);
  }

  /* Set of words that already received a formal review (not optional practice) today. */
  function used(vocab, date, daily) {
    var out = new Set();
    if (daily && daily.date === date) {
      (daily.reviewWords || []).forEach(function (w) { out.add(key(w)); });
      (daily.introducedWords || []).forEach(function (w) { out.add(key(w)); });
    }
    (vocab || []).forEach(function (v) {
      if (!v || !v.srs) return;
      if (v.srs.lastScored === date) out.add(key(v.word));
      else if ((v.srs.history || []).some(function (h) { return h.date === date && !h.practice; })) out.add(key(v.word));
    });
    return out;
  }

  function introducedToday(vocab, date, daily) {
    var out = new Set();
    if (daily && daily.date === date) {
      (daily.introducedWords || []).forEach(function (w) { out.add(key(w)); });
    }
    return out;
  }

  /* Interleave items across word/phrase type and retrieval stage so similar items don't clump. */
  function interleave(items) {
    if (items.length <= 2) return items.slice();
    var buckets = Object.create(null);
    var order = [];
    items.forEach(function (v) {
      var st = SRS.ladderStage(v.srs);
      var k = (isPhrase(v) ? 'p:' : 'w:') + st;
      if (!buckets[k]) { buckets[k] = []; order.push(k); }
      buckets[k].push(v);
    });
    var out = [];
    var guard = 0;
    while (out.length < items.length && guard < items.length * 4) {
      guard++;
      for (var i = 0; i < order.length; i++) {
        var b = buckets[order[i]];
        if (b && b.length) out.push(b.shift());
      }
    }
    return out;
  }

  /* Prioritize due items safely when a backlog exceeds daily capacity:
   *  - 75% highest retrievability first (rescue cards right on the edge of forgetting, per FSRS backlog research)
   *  - 25% oldest overdue / lowest retrievability (so difficult/old items still make steady progress) */
  function selectDue(due, cap, date) {
    if (due.length <= cap) return interleave(due);
    var scored = due.map(function (v) {
      var r = SRS.retrievability(v.srs, date);
      return { v: v, r: r == null ? 0.5 : r, due: v.srs.due || date, added: v.srs.added || date };
    });
    var byRescue = scored.slice().sort(function (a, b) {
      if (Math.abs(b.r - a.r) > 0.005) return b.r - a.r; // higher R first (about to slip)
      return a.due.localeCompare(b.due) || key(a.v.word).localeCompare(key(b.v.word));
    });
    var byOldest = scored.slice().sort(function (a, b) {
      if (Math.abs(a.r - b.r) > 0.005) return a.r - b.r; // lowest R / oldest overdue
      return a.due.localeCompare(b.due) || key(a.v.word).localeCompare(key(b.v.word));
    });

    var rescueQuota = Math.max(1, Math.round(cap * 0.75));
    var picked = [];
    var seen = new Set();

    function take(list, maxAdd) {
      var added = 0;
      for (var i = 0; i < list.length && added < maxAdd && picked.length < cap; i++) {
        var k = key(list[i].v.word);
        if (seen.has(k)) continue;
        seen.add(k);
        picked.push(list[i].v);
        added++;
      }
    }

    take(byRescue, rescueQuota);
    take(byOldest, cap - picked.length);
    take(byRescue, cap - picked.length);
    return interleave(picked);
  }

  function stats(vocab, date) {
    var tiers = { new: 0, learning: 0, consolidating: 0, stable: 0, mastered: 0, suspended: 0 };
    var leeches = 0, stabSum = 0, stabCount = 0, rSum = 0, rCount = 0, phrases = 0;
    (vocab || []).forEach(function (v) {
      if (!v || !v.srs) return;
      if (isPhrase(v)) phrases++;
      var t = SRS.memoryTier(v.srs);
      tiers[t] = (tiers[t] || 0) + 1;
      if (SRS.isLeech(v.srs)) leeches++;
      if (!v.srs.suspended && v.srs.reps > 0) {
        var s = SRS.stability(v.srs);
        if (s > 0) { stabSum += s; stabCount++; }
        var r = SRS.retrievability(v.srs, date);
        if (r != null) { rSum += r; rCount++; }
      }
    });
    return {
      tiers: tiers,
      leeches: leeches,
      phrases: phrases,
      learned: stabCount,
      avgStability: stabCount ? Math.round((stabSum / stabCount) * 10) / 10 : 0,
      avgRetrievability: rCount ? Math.round((rSum / rCount) * 1000) / 10 : null
    };
  }

  function plan(vocab, date, settings, daily) {
    var list = Array.isArray(vocab) ? vocab : [];
    var cap = limit(settings);
    var newCap = newPerDay(settings);
    var src = newSource(settings);
    var done = used(list, date, daily);
    var introDone = introducedToday(list, date, daily);
    var newDone = Math.max(introDone.size, (daily && daily.date === date ? (+daily.newDone || 0) : 0));
    var dueDone = Math.max(0, done.size - introDone.size);

    var dueAll = [];
    var unlearned = [];
    var futureCount = 0;

    list.forEach(function (v) {
      if (!v || !v.srs || v.srs.suspended) return;
      var k = key(v.word);
      if (done.has(k)) return;
      if (!v.srs.reps && !v.srs.known) {
        if ((v.srs.added || date) <= date) unlearned.push(v);
        return;
      }
      if (SRS.isDue(v.srs, date)) dueAll.push(v);
      else futureCount++;
    });

    // Prioritize newly saved reading/manual words (most recently saved first so today's article words appear immediately!)
    unlearned.sort(function (a, b) {
      var aRead = a.source === 'reading' || a.source === 'manual' ? 0 : 1;
      var bRead = b.source === 'reading' || b.source === 'manual' ? 0 : 1;
      if (aRead !== bRead) return aRead - bRead;
      return (b.srs.added || '').localeCompare(a.srs.added || '') || key(a.word).localeCompare(key(b.word));
    });

    var dueCapLeft = Math.max(0, cap - dueDone);
    var selectedDue = selectDue(dueAll, dueCapLeft, date);
    var newCapLeft = newCap >= 999 ? unlearned.length : Math.max(0, newCap - newDone);
    var introductions = unlearned.slice(0, newCapLeft);
    var cetQuota = newCap >= 999 ? Math.max(0, 30 - newDone) : newCapLeft;
    var cetSlots = src === 'vocab' ? 0 : Math.max(0, cetQuota - introductions.length);
    var newScheduled = introductions.length + cetSlots;
    var items = selectedDue.concat(introductions);
    var st = stats(list, date);

    return {
      mode: mode(settings),
      retention: retention(settings),
      newSource: src,
      limit: cap,
      newLimit: newCap,
      used: done.size,
      dueDone: dueDone,
      newDone: newDone,
      remainingDueCap: dueCapLeft,
      dueItems: selectedDue,
      introductions: introductions,
      items: items,
      cetSlots: cetSlots,
      newSlots: cetSlots,
      newWords: introductions.length,
      newScheduled: newScheduled,
      newLeft: newScheduled,
      dueSelected: selectedDue.length,
      totalDue: dueAll.length,
      backlog: Math.max(0, dueAll.length - selectedDue.length),
      unlearned: unlearned.length,
      futureCount: futureCount,
      scheduled: items.length + cetSlots,
      total: list.length,
      stats: st,
      // Legacy compatibility fields
      due: dueAll.length,
      pending: Math.max(0, dueAll.length - selectedDue.length) + Math.max(0, unlearned.length - introductions.length),
      practiceWords: [],
      remaining: Math.max(0, dueCapLeft + newScheduled)
    };
  }

  /* Optional extra practice packs — NEVER inserted into the mandatory FSRS queue automatically. */
  function extraPack(vocab, date, kind, maxCount, articleDate) {
    var cap = Math.max(1, Math.min(30, Math.floor(+maxCount || 10)));
    var list = (vocab || []).filter(function (v) { return v && v.srs && !v.srs.suspended; });
    var picked = [];

    if (kind === 'leech') {
      picked = list.filter(function (v) { return SRS.isLeech(v.srs); });
      if (!picked.length) {
        picked = list.filter(function (v) { return v.srs.lapses > 0 || (v.srs.reps > 0 && SRS.difficulty(v.srs) >= 6.5); });
      }
      picked.sort(function (a, b) {
        return (b.srs.lapses - a.srs.lapses) || (SRS.difficulty(b.srs) - SRS.difficulty(a.srs)) || key(a.word).localeCompare(key(b.word));
      });
    } else if (kind === 'phrase') {
      picked = list.filter(isPhrase);
      picked.sort(function (a, b) {
        var ra = SRS.retrievability(a.srs, date), rb = SRS.retrievability(b.srs, date);
        return (ra == null ? 0 : ra) - (rb == null ? 0 : rb) || key(a.word).localeCompare(key(b.word));
      });
    } else if (kind === 'article' && articleDate) {
      picked = list.filter(function (v) { return v.article === articleDate; });
      picked.sort(function (a, b) { return key(a.word).localeCompare(key(b.word)); });
    } else if (kind === 'at_risk') {
      var checkDate = SRS.addDays(date, 3);
      picked = list.filter(function (v) { return v.srs.reps > 0 && v.srs.due > date; }).map(function (v) {
        return { v: v, r3: SRS.retrievability(v.srs, checkDate) };
      }).filter(function (x) { return x.r3 != null && x.r3 < 0.9; }).sort(function (a, b) {
        return a.r3 - b.r3;
      }).map(function (x) { return x.v; });
    }
    return picked.slice(0, cap);
  }

  /* Smoothly redistribute an overwhelming overdue backlog across the next N days without losing FSRS stability. */
  function spreadBacklog(vocab, date, days, keepToday) {
    var span = Math.max(2, Math.min(14, Math.floor(+days || 5)));
    var keep = Math.max(5, Math.floor(+keepToday || 15));
    var overdue = (vocab || []).filter(function (v) {
      return v && v.srs && !v.srs.suspended && v.srs.reps > 0 && v.srs.due < date;
    });
    if (overdue.length <= keep) return 0;
    // Keep highest-retrievability cards for today; spread the rest across tomorrow .. +span days
    overdue.sort(function (a, b) {
      var ra = SRS.retrievability(a.srs, date) || 0, rb = SRS.retrievability(b.srs, date) || 0;
      return rb - ra || key(a.word).localeCompare(key(b.word));
    });
    var moved = 0;
    overdue.slice(keep).forEach(function (v, idx) {
      var offset = 1 + (idx % span);
      v.srs.due = SRS.addDays(date, offset);
      if (v.srs.skills && v.srs.skills.meaning) v.srs.skills.meaning.due = v.srs.due;
      v.updatedAt = Date.now();
      moved++;
    });
    return moved;
  }

  /* True upcoming FSRS workload forecast (no artificial padding!). */
  function forecast(vocab, date, settings, days, daily) {
    var n = Math.max(1, Math.min(30, Math.floor(+days || 14)));
    var list = Array.isArray(vocab) ? vocab : [];
    var done = used(list, date, daily);
    var buckets = new Array(n).fill(0);
    var overdue = 0;

    list.forEach(function (v) {
      if (!v || !v.srs || v.srs.suspended || !v.srs.reps) return;
      if (done.has(key(v.word)) && v.srs.due <= date) return;
      var d = SRS.diffDays(date, v.srs.due);
      if (d <= 0) { buckets[0]++; if (d < 0) overdue++; }
      else if (d < n) buckets[d]++;
    });

    var out = [];
    for (var i = 0; i < n; i++) {
      out.push({ date: SRS.addDays(date, i), count: buckets[i], overdue: i === 0 ? overdue : 0 });
    }
    return out;
  }

  root.ReviewPlan = {
    MODES: MODES,
    mode: mode,
    limit: limit,
    newPerDay: newPerDay,
    newSource: newSource,
    retention: retention,
    dueDate: dueDate,
    used: used,
    stats: stats,
    plan: plan,
    extraPack: extraPack,
    spreadBacklog: spreadBacklog,
    forecast: forecast,
    interleave: interleave,
    dictation: function (s) { return mode(s) === 'dictation'; }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports.ReviewPlan = root.ReviewPlan;
})(typeof window !== 'undefined' ? window : globalThis);
