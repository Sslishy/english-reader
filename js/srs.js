/* Unified FSRS-6 (DSR: Difficulty, Stability, Retrievability) spaced repetition engine.
 * Grounded in Ebbinghaus (1885), Cepeda et al. (2006), Roediger & Karpicke (2006),
 * Bjork & Bjork (2011), Nakata (2015), and Ye, Su & Cao (2022, KDD / FSRS).
 *
 * Pure module (no DOM dependencies). Backward-compatible with legacy v1/v2 vocab data. */
(function (root) {
  'use strict';

  var INTERVALS = [1, 3, 7, 14, 30, 60];
  var MAX_STAGE = INTERVALS.length;
  var MASTERED_INTERVAL = 60;
  var LEECH_LAPSES = 3;
  var TYPES = ['recall', 'cloze', 'chunk', 'spell'];
  var SKILLS = ['meaning', 'usage', 'spelling'];
  var RATINGS = ['again', 'hard', 'good', 'easy'];
  var HISTORY_LIMIT = 200;

  var FS = root.FSRS || (typeof require === 'function' ? require('./vendor/ts-fsrs-5.2.3.js') : null);
  var engines = Object.create(null);

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function pad(n) { return String(n).padStart(2, '0'); }
  function parse(ymd) { var p = String(ymd).split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
  function fmt(ms) { var d = new Date(ms); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); }
  function addDays(ymd, n) { return fmt(parse(ymd) + Math.round(n) * 864e5); }
  function diffDays(a, b) { return Math.round((parse(b) - parse(a)) / 864e5); }
  function isYmd(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && fmt(parse(s)) === s; }
  function count(n) { return Math.max(0, Math.floor(+n || 0)); }
  function stage(n) { return Math.min(MAX_STAGE, count(n)); }

  function hash(s) {
    var h = 2166136261 >>> 0;
    s = String(s || '');
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h;
  }

  function engine(retention) {
    if (!FS) throw new Error('FSRS 调度组件未加载，请刷新页面');
    var r = Math.round(clamp(+retention || 0.9, 0.8, 0.95) * 100) / 100;
    return engines[r] || (engines[r] = FS.fsrs({
      request_retention: r,
      enable_fuzz: false,
      enable_short_term: false,
      maximum_interval: 365
    }));
  }

  function stageFromStability(s, reps) {
    if (!reps || !s || s <= 0) return 0;
    if (s < 3) return 1;
    if (s < 7) return 2;
    if (s < 15) return 3;
    if (s < 30) return 4;
    if (s < 60) return 5;
    return 6;
  }

  function validFsrs(f) {
    return !!(f && Number.isFinite(+f.stability) && +f.stability > 0 &&
      Number.isFinite(+f.difficulty) && +f.difficulty >= 1 && +f.difficulty <= 10 &&
      isYmd(f.last_review));
  }

  function cleanFsrs(f) {
    if (!validFsrs(f)) return null;
    return {
      version: 6,
      stability: Math.round(+f.stability * 1000) / 1000,
      difficulty: Math.round(clamp(+f.difficulty, 1, 10) * 1000) / 1000,
      reps: count(f.reps),
      lapses: count(f.lapses),
      scheduled_days: Math.max(1, count(f.scheduled_days)),
      last_review: f.last_review,
      state: f.state === 0 ? 0 : 2
    };
  }

  function skillState(source, today, active) {
    var s = Object.assign({
      stage: 0, due: today, reps: 0, lapses: 0,
      last: '', lastScored: '', lastPromoted: '', lastLapse: '', lastRating: '',
      successDates: [], delayedSuccess: false, known: false
    }, source || {});
    s.active = !!active;
    s.stage = stage(s.stage);
    s.reps = count(s.reps);
    s.lapses = count(s.lapses);
    if (!isYmd(s.due)) s.due = today;
    ['last', 'lastScored', 'lastPromoted', 'lastLapse'].forEach(function (k) { if (!isYmd(s[k])) s[k] = ''; });
    s.successDates = Array.isArray(s.successDates)
      ? s.successDates.filter(isYmd).filter(function (d, i, a) { return a.indexOf(d) === i; }).sort().slice(-30)
      : [];
    s.delayedSuccess = !!s.delayedSuccess;
    s.known = !!s.known;
    return s;
  }

  /* Migrate legacy v1 (single stage) or v2 (3 fragmented skill clocks) into one unified FSRS-6 clock.
   * Picks the strongest active memory trace so previously learned words do not suddenly pile up overdue. */
  function migrateUnified(s, oldSkills, today) {
    var active = SKILLS.map(function (k) { return oldSkills[k]; }).filter(function (sk) {
      return sk && (sk.reps > 0 || validFsrs(sk.fsrs));
    });
    if (!active.length) {
      if (s.stage > 0 && s.reps > 0) {
        var stMap = [0, 2.3, 6, 14, 30, 60, 120];
        var stab = stMap[stage(s.stage)] || 2.3;
        var lastRev = isYmd(s.last) ? s.last : today;
        s.fsrs = cleanFsrs({
          version: 6, stability: stab, difficulty: 5,
          reps: s.reps, lapses: s.lapses,
          scheduled_days: Math.max(1, isYmd(s.due) ? diffDays(lastRev, s.due) : Math.round(stab)),
          last_review: lastRev, state: 2
        });
      }
      return;
    }

    var bestFsrs = null;
    var bestDue = '';
    var bestLast = '';
    var maxStage = 0;
    var successDates = [];
    var delayed = false;

    active.forEach(function (sk) {
      if (sk.stage > maxStage) maxStage = sk.stage;
      if (isYmd(sk.due) && (!bestDue || sk.due > bestDue)) bestDue = sk.due;
      if (isYmd(sk.lastScored) && (!bestLast || sk.lastScored > bestLast)) bestLast = sk.lastScored;
      if (isYmd(sk.last) && (!bestLast || sk.last > bestLast)) bestLast = sk.last;
      if (Array.isArray(sk.successDates)) successDates = successDates.concat(sk.successDates.filter(isYmd));
      if (sk.delayedSuccess) delayed = true;
      if (validFsrs(sk.fsrs)) {
        if (!bestFsrs || sk.fsrs.stability > bestFsrs.stability ||
          (sk.fsrs.stability === bestFsrs.stability && sk.fsrs.last_review > bestFsrs.last_review)) {
          bestFsrs = sk.fsrs;
        }
      }
    });

    if (bestFsrs) {
      // Smooth extreme legacy difficulty caused by the old infinite-dictation loop.
      var smoothedD = bestFsrs.difficulty > 8 ? 7.2 : bestFsrs.difficulty;
      s.fsrs = cleanFsrs(Object.assign({}, bestFsrs, { difficulty: smoothedD }));
    } else if (maxStage > 0) {
      var map = [0, 2.3, 6, 14, 30, 60, 120];
      var lastR = bestLast || s.last || today;
      var st = map[stage(maxStage)] || 2.3;
      s.fsrs = cleanFsrs({
        version: 6, stability: st, difficulty: 5,
        reps: Math.max(1, s.reps), lapses: s.lapses,
        scheduled_days: Math.max(1, bestDue ? diffDays(lastR, bestDue) : Math.round(st)),
        last_review: lastR, state: 2
      });
    }

    if (bestDue) s.due = bestDue;
    if (bestLast) { s.last = bestLast; s.lastScored = bestLast; }
    s.successDates = successDates.filter(function (d, i, a) { return a.indexOf(d) === i; }).sort().slice(-30);
    s.delayedSuccess = delayed;
    if (s.fsrs) s.stage = Math.max(stage(maxStage), stageFromStability(s.fsrs.stability, s.reps || s.fsrs.reps));
  }

  function syncLegacy(s) {
    if (s.fsrs && s.reps > 0) {
      s.stage = stageFromStability(s.fsrs.stability, s.reps);
    }
    if (s.skills && s.skills.meaning) {
      s.skills.meaning.due = s.due;
      s.skills.meaning.stage = s.stage;
      s.skills.meaning.reps = Math.max(s.skills.meaning.reps, s.reps);
      s.skills.meaning.last = s.last;
      s.skills.meaning.lastScored = s.lastScored || s.last;
      s.skills.meaning.lastRating = s.lastRating || s.skills.meaning.lastRating;
      s.skills.meaning.known = !!s.known;
      s.skills.meaning.successDates = s.successDates.slice();
      s.skills.meaning.delayedSuccess = !!s.delayedSuccess;
      s.skills.meaning.learningPending = s.lastRating === 'again';
      if (s.fsrs) s.skills.meaning.fsrs = Object.assign({}, s.fsrs);
    }
    return s;
  }

  function init(today) { return normalize({ added: today }, today); }

  function normalize(source, today) {
    var src = source && typeof source === 'object' ? source : {};
    var oldSkills = src.skills && typeof src.skills === 'object' ? src.skills : {};
    var s = Object.assign({}, src, {
      version: 3,
      stage: stage(src.stage),
      due: isYmd(src.due) ? src.due : today,
      reps: count(src.reps),
      lapses: count(src.lapses),
      lapsesSinceReset: count(src.lapsesSinceReset),
      last: isYmd(src.last) ? src.last : '',
      lastScored: isYmd(src.lastScored) ? src.lastScored : (isYmd(src.last) ? src.last : ''),
      lastLapse: isYmd(src.lastLapse) ? src.lastLapse : '',
      lastRating: RATINGS.indexOf(src.lastRating) >= 0 ? src.lastRating : '',
      added: isYmd(src.added) ? src.added : today,
      qn: count(src.qn),
      known: !!(src.known || (oldSkills.meaning && oldSkills.meaning.known)),
      suspended: !!src.suspended,
      delayedSuccess: !!src.delayedSuccess,
      successDates: Array.isArray(src.successDates)
        ? src.successDates.filter(isYmd).filter(function (d, i, a) { return a.indexOf(d) === i; }).sort().slice(-30)
        : [],
      fsrs: cleanFsrs(src.fsrs),
      history: Array.isArray(src.history)
        ? src.history.filter(function (e) { return e && isYmd(e.date); }).slice(-HISTORY_LIMIT).map(function (e) { return Object.assign({}, e); })
        : []
    });

    if (src.version !== 3 && !s.fsrs) {
      migrateUnified(s, oldSkills, today);
    }

    // Preserve legacy skills map for backward compatibility with backups/learning.js
    s.skills = {
      meaning: skillState(oldSkills.meaning, today, true),
      usage: skillState(oldSkills.usage, today, !!(oldSkills.usage && oldSkills.usage.active)),
      spelling: skillState(oldSkills.spelling, today, !!(oldSkills.spelling && oldSkills.spelling.active))
    };

    if (s.known && s.reps === 0 && !s.fsrs) {
      s.fsrs = cleanFsrs({ version: 6, stability: 21, difficulty: 2.0, reps: 1, lapses: 0, scheduled_days: 21, last_review: s.added, state: 2 });
      s.reps = 1;
      if (s.due <= today && s.added === today) s.due = addDays(today, 21);
    }

    return syncLegacy(s);
  }

  function memoryCard(s, date) {
    var card = FS.createEmptyCard(new Date(date + 'T00:00:00Z'));
    var f = s.fsrs;
    if (validFsrs(f)) {
      Object.assign(card, {
        stability: f.stability,
        difficulty: f.difficulty,
        state: FS.State.Review,
        reps: Math.max(1, count(f.reps)),
        lapses: count(f.lapses),
        scheduled_days: Math.max(1, count(f.scheduled_days)),
        last_review: new Date(f.last_review + 'T00:00:00Z'),
        due: new Date((isYmd(s.due) ? s.due : date) + 'T00:00:00Z')
      });
    }
    return card;
  }

  /* Deterministic anti-clump fuzzing: spreads cohorts learned on the same day across nearby days
   * while guaranteeing monotonicity (Again <= Hard < Good < Easy) and cross-device determinism. */
  function fuzzInterval(rawDays, seedStr) {
    if (rawDays < 3) return rawDays;
    var delta = rawDays <= 6 ? 1 : rawDays < 30 ? Math.max(1, Math.round(rawDays * 0.08)) : Math.max(2, Math.round(rawDays * 0.05));
    var span = delta * 2 + 1;
    var offset = (hash(seedStr) % span) - delta;
    return clamp(rawDays + offset, 2, 365);
  }

  function computeAllOptions(s, date, retention, word) {
    var f = engine(retention);
    var card = memoryCard(s, date);
    var now = new Date(date + 'T00:00:00Z');
    var rep = f.repeat(card, now);

    function rawOf(fsrsRating) {
      var c = rep[fsrsRating].card;
      var d = diffDays(date, c.due.toISOString().slice(0, 10));
      return { card: c, rawDays: clamp(d, 1, 365) };
    }

    var rAgain = rawOf(FS.Rating.Again);
    var rHard = rawOf(FS.Rating.Hard);
    var rGood = rawOf(FS.Rating.Good);
    var rEasy = rawOf(FS.Rating.Easy);

    var seedBase = String(word || '').toLowerCase() + '|' + count(s.reps) + '|' + date;
    var againDays = 1;
    var goodDays = fuzzInterval(rGood.rawDays, seedBase + '|good');
    var hardDays = rHard.rawDays < 3 ? rHard.rawDays : fuzzInterval(rHard.rawDays, seedBase + '|hard');
    if (rGood.rawDays > rHard.rawDays && hardDays >= goodDays) {
      hardDays = Math.max(1, goodDays - 1);
    } else if (hardDays > goodDays) {
      hardDays = goodDays;
    }
    var easyDays = fuzzInterval(rEasy.rawDays, seedBase + '|easy');
    if (easyDays <= goodDays) easyDays = Math.min(365, goodDays + 1);

    return {
      again: { days: againDays, due: addDays(date, againDays), card: rAgain.card },
      hard:  { days: hardDays,  due: addDays(date, hardDays),  card: rHard.card },
      good:  { days: goodDays,  due: addDays(date, goodDays),  card: rGood.card },
      easy:  { days: easyDays,  due: addDays(date, easyDays),  card: rEasy.card }
    };
  }

  function preview(srs, date, retention, word) {
    if (!isYmd(date)) return null;
    var s = normalize(srs, date);
    var opts = computeAllOptions(s, date, retention, word);
    return {
      again: { days: opts.again.days, due: opts.again.due },
      hard:  { days: opts.hard.days,  due: opts.hard.due },
      good:  { days: opts.good.days,  due: opts.good.due },
      easy:  { days: opts.easy.days,  due: opts.easy.due }
    };
  }

  function record(srs, input) {
    var opt = input || {};
    var date = opt.date;
    if (!isYmd(date)) throw new Error('SRS.record requires a valid date');
    var rating = RATINGS.indexOf(opt.rating) >= 0 ? opt.rating : 'again';
    var skill = SKILLS.indexOf(opt.skill) >= 0 ? opt.skill : 'meaning';
    var practice = !!opt.practice;
    var assisted = !!opt.assisted;

    var s = normalize(srs, date);
    var first = !practice && s.lastScored !== date && (!s.lastScored || date >= s.lastScored);
    var elapsed = first && s.lastScored ? Math.max(0, diffDays(s.lastScored, date)) : null;

    var effectiveRating = rating;
    if (assisted) {
      if (effectiveRating === 'easy') effectiveRating = 'good';
      else if (effectiveRating === 'good') effectiveRating = 'hard';
    }

    var entry = {
      date: date,
      skill: skill,
      rating: rating,
      effectiveRating: effectiveRating,
      assisted: assisted,
      practice: practice,
      self: !!opt.self,
      first: first,
      elapsed: elapsed
    };
    if (typeof opt.task === 'string') entry.task = opt.task.slice(0, 30);
    if (typeof opt.response === 'string') entry.response = opt.response.slice(0, 500);
    if (typeof opt.mode === 'string') entry.mode = opt.mode.slice(0, 24);
    s.history.push(entry);
    s.history = s.history.slice(-HISTORY_LIMIT);

    s.qn++;
    if (practice) {
      // Optional extra practice records exposure history without distorting the FSRS forgetting curve.
      return syncLegacy(s);
    }

    s.last = date;
    if (first) {
      var opts = computeAllOptions(s, date, opt.retention, opt.word);
      var chosen = opts[effectiveRating];
      s.reps++;
      s.lastScored = date;
      s.lastRating = effectiveRating;
      s.known = false;
      s.due = chosen.due;
      s.fsrs = cleanFsrs({
        version: 6,
        stability: chosen.card.stability,
        difficulty: chosen.card.difficulty,
        reps: Math.max(s.reps, chosen.card.reps),
        lapses: effectiveRating === 'again' ? s.lapses + 1 : s.lapses,
        scheduled_days: chosen.days,
        last_review: date,
        state: 2
      });

      if (effectiveRating === 'again') {
        s.lapses++;
        s.lapsesSinceReset++;
        s.lastLapse = date;
        s.successDates = [];
        s.delayedSuccess = false;
      } else {
        if ((effectiveRating === 'good' || effectiveRating === 'easy') && !assisted) {
          if (s.successDates.indexOf(date) < 0) s.successDates.push(date);
          s.successDates = s.successDates.slice(-30);
          if (elapsed != null && elapsed >= 7) s.delayedSuccess = true;
          if (s.fsrs && s.fsrs.stability >= 7) s.lapsesSinceReset = 0;
        }
      }

      if (s.skills && s.skills[skill]) {
        s.skills[skill].active = true;
        s.skills[skill].reps++;
        s.skills[skill].last = date;
        s.skills[skill].lastScored = date;
        s.skills[skill].lastRating = effectiveRating;
        s.skills[skill].due = s.due;
        s.skills[skill].stage = stageFromStability(s.fsrs.stability, s.reps);
      }
    } else if (rating === 'again' && (!s.lastScored || date >= s.lastScored)) {
      // Same-day retry still forgotten: keep due tomorrow without double-counting lapses.
      if (s.lastLapse !== date) {
        s.lapses++;
        s.lapsesSinceReset++;
        s.lastLapse = date;
      }
      var tomorrow = addDays(date, 1);
      if (s.due > tomorrow) s.due = tomorrow;
      s.lastRating = 'again';
    }

    return syncLegacy(s);
  }

  function stability(srs) {
    return (srs && srs.fsrs && Number.isFinite(+srs.fsrs.stability)) ? +srs.fsrs.stability : 0;
  }

  function difficulty(srs) {
    return (srs && srs.fsrs && Number.isFinite(+srs.fsrs.difficulty)) ? +srs.fsrs.difficulty : 5;
  }

  /* Supports both retrievability(srs, date) and legacy retrievability(srs, skill, date). */
  function retrievability(srs, dateOrSkill, maybeDate) {
    var date = isYmd(dateOrSkill) ? dateOrSkill : maybeDate;
    if (!srs || !isYmd(date) || !FS) return null;
    var f = srs.fsrs;
    if (!validFsrs(f)) return null;
    var elapsed = Math.max(0, diffDays(f.last_review, date));
    return engine(0.9).forgetting_curve(elapsed, f.stability);
  }

  function forgettingCurve(stab, maxDays, retention) {
    var s = Math.max(0.2, +stab || 1);
    var days = Math.max(1, Math.min(365, Math.round(+maxDays || 30)));
    var eng = engine(retention || 0.9);
    var pts = [];
    for (var t = 0; t <= days; t++) {
      pts.push({ day: t, r: eng.forgetting_curve(t, s) });
    }
    return pts;
  }

  function isLeech(srs) {
    if (!srs || srs.suspended) return false;
    var recent = count(srs.lapsesSinceReset);
    if (recent >= LEECH_LAPSES) return true;
    var st = stability(srs), df = difficulty(srs);
    return count(srs.lapses) >= LEECH_LAPSES && df >= 8.2 && st > 0 && st < 7;
  }

  function clearLeech(srs, today) {
    var s = normalize(srs, today);
    s.lapsesSinceReset = 0;
    if (s.fsrs && s.fsrs.difficulty > 7.5) s.fsrs.difficulty = 7.0;
    return syncLegacy(s);
  }

  /* Desirable-Difficulty Progressive Retrieval Ladder driven by unified FSRS stability:
   *   New (reps=0)     -> 'new'       (Multi-modal Encoding -> Spaced First Recall)
   *   S < 6d / Leech   -> 'recall'    (Active Meaning Retrieval)
   *   6d <= S < 21d    -> 'cloze'     (Contextualized Cloze / Phrase Chunk Reconstruction)
   *   S >= 21d         -> 'dictation' (Audio / Active Production) */
  function ladderStage(srs) {
    if (!srs || !srs.reps) return 'new';
    if (isLeech(srs) || srs.lastRating === 'again') return 'recall';
    var st = stability(srs);
    if (st < 6) return 'recall';
    if (st < 21) return 'cloze';
    return 'dictation';
  }

  function memoryTier(srs) {
    if (!srs) return 'new';
    if (srs.suspended) return 'suspended';
    if (!srs.reps) return 'new';
    var st = stability(srs);
    if (st >= 60) return 'mastered';
    if (st >= 21) return 'stable';
    if (st >= 6) return 'consolidating';
    return 'learning';
  }

  function isMastered(srs) {
    if (!srs || srs.suspended || !srs.reps) return false;
    if (srs.lastRating === 'again') return false;
    var st = stability(srs);
    return st >= 21 && (srs.reps >= 2 || srs.known || srs.delayedSuccess);
  }

  function markKnown(srs, today, word) {
    var s = normalize(srs, today);
    var days = fuzzInterval(21, String(word || '') + '|known|' + today);
    s.known = true;
    s.reps = Math.max(1, s.reps);
    s.last = today;
    s.lastScored = today;
    s.lastRating = 'easy';
    s.due = addDays(today, days);
    s.lapsesSinceReset = 0;
    s.fsrs = cleanFsrs({
      version: 6, stability: days, difficulty: 2.0,
      reps: s.reps, lapses: s.lapses,
      scheduled_days: days, last_review: today, state: 2
    });
    return syncLegacy(s);
  }

  function setSuspended(srs, on, today) {
    var s = normalize(srs, today);
    s.suspended = !!on;
    return syncLegacy(s);
  }

  function dueDate(srs) {
    if (!srs) return '';
    return isYmd(srs.due) ? srs.due : '';
  }

  function isDue(srs, today) {
    if (!srs || srs.suspended) return false;
    var d = dueDate(srs);
    return !!d && d <= today;
  }

  function dueList(vocab, today, cap) {
    var list = (vocab || []).filter(function (v) { return v && v.srs && !v.srs.suspended && v.srs.reps > 0 && isDue(v.srs, today); });
    list.sort(function (a, b) {
      var da = dueDate(a.srs), db = dueDate(b.srs);
      return da < db ? -1 : da > db ? 1 : stability(a.srs) - stability(b.srs);
    });
    return cap ? list.slice(0, cap) : list;
  }

  function forecast(vocab, today, days) {
    var out = [];
    for (var i = 0; i < days; i++) out.push({ date: addDays(today, i), count: 0 });
    (vocab || []).forEach(function (v) {
      if (!v || !v.srs || v.srs.suspended || !v.srs.reps) return;
      var due = dueDate(v.srs);
      if (!isYmd(due)) return;
      var d = Math.max(0, diffDays(today, due));
      if (d < days) out[d].count++;
    });
    return out;
  }

  function stageLabel(srs) {
    if (!srs) return '';
    if (srs.suspended) return '已暂停';
    var tier = memoryTier(srs);
    var st = Math.round(stability(srs));
    if (tier === 'new') return '待初学';
    if (tier === 'mastered') return '长期掌握 · 稳度 ' + st + '天';
    if (tier === 'stable') return '记忆稳固 · 稳度 ' + st + '天';
    if (tier === 'consolidating') return '语境巩固 · 稳度 ' + st + '天';
    return '初学记忆 · 稳度 ' + Math.max(1, st) + '天';
  }

  /* Legacy convenience shims */
  function answer(srs, correct, today) { return record(srs, { rating: correct ? 'good' : 'again', date: today }); }
  function practice(srs) { var s = normalize(srs, (srs && (srs.last || srs.added || srs.due)) || '2000-01-01'); s.qn++; return s; }
  function nextSkill(srs) { var st = ladderStage(srs); return st === 'dictation' ? 'spelling' : st === 'cloze' ? 'usage' : 'meaning'; }
  function qtype(word, srs) { return TYPES[(hash(word) + ((srs && srs.qn) || 0)) % TYPES.length]; }

  root.SRS = {
    INTERVALS: INTERVALS, MAX_STAGE: MAX_STAGE, MASTERED_INTERVAL: MASTERED_INTERVAL,
    LEECH_LAPSES: LEECH_LAPSES, TYPES: TYPES, SKILLS: SKILLS, RATINGS: RATINGS,
    HISTORY_LIMIT: HISTORY_LIMIT,
    addDays: addDays, diffDays: diffDays, isYmd: isYmd, hash: hash,
    init: init, normalize: normalize, preview: preview, record: record,
    stability: stability, difficulty: difficulty, retrievability: retrievability,
    forgettingCurve: forgettingCurve, isLeech: isLeech, clearLeech: clearLeech,
    ladderStage: ladderStage, memoryTier: memoryTier, isMastered: isMastered,
    markKnown: markKnown, setSuspended: setSuspended,
    dueDate: dueDate, isDue: isDue, dueList: dueList, forecast: forecast,
    stageLabel: stageLabel, answer: answer, practice: practice, nextSkill: nextSkill, qtype: qtype
  };
  if (typeof module !== 'undefined' && module.exports) module.exports.SRS = root.SRS;
})(typeof window !== 'undefined' ? window : globalThis);
