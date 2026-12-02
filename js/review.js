/* Scientific Vocabulary & Phrase Review (FSRS-6 DSR + Progressive 4-Stage Retrieval Ladder).
 * Features:
 *   - Live SVG Ebbinghaus / FSRS-6 Forgetting Curve & Memory Stability Dashboard
 *   - Zero-repetition daily queue (strictly due + new, zero forced padding)
 *   - 4-Stage Retrieval Ladder: Encoding -> Active Recall -> Contextual Cloze / Chunk Assembly -> Audio Production
 *   - 4-grade FSRS ratings (Again / Hard / Good / Easy) with live interval previews
 *   - Leech (顽固词) detection & scaffolding, personal mnemonic anchors, optional focused practice packs */
(function () {
  'use strict';

  var ER = window.ER, $ = ER.$, esc = ER.esc;
  var box = $('reviewBox');
  var S = null;
  var cetLists = {};
  var SESSION_KEY = 'er_review_session_v3';
  var MAX_RETRIES = 2;
  var RETRY_OFFSET = 5;

  function today() { return ER.today(); }
  function daily() {
    var d = ER.lsGet('er_daily', {});
    if (d.date !== today()) d = { date: today(), newDone: 0, reviewWords: [], introducedWords: [] };
    return d;
  }
  function saveDaily(d) { ER.lsSet('er_daily', d); if (ER.syncSoon) ER.syncSoon(); }
  function seen() { return ER.lsGet('er_cet_seen', {}); }
  function markSeen(w, how) { var s = seen(); s[w.toLowerCase()] = how; ER.lsSet('er_cet_seen', s); if (ER.syncSoon) ER.syncSoon(); }
  function shuffle(a) { a = a.slice(); for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
  function norm(s) { return String(s || '').toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, ' ').trim(); }
  function isPhrase(v) { return v && (v.type === 'phrase' || /\s/.test(String(v.word || '').trim())); }
  function tokens(s) { return String(s || '').trim().split(/\s+/).filter(Boolean); }
  function normPhrase(s) { return String(s || '').toLowerCase().replace(/[’‘`]/g, "'").replace(/[-‐–—_\/]/g, ' ').replace(/[^\p{L}\p{N}\s]+/gu, '').replace(/\s+/g, ' ').trim(); }

  function fmtDays(n) {
    if (n <= 1) return '明天';
    if (n < 30) return n + ' 天后';
    if (n < 365) return (Math.round(n / 30 * 10) / 10) + ' 个月后';
    return '1 年后';
  }

  /* ---------- Diff helpers ---------- */
  function diffHtml(user, answer) {
    var a = normPhrase(user).split(' ').filter(Boolean), b = normPhrase(answer).split(' ').filter(Boolean), m = a.length, n = b.length, L = [], i, j;
    for (i = 0; i <= m; i++) L.push(new Array(n + 1).fill(0));
    for (i = m - 1; i >= 0; i--) for (j = n - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    var ua = [], ab = []; i = 0; j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) { ua.push(esc(a[i])); ab.push(esc(b[j])); i++; j++; }
      else if (L[i + 1][j] >= L[i][j + 1]) { ua.push('<del>' + esc(a[i]) + '</del>'); i++; }
      else { ab.push('<ins>' + esc(b[j]) + '</ins>'); j++; }
    }
    for (; i < m; i++) ua.push('<del>' + esc(a[i]) + '</del>');
    for (; j < n; j++) ab.push('<ins>' + esc(b[j]) + '</ins>');
    return '<div class="diff" id="diff"><div>你的答案：' + (ua.join(' ') || '（空）') + '</div><div>正确答案：' + ab.join(' ') + '</div><div class="hint">红色 = 多写/写错 · 绿色 = 漏写</div></div>';
  }

  function letterDiff(user, answer) {
    var a = Array.from(norm(user)), b = Array.from(norm(answer)), outA = [], outB = [];
    for (var i = 0; i < Math.max(a.length, b.length); i++) {
      outA.push(a[i] === b[i] ? esc(a[i] || '') : '<del>' + esc(a[i] || '∅') + '</del>');
      outB.push(a[i] === b[i] ? esc(b[i] || '') : '<ins>' + esc(b[i] || '∅') + '</ins>');
    }
    return '<div class="diff">你的拼写：' + outA.join('') + '<br>正确拼写：' + outB.join('') + '</div>';
  }

  /* ---------- CET Wordlists & Examples ---------- */
  var CET_ORDER_SALT = 'er-cet-order-v1';
  function cetHash(w) {
    var h = 2166136261 >>> 0, s = CET_ORDER_SALT + '\0' + String(w).toLowerCase();
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h;
  }
  function cetEligible(x) {
    var w = String(x && x.word || '');
    if (w.length < 2 || /\s/.test(w)) return false;
    if (w.charAt(0) !== w.charAt(0).toLowerCase()) return false;
    return /[a-z]/.test(w);
  }
  function loadLists() {
    var src = ReviewPlan.newSource(ER.settings);
    var need = ['cet4']; if (src === 'cet46' || ER.settings.cet6) need.push('cet6');
    return Promise.all(need.map(function (l) { return ER.loadCet(l).then(function (x) { cetLists[l] = x; }).catch(function () {}); }));
  }
  function orderedPool(list, seenMap, used) {
    return (list || []).filter(function (x) {
      if (!cetEligible(x)) return false;
      var w = x.word.toLowerCase();
      return !seenMap[w] && !used[w];
    }).sort(function (a, b) {
      var ha = cetHash(a.word), hb = cetHash(b.word);
      if (ha !== hb) return ha < hb ? -1 : 1;
      return a.word.toLowerCase().localeCompare(b.word.toLowerCase());
    });
  }
  function pickNew(n, forceCet) {
    var src = ReviewPlan.newSource(ER.settings);
    if (n <= 0 || (!forceCet && src === 'vocab')) return [];
    var s = seen(), out = [], used = {};
    ER.getVocab().forEach(function (v) { used[v.word.toLowerCase()] = 1; });
    var pools = [orderedPool(cetLists.cet4, s, used)];
    if ((src === 'cet46' || (forceCet && ER.settings.cet6)) && cetLists.cet6) pools.push(orderedPool(cetLists.cet6, s, used));
    var idx = pools.map(function () { return 0; }), k = 0, guard = 0;
    while (out.length < n && guard < 20000) {
      guard++;
      var pi = k % pools.length; k++;
      var pool = pools[pi];
      while (idx[pi] < pool.length) {
        var x = pool[idx[pi]++];
        var w = x.word.toLowerCase();
        if (used[w] || s[w]) continue;
        used[w] = 1; out.push(x); break;
      }
      if (pools.every(function (p, i) { return idx[i] >= p.length; })) break;
    }
    return out;
  }
  ER.cetHash = cetHash;
  ER.cetEligible = cetEligible;
  ER.pickNewCet = function (n) { return loadLists().then(function () { return pickNew(n, true); }); };

  var exCache = {};
  function loadExamples(level) {
    var cur = exCache[level];
    if (cur && typeof cur.then !== 'function') return Promise.resolve(cur);
    if (cur && typeof cur.then === 'function') return cur;
    exCache[level] = ER.fetchJson('data/examples-' + level + '.json', 20000).then(function (d) {
      var ex = (d && d.examples) || {}; exCache[level] = ex; return ex;
    }).catch(function () { exCache[level] = {}; return {}; });
    return exCache[level];
  }
  function ensureExamples() { return Promise.all([loadExamples('cet4'), loadExamples('cet6')]); }
  function cetEntry(w) {
    var k = String(w || '').toLowerCase(), lists = [cetLists.cet4, cetLists.cet6];
    for (var i = 0; i < lists.length; i++) {
      var L = lists[i] || [];
      for (var j = 0; j < L.length; j++) if (L[j].word.toLowerCase() === k) return L[j];
    }
    return null;
  }
  function exampleLookup(w) {
    var k = String(w || '').toLowerCase(), levels = ['cet4', 'cet6'];
    for (var i = 0; i < levels.length; i++) {
      var p = exCache[levels[i]];
      if (p && typeof p.then !== 'function' && p[k]) return p[k];
    }
    return null;
  }

  var contextArticles = [], contextReady = null, translationPending = Object.create(null);
  function loadContextArticles() {
    if (contextReady) return contextReady;
    contextReady = (ER.getArticleIndex ? ER.getArticleIndex() : Promise.resolve([])).then(function (idx) {
      return Promise.all(idx.map(function (x) { return ER.fetchJson('articles/' + x.file, 15000).catch(function () { return null; }); }));
    }).then(function (a) { contextArticles = a.filter(Boolean); }, function () { contextArticles = []; });
    return contextReady;
  }

  function resolveSentence(v) {
    if (!v) return null;
    var en = String(v.sentence || '').trim(), zh = String(v.sentence_zh || '').trim(), label = '例句中文', fallback = '';
    if (en) {
      var articles = contextArticles.slice(), cur = ER.currentArticle && ER.currentArticle();
      if (cur) articles.unshift(cur);
      for (var i = 0; i < articles.length; i++) {
        var a = articles[i]; if (v.article && v.article !== a.date) continue;
        if (!fallback && Array.isArray(a.paragraphs_zh)) {
          var pi = (a.paragraphs || []).findIndex(function (p) { return p.includes(en); });
          if (pi >= 0) fallback = a.paragraphs_zh[pi] || '';
        }
        if (a.title === en || (v.article && en.length > 15 && a.title && a.title.endsWith(en))) {
          return { en: a.title, zh: a.title_zh || zh, src: '文章标题', zhLabel: '标题中文' };
        }
      }
      var lesson = ER.findSentenceLesson && ER.findSentenceLesson(en, v.article);
      if (!zh && lesson && lesson.translation) zh = lesson.translation;
      return { en: en, zh: zh, src: '阅读原句', zhLabel: label, fallbackZh: fallback };
    }
    var ce = cetEntry(v.word);
    if (ce && ce.ex) return { en: ce.ex, zh: ce.exzh || '', src: '四六级例句', zhLabel: label };
    var ex = exampleLookup(v.word);
    return ex && ex.en ? { en: ex.en, zh: ex.zh || '', src: '补充例句', zhLabel: label } : null;
  }
  ER.resolveSentence = resolveSentence;

  function sentenceChineseHtml(sent) {
    if (!sent) return '';
    return '<div class="qexzh context-zh" lang="zh-CN"' + (!sent.zh ? ' data-context-en="' + esc(sent.en) + '" data-context-fallback="' + esc(sent.fallbackZh || '') + '"' : '') + '><b>' + esc(sent.zhLabel || '例句中文') + '：</b><span>' + (sent.zh ? esc(sent.zh) : '正在补充中文…') + '</span></div>';
  }
  function fillSentenceChinese() {
    box.querySelectorAll('[data-context-en]').forEach(function (host) {
      if (host.dataset.loading) return; host.dataset.loading = 'true';
      var en = host.dataset.contextEn;
      if (!translationPending[en]) translationPending[en] = (ER.translateSentenceText ? ER.translateSentenceText(en) : Promise.resolve(null)).catch(function () { return null; });
      translationPending[en].then(function (r) {
        if (!host.isConnected) return;
        if (r && r.zh) {
          host.querySelector('b').textContent = '例句中文：'; host.querySelector('span').textContent = r.zh;
          var changed = false;
          ER.getVocab().forEach(function (v) { if (v.sentence === en && !v.sentence_zh) { v.sentence_zh = r.zh; changed = true; } });
          if (changed) ER.saveVocab();
        } else {
          if (host.dataset.contextFallback) {
            host.querySelector('b').textContent = '所在段落中文（语境参考）：';
            host.querySelector('span').textContent = host.dataset.contextFallback;
          } else {
            host.querySelector('span').textContent = '中文暂未加载成功，可直接结合英文语境作答。';
          }
        }
      });
    });
  }

  function simpleForms(word) {
    var w = String(word || ''), out = [w], low = w.toLowerCase();
    if (!/\s/.test(w) && /^[A-Za-z][A-Za-z'-]*$/.test(w)) {
      var base = low;
      ['s', 'es', 'ed', 'ing', 'er', 'est', 'ly'].forEach(function (suf) { out.push(base + suf); });
      if (base.endsWith('e')) { out.push(base + 's', base + 'd', base.slice(0, -1) + 'ing'); }
      else if (base.endsWith('y') && base.length > 2 && !/[aeiou]y$/.test(base)) {
        out.push(base.slice(0, -1) + 'ies', base.slice(0, -1) + 'ied');
      } else {
        out.push(base + 's');
        if (/[aeiou][bcdfghjklmnpqrstvwxyz]$/.test(base)) out.push(base + base.slice(-1) + 'ed', base + base.slice(-1) + 'ing');
        else out.push(base + 'ed', base + 'ing');
      }
    }
    return out;
  }

  function clozeBlank(v, sentEn) {
    var en = String(sentEn || '');
    if (!en) return null;
    var cands = [];
    if (isPhrase(v)) {
      cands.push(v.word);
      (v.forms || []).forEach(function (f) { if (/\s/.test(f)) cands.push(f); });
    } else {
      cands = cands.concat(simpleForms(v.word));
      (v.forms || []).forEach(function (f) { cands = cands.concat(simpleForms(f)); });
    }
    var seenM = {}, list = [];
    cands.forEach(function (c) { var k = c.toLowerCase(); if (!k || seenM[k]) return; seenM[k] = 1; list.push(c); });
    list.sort(function (a, b) { return b.length - a.length; });

    function maskOthers(text) {
      var re = new RegExp('(^|[^A-Za-z])(' + list.map(function (x) { return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('|') + ')(?![A-Za-z])', 'gi');
      var out = '', pos = 0;
      text.replace(re, function (all, before, wd, offset) {
        out += esc(text.slice(pos, offset + before.length)) + '<span class="cloze-echo">〔同词〕</span>';
        pos = offset + all.length; return all;
      });
      return out + esc(text.slice(pos));
    }

    for (var i = 0; i < list.length; i++) {
      var form = list[i];
      var re = new RegExp('(^|[^A-Za-z])(' + form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')(?![A-Za-z])', 'i');
      var m = re.exec(en);
      if (m) {
        var start = m.index + m[1].length, end = start + m[2].length, surface = m[2];
        var blankHtml = maskOthers(en.slice(0, start)) + '<span class="cloze-blank" id="clozeBlank">______</span>' + maskOthers(en.slice(end));
        return { form: surface, start: start, end: end, html: blankHtml, accept: surface };
      }
    }
    return null;
  }
  ER.clozeBlank = clozeBlank;

  /* ---------- Session Persistence ---------- */
  function saveSession() {
    if (!S) return;
    ER.lsSet(SESSION_KEY, { version: 3, date: today(), session: S }, true);
  }
  function clearSession() { try { localStorage.removeItem(SESSION_KEY); } catch (e) { } }
  function savedSession() {
    var d = ER.lsGet(SESSION_KEY, null);
    return d && d.version === 3 && d.date === today() && d.session && Array.isArray(d.session.queue) && d.session.idx < d.session.queue.length ? d.session : null;
  }

  function markDailyWord(v, isNew) {
    var d = daily(), k = v.word.toLowerCase();
    d.reviewWords = d.reviewWords || [];
    if (d.reviewWords.indexOf(k) < 0) d.reviewWords.push(k);
    if (isNew) {
      d.introducedWords = d.introducedWords || [];
      if (d.introducedWords.indexOf(k) < 0) { d.introducedWords.push(k); d.newDone = Math.max(+d.newDone || 0, d.introducedWords.length); }
    }
    saveDaily(d);
  }

  /* ---------- SVG Forgetting Curve Visualization ---------- */
  function forgettingCurveSvg(avgStability, targetR) {
    var W = 540, H = 190, padL = 42, padR = 16, padT = 16, padB = 28;
    var iw = W - padL - padR, ih = H - padT - padB, maxDay = 30;
    function x(day) { return (padL + (day / maxDay) * iw).toFixed(1); }
    function y(r) { return (padT + (1 - Math.max(0.4, Math.min(1, r)) - 0) / 0.6 * ih).toFixed(1); }
    function pathFor(stab) {
      var pts = SRS.forgettingCurve(stab, maxDay, targetR);
      return pts.map(function (p, i) { return (i ? 'L' : 'M') + x(p.day) + ',' + y(p.r); }).join(' ');
    }
    var yTarget = y(targetR);
    var gridY = [1.0, 0.9, 0.8, 0.7, 0.6, 0.5];
    var gridX = [0, 5, 10, 15, 20, 25, 30];

    var svg = '<svg class="fc-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="FSRS-6 遗忘曲线与记忆稳定度对比">';
    gridY.forEach(function (gv) {
      var gy = y(gv);
      svg += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy + '" stroke="#e8e4dc" stroke-width="1"/>';
      svg += '<text x="' + (padL - 6) + '" y="' + (+gy + 4) + '" text-anchor="end" fill="#7a7670" font-size="10">' + Math.round(gv * 100) + '%</text>';
    });
    gridX.forEach(function (gx) {
      var xx = x(gx);
      svg += '<text x="' + xx + '" y="' + (H - 8) + '" text-anchor="middle" fill="#7a7670" font-size="10">' + (gx === 0 ? '当天' : gx + '天') + '</text>';
    });
    // Target retention threshold line
    svg += '<line x1="' + padL + '" y1="' + yTarget + '" x2="' + (W - padR) + '" y2="' + yTarget + '" stroke="#d97706" stroke-width="1.4" stroke-dasharray="5,4"/>';

    // Reference FSRS-6 curves (Rev 1, Rev 2, Rev 3)
    svg += '<path d="' + pathFor(2.3) + '" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-dasharray="3,3"/>';
    svg += '<path d="' + pathFor(14) + '" fill="none" stroke="#3b82f6" stroke-width="2" opacity="0.85"/>';
    svg += '<path d="' + pathFor(57) + '" fill="none" stroke="#10b981" stroke-width="2" opacity="0.85"/>';
    if (avgStability && avgStability > 0) {
      svg += '<path d="' + pathFor(avgStability) + '" fill="none" stroke="#4f46e5" stroke-width="3"/>';
    }
    svg += '<text x="' + (W - padR - 4) + '" y="' + (+yTarget + 13) + '" text-anchor="end" fill="#b45309" font-size="10" font-weight="600" style="paint-order:stroke;stroke:#fcfbf9;stroke-width:4px;stroke-linejoin:round">目标保留率 ' + Math.round(targetR * 100) + '%（最佳复习点）</text>';
    svg += '</svg>';

    var legend = '<div class="fc-legend">' +
      '<span><i style="background:#94a3b8"></i>初学第 1 次 (S≈2.3天)</span>' +
      '<span><i style="background:#3b82f6"></i>复习第 2 次 (S≈14天)</span>' +
      '<span><i style="background:#10b981"></i>复习第 3 次 (S≈57天)</span>' +
      (avgStability > 0 ? '<span><i style="background:#4f46e5"></i><b>你的词库均值 (S=' + avgStability + '天)</b></span>' : '') +
      '</div>';
    return svg + legend;
  }

  function forecastChartHtml(fc) {
    var max = Math.max(5, Math.max.apply(null, fc.map(function (d) { return d.count; })));
    var wk = '日一二三四五六';
    return '<div class="fc-bars">' + fc.map(function (d, i) {
      var dt = new Date(d.date + 'T00:00:00Z');
      var pct = Math.round((d.count / max) * 100);
      return '<div class="fc-bar-col' + (i === 0 ? ' is-today' : '') + '" title="' + d.date + '：' + d.count + ' 词">' +
        '<span class="fc-bar-num">' + (d.count || '') + '</span>' +
        '<div class="fc-bar-track"><i style="height:' + (d.count ? Math.max(8, pct) : 0) + '%"></i></div>' +
        '<span class="fc-bar-day">' + (i === 0 ? '今' : d.date.slice(8)) + '</span>' +
        '<span class="fc-bar-wk">' + wk[dt.getUTCDay()] + '</span></div>';
    }).join('') + '</div>';
  }

  function scienceGuideHtml() {
    return '<div class="science-guide">' +
      '<p class="hint">这套复习系统完全重构自认知心理学与二语习得（SLA）的核心实证研究，彻底解决“每天死磕同一批词”的问题：</p>' +
      '<ol class="science-list">' +
      '<li><b>Ebbinghaus (1885) &amp; FSRS-6 DSR 模型（Ye, Su &amp; Cao, KDD 2022）</b>：记忆不是固定 1-2-4-7 天，而是由 <b>难度 D · 稳定度 S · 可提取率 R</b> 决定。系统只在你的回忆概率快跌破目标保留率（默认 90%）时才把词推回眼前，同时加入防扎堆微扰（Fuzz），让同一天学的词自然错开，<b>绝不用未到期的词硬凑每日数量</b>。</li>' +
      '<li><b>间距效应元分析（Cepeda et al., 2006, <i>Psychol. Bull.</i>; Nakata, 2015, <i>SSLA</i>）</b>：综合 317 项实验发现，复习间隔必须随记忆稳固度拉长；对尚未遗忘的词过度重复几乎不增加长期记忆。本系统完成今日到期词 + 新词即收工，把省下的时间留给真实阅读。</li>' +
      '<li><b>提取练习效应（Roediger &amp; Karpicke, 2006, <i>Psychol. Sci.</i>）</b>：主动回忆比反复看释义强得多。每张卡片先隐藏答案，逼迫大脑主动提取，再通过 <code>1 忘了 / 2 模糊 / 3 想起 / 4 秒懂</code> 精准校准遗忘曲线。</li>' +
      '<li><b>必要难度与交错学习（Bjork &amp; Bjork, 1992/2011; Kornell &amp; Bjork, 2008）</b>：不再用一个词的三个子时钟连续三天骚扰你，而是根据统一稳定度 S 自动升级任务阶梯：<b>🌱 初识编码 → 🧠 词义提取（S&lt;6天）→ 🧩 语境填空/词块重组（6–21天）→ 🎧 听音拼写（S≥21天）</b>，并在单轮中将单词、短语与新旧词自然交错。</li>' +
      '<li><b>投入量假说与词块法（Laufer &amp; Hulstijn, 2001; Paul Nation, 2001/2013）</b>：短语不再强制盲听硬拼，而是采用「阅读原句语境填空 + 词块顺序重组」；遇到遗忘 ≥3 次的「顽固词」，自动触发降阶脚手架并鼓励写一句个人联想/例句钩子，大幅提升深层加工。</li>' +
      '</ol></div>';
  }

  /* ---------- Dashboard ---------- */
  function renderHome(msg) {
    if (ER.stopWordAudio) ER.stopWordAudio();
    S = null;
    var v = ER.getVocab(), t = today(), d = daily();
    var p = ReviewPlan.plan(v, t, ER.settings, d);
    var resume = savedSession();
    var st = p.stats, tiers = st.tiers;
    var activeTotal = Math.max(1, v.length - tiers.suspended);
    var latestArt = ER.currentArticle && ER.currentArticle();
    var latestArtDate = latestArt ? latestArt.date : '';
    var packs = {
      leech: ReviewPlan.extraPack(v, t, 'leech', 10).length,
      phrase: ReviewPlan.extraPack(v, t, 'phrase', 10).length,
      article: latestArtDate ? ReviewPlan.extraPack(v, t, 'article', 10, latestArtDate).length : 0,
      at_risk: ReviewPlan.extraPack(v, t, 'at_risk', 10).length
    };

    var seenMap = seen();
    var oldKnown = Object.keys(seenMap).filter(function (w) { return seenMap[w] === 'known' && !ER.findWord(w); }).length;
    var curMode = ReviewPlan.mode(ER.settings);
    var curRet = ReviewPlan.retention(ER.settings);
    var curLimit = ER.settings.reviewLimit === 0 ? 0 : ReviewPlan.limit(ER.settings);

    var h = '<div class="card review-hero">';
    h += '<div class="rv-head"><div><h2 class="hero-title">今日科学记忆</h2><span class="muted">FSRS-6 遗忘曲线调度 · ' + esc(t) + '</span></div>' +
      '<button type="button" id="btnScienceGuide" class="ghost-btn">🧠 记忆科学原理</button></div>';
    if (msg) h += msg;

    var savedNewCount = p.introductions.length;
    var unlearnedLater = Math.max(0, p.unlearned - savedNewCount);
    var newSub = '';
    if (p.newSource === 'vocab') {
      if (savedNewCount && unlearnedLater) newSub = '来自生词本（另有 ' + unlearnedLater + ' 词待后续初学）';
      else if (savedNewCount) newSub = '全部来自你的生词本';
      else if (p.unlearned > 0 && p.newLimit === 0) newSub = '生词本有 ' + p.unlearned + ' 词待初学（已暂停新词）';
      else newSub = '仅从生词本选词 · 暂无待初学新词';
    } else {
      if (savedNewCount && p.cetSlots) newSub = '含 ' + savedNewCount + ' 个生词本 + ' + p.cetSlots + ' 个' + (p.newSource === 'cet46' ? '四六级' : '四级');
      else if (savedNewCount) newSub = '含 ' + savedNewCount + ' 个你的生词本收藏';
      else newSub = p.newSource === 'cet46' ? '来自四六级词库' : '来自四级词库';
    }
    h += '<div class="kpi-grid">' +
      '<div class="kpi is-due"><b id="statDue">' + p.dueSelected + '</b><span>今日到期复习</span><small>' + (p.backlog ? '另有 ' + p.backlog + ' 词待后续消化' : '未到期词不重复打扰') + '</small></div>' +
      '<div class="kpi is-new"><b id="statNew">' + p.newScheduled + '</b><span>今日新词/短语</span><small>' + newSub + '</small></div>' +
      '<div class="kpi is-done"><b id="statTodayDone">' + p.used + '</b><span>今日已完成</span><small>词库共 ' + v.length + ' 词（短语 ' + st.phrases + '）</small></div>' +
      '</div>';

    h += '<div class="row hero-actions">';
    if (resume) {
      h += '<button class="primary big" id="btnResume">继续刚才的复习（剩余 ' + (resume.queue.length - resume.idx) + ' 步）→</button>';
      h += '<button id="btnStart">重新开始今日计划</button>';
    } else if (p.scheduled > 0) {
      h += '<button class="primary big" id="btnStart">开始今日学习（' + p.scheduled + ' 词）→</button>';
    } else {
      h += '<div class="done-banner">🎉 今日 FSRS 计划已全部完成！所有已学词汇都在最佳记忆区间内，无需强行刷旧词。</div>';
    }
    if (p.backlog > 0) {
      h += '<button id="btnSpreadBacklog" class="warn-btn" title="把超出今日上限的逾期旧词均匀分散到未来 5 天，避免积压焦虑">📦 一键分散 ' + p.backlog + ' 个逾期词</button>';
    }
    h += '</div>';

    h += '<div class="review-settings">' +
      '<label>训练阶梯 <select id="optReviewMode">' +
      '<option value="adaptive"' + (curMode === 'adaptive' ? ' selected' : '') + '>🎯 科学阶梯（按稳定度自动进阶）</option>' +
      '<option value="recall"' + (curMode === 'recall' ? ' selected' : '') + '>🧠 词义主动回忆（轻快高效）</option>' +
      '<option value="context"' + (curMode === 'context' ? ' selected' : '') + '>🧩 语境填空与短语词块</option>' +
      '<option value="dictation"' + (curMode === 'dictation' ? ' selected' : '') + '>🎧 听音拼写强化</option>' +
      '</select></label>' +
      '<label>目标保留率 <select id="optRetention">' +
      '<option value="0.85"' + (curRet === 0.85 ? ' selected' : '') + '>85% · 轻松省时</option>' +
      '<option value="0.9"' + (curRet === 0.9 ? ' selected' : '') + '>90% · 科学均衡（推荐）</option>' +
      '<option value="0.92"' + (curRet === 0.92 ? ' selected' : '') + '>92% · 考前冲刺</option>' +
      '</select></label>' +
      '<label>每日新词 <select id="optNewPer">' + [0, 5, 10, 15, 20, 30, 999].map(function (n) { return '<option value="' + n + '"' + (p.newLimit === n ? ' selected' : '') + '>' + (n === 999 ? '不限' : n + ' 词') + '</option>'; }).join('') + '</select></label>' +
      '<label>新词来源 <select id="optNewSource">' +
      '<option value="vocab"' + (p.newSource === 'vocab' ? ' selected' : '') + '>仅生词本（推荐）</option>' +
      '<option value="cet4"' + (p.newSource === 'cet4' ? ' selected' : '') + '>生词本 + 四级词库</option>' +
      '<option value="cet46"' + (p.newSource === 'cet46' ? ' selected' : '') + '>生词本 + 四六级词库</option>' +
      '</select></label>' +
      '<label>复习上限 <select id="optReviewLimit">' + [15, 25, 40, 60, 80, 100, 0].map(function (n) { return '<option value="' + n + '"' + (curLimit === n ? ' selected' : '') + '>' + (n === 0 ? '不限' : n + ' 词') + '</option>'; }).join('') + '</select></label>' +
      '</div>';

    h += '<div id="scienceGuideBox" class="science-drawer" hidden>' + scienceGuideHtml() + '</div>';
    if (oldKnown) {
      h += '<div class="known-recover"><span>旧版有 ' + oldKnown + ' 个曾标记「我认识」的词。</span> <button id="btnRestoreKnown">恢复为低频抽查（21天）</button></div>';
    }
    h += '</div>';

    /* ---- Memory Health & Forgetting Curve Card ---- */
    h += '<div class="card memory-dashboard">' +
      '<div class="rv-head"><h3 class="card-title" style="margin:0">📈 遗忘曲线与记忆健康度</h3>' +
      '<span class="muted">' + (st.learned ? '平均稳定度 <b>' + st.avgStability + ' 天</b> · 当前即时保留率 <b>' + (st.avgRetrievability != null ? st.avgRetrievability + '%' : '—') + '</b>' : '完成首批复习后将实时绘制你的专属遗忘曲线') + '</span></div>' +
      forgettingCurveSvg(st.avgStability, curRet);

    var segs = [
      { cls: 't-new', label: '待初学', n: tiers.new },
      { cls: 't-learn', label: '初学 (<6天)', n: tiers.learning },
      { cls: 't-cons', label: '语境巩固 (6–21天)', n: tiers.consolidating },
      { cls: 't-stab', label: '较稳固 (21–60天)', n: tiers.stable },
      { cls: 't-mast', label: '长期掌握 (≥60天)', n: tiers.mastered }
    ];
    h += '<div class="tier-bar" aria-label="词汇记忆稳固度分布">' +
      segs.map(function (s) { return s.n ? '<i class="' + s.cls + '" style="width:' + (s.n / activeTotal * 100).toFixed(2) + '%" title="' + s.label + '：' + s.n + ' 词"></i>' : ''; }).join('') +
      '</div><div class="tier-legend">' +
      segs.map(function (s) { return '<span><i class="' + s.cls + '"></i>' + s.label + ' <b>' + s.n + '</b></span>'; }).join('') +
      (tiers.suspended ? '<span><i class="t-susp"></i>已暂停 <b>' + tiers.suspended + '</b></span>' : '') +
      '</div>';

    if (st.leeches > 0) {
      h += '<div class="leech-banner"><div><b>⚠️ 发现 ' + st.leeches + ' 个顽固词（遗忘 ≥ 3 次）</b><p class="hint" style="margin:2px 0 0">心理学研究表明，对顽固词继续机械重复只会消耗精力。建议进入急救模式，降阶并补充一句个人联想。</p></div>' +
        '<button class="primary" data-extra="leech">顽固词急救 →</button></div>';
    }
    h += '</div>';

    /* ---- Optional Focused Practice Packs ---- */
    h += '<div class="card extra-packs">' +
      '<div class="rv-head"><h3 class="card-title" style="margin:0">🎯 专项巩固（选做 · 不打乱 FSRS 计划）</h3><span class="hint">仅在你想额外加练时点击</span></div>' +
      '<div class="pack-grid">' +
      '<button class="pack-btn" data-extra="leech"' + (!packs.leech ? ' disabled' : '') + '><b>⚠️ 顽固词急救</b><span>' + (packs.leech ? packs.leech + ' 词待拆解' : '暂无顽固词') + '</span></button>' +
      '<button class="pack-btn" data-extra="phrase"' + (!packs.phrase ? ' disabled' : '') + '><b>🧩 短语与词块</b><span>' + (packs.phrase ? packs.phrase + ' 条语境/重组' : '阅读时拖选短语收藏') + '</span></button>' +
      '<button class="pack-btn" data-extra="at_risk"' + (!packs.at_risk ? ' disabled' : '') + '><b>🔮 考前防遗忘</b><span>' + (packs.at_risk ? '未来3天将跌破90%的 ' + packs.at_risk + ' 词' : '近期记忆都很稳固') + '</span></button>' +
      '<button class="pack-btn" data-extra="article"' + (!packs.article ? ' disabled' : '') + '><b>📰 当前文章词</b><span>' + (packs.article ? packs.article + ' 个本篇收藏词' : '先去今日阅读收藏词汇') + '</span></button>' +
      '</div></div>';

    /* ---- 14-Day True Workload Forecast ---- */
    var fc = ReviewPlan.forecast(v, t, ER.settings, 14, d);
    h += '<div class="card"><div class="rv-head"><h3 class="card-title" style="margin:0">📅 未来 14 天真实到期分布</h3><span class="hint">按每个词的 FSRS 稳定度自然错开，不含新词</span></div>' +
      forecastChartHtml(fc) + '</div>';

    box.innerHTML = h;

    $('btnScienceGuide').onclick = function () {
      var dr = $('scienceGuideBox');
      dr.hidden = !dr.hidden;
      this.textContent = dr.hidden ? '🧠 记忆科学原理' : '收起科学原理';
    };
    if ($('btnStart')) $('btnStart').onclick = function () { startSession(null); };
    if ($('btnResume')) $('btnResume').onclick = function () {
      S = resume; box.innerHTML = '<div class="card"><span class="spinner"></span>正在恢复刚才的进度…</div>';
      Promise.all([loadLists(), ensureExamples(), loadContextArticles()]).then(next).catch(function () { renderHome('<p class="err">恢复失败，请重试。</p>'); });
    };
    if ($('btnSpreadBacklog')) $('btnSpreadBacklog').onclick = function () {
      var moved = ReviewPlan.spreadBacklog(ER.getVocab(), today(), 5, Math.min(20, p.limit));
      if (moved) { ER.saveVocab(); clearSession(); renderHome('<p class="feedback ok">✓ 已将 ' + moved + ' 个逾期积压词平滑分散到未来 5 天，保留了原有的记忆稳定度！</p>'); }
    };
    $('optReviewMode').onchange = function () { ER.settings.reviewMode = this.value; ER.saveSettings(); clearSession(); renderHome(); };
    $('optRetention').onchange = function () { ER.settings.retention = +this.value; ER.saveSettings(); renderHome(); };
    $('optNewPer').onchange = function () { ER.settings.newPerDay = +this.value; ER.saveSettings(); clearSession(); ER.updateBadge(); renderHome(); };
    $('optNewSource').onchange = function () { ER.settings.newSource = this.value; ER.settings.cet6 = this.value === 'cet46'; ER.saveSettings(); clearSession(); ER.updateBadge(); renderHome(); };
    $('optReviewLimit').onchange = function () { ER.settings.reviewLimit = +this.value; ER.saveSettings(); clearSession(); ER.updateBadge(); renderHome(); };

    box.querySelectorAll('[data-extra]').forEach(function (btn) {
      btn.onclick = function () { startExtraSession(btn.dataset.extra); };
    });

    if (oldKnown && $('btnRestoreKnown')) {
      $('btnRestoreKnown').onclick = function () {
        this.disabled = true;
        Promise.all(['cet4', 'cet6'].map(function (l) { return ER.loadCet(l).then(function (a) { cetLists[l] = a; return a; }); })).then(function (lists) {
          var n = ER.restoreKnownWords([].concat.apply([], lists));
          renderHome('<p class="feedback ok">✓ 已恢复 ' + n + ' 个词，21 天后低频抽查。</p>');
        }).catch(function () { renderHome('<p class="err">词库载入失败，请重试。</p>'); });
      };
    }
  }

  /* ---------- Build Interleaved, Spaced Queue ---------- */
  function buildSpacedQueue(dueItems, newEntries, isPractice) {
    var dueSteps = dueItems.map(function (v) {
      return { kind: 'test', word: v.word, isNew: false, practice: !!isPractice, retry: 0 };
    });
    var encodeSteps = newEntries.map(function (x) {
      return { kind: 'encode', word: x.word, cet: x.cet || null, practice: !!isPractice };
    });
    var firstCheckSteps = newEntries.map(function (x) {
      return { kind: 'test', word: x.word, isNew: true, practice: !!isPractice, retry: 0 };
    });

    // Interleave encoding cards with due reviews, placing each new word's first check >= 3-5 cards later!
    var queue = [];
    var pendingChecks = []; // [{ item, readyAt }]
    var di = 0, ei = 0;

    function flushReadyChecks(force) {
      while (pendingChecks.length && (force || pendingChecks[0].readyAt <= queue.length)) {
        queue.push(pendingChecks.shift().item);
      }
    }

    while (di < dueSteps.length || ei < encodeSteps.length) {
      flushReadyChecks(false);
      // 2 due items per 1 new encoding card for comfortable interleaving
      for (var k = 0; k < 2 && di < dueSteps.length; k++) {
        queue.push(dueSteps[di++]);
        flushReadyChecks(false);
      }
      if (ei < encodeSteps.length) {
        queue.push(encodeSteps[ei]);
        pendingChecks.push({ item: firstCheckSteps[ei], readyAt: queue.length + 4 });
        ei++;
      }
    }
    flushReadyChecks(true);
    return queue;
  }

  function startSession() {
    box.innerHTML = '<div class="card"><p class="muted"><span class="spinner"></span>正在按遗忘曲线编排今日队列…</p></div>';
    Promise.all([loadLists(), ensureExamples(), loadContextArticles()]).then(function () {
      var t = today(), p = ReviewPlan.plan(ER.getVocab(), t, ER.settings, daily());
      var cetNew = p.cetSlots > 0 ? pickNew(p.cetSlots).map(function (x) { return { word: x.word, cet: x }; }) : [];
      var savedNew = p.introductions.map(function (v) { return { word: v.word, cet: null }; });
      var newEntries = savedNew.concat(cetNew);
      var q = buildSpacedQueue(p.dueItems, newEntries, false);
      if (!q.length) {
        clearSession();
        renderHome('<p class="feedback ok">🎉 今日计划已全部完成，明天再按遗忘曲线回来复习吧！</p>');
        return;
      }
      S = {
        date: t, mode: ReviewPlan.mode(ER.settings), practice: false, label: '今日 FSRS 复习',
        queue: q, idx: 0, totalTargets: p.dueItems.length + newEntries.length,
        counts: { again: 0, hard: 0, good: 0, easy: 0, known: 0, suspended: 0 },
        outcomes: [] // [{word, rating, nextDays, due, stage}]
      };
      saveSession();
      next();
    }).catch(function (e) {
      renderHome('<p class="err">准备失败：' + esc(e.message || e) + '。请通过 http(s) 访问网站后重试。</p>');
    });
  }

  function startExtraSession(kind) {
    var labels = { leech: '顽固词急救', phrase: '短语与词块专练', article: '当前文章词汇巩固', at_risk: '考前防遗忘预热' };
    box.innerHTML = '<div class="card"><p class="muted"><span class="spinner"></span>正在准备专项练习…</p></div>';
    Promise.all([loadLists(), ensureExamples(), loadContextArticles()]).then(function () {
      var t = today(), art = ER.currentArticle && ER.currentArticle();
      var items = ReviewPlan.extraPack(ER.getVocab(), t, kind, 10, art && art.date);
      if (!items.length) { renderHome('<p class="hint">该专项暂时没有可练习的词条。</p>'); return; }
      var q = items.map(function (v) { return { kind: 'test', word: v.word, isNew: false, practice: true, extraKind: kind, retry: 0 }; });
      S = {
        date: t, mode: kind === 'phrase' ? 'context' : ReviewPlan.mode(ER.settings),
        practice: true, label: labels[kind] || '专项巩固',
        queue: q, idx: 0, totalTargets: items.length,
        counts: { again: 0, hard: 0, good: 0, easy: 0, known: 0, suspended: 0 },
        outcomes: []
      };
      next();
    }).catch(function (e) { renderHome('<p class="err">加载失败：' + esc(e.message || e) + '</p>'); });
  }

  /* ---------- Choose Progressive Task Type ---------- */
  function chooseTask(v, it) {
    if (it.keepTask) return it.keepTask;
    var ph = isPhrase(v), wordCount = tokens(v.word).length;
    var sent = resolveSentence(v);
    var hasCloze = !!(sent && clozeBlank(v, sent.en));
    var m = S ? S.mode : ReviewPlan.mode(ER.settings);

    if (it.extraKind === 'leech') return 'recall';
    if (it.extraKind === 'phrase') return (ph && wordCount >= 3) ? 'chunk' : (hasCloze ? 'cloze' : 'recall');
    if (m === 'recall') return 'recall';
    if (m === 'context') {
      if (ph && wordCount > 4) return 'chunk';
      if (hasCloze) return 'cloze';
      return ph && wordCount >= 3 ? 'chunk' : 'recall';
    }
    if (m === 'dictation') {
      return (ph && wordCount > 4) ? 'chunk' : 'spell';
    }

    // Adaptive 4-Stage Scientific Retrieval Ladder (driven by unified FSRS stability)
    if (it.isNew) return 'recall';
    var stage = SRS.ladderStage(v.srs);
    if (stage === 'recall') return 'recall';
    if (stage === 'cloze') {
      if (ph) {
        if (wordCount > 4) return 'chunk';
        return hasCloze ? 'cloze' : (wordCount >= 3 ? 'chunk' : 'recall');
      }
      return hasCloze ? 'cloze' : 'recall';
    }
    if (stage === 'dictation') {
      return (ph && wordCount > 4) ? 'chunk' : 'spell';
    }
    return 'recall';
  }

  function taskMeta(task, v, it) {
    var ph = isPhrase(v);
    var map = {
      encode: { badge: '🌱 新词编码', skill: 'meaning' },
      recall: { badge: ph ? '🧠 短语词义提取' : '🧠 词义主动提取', skill: 'meaning' },
      cloze:  { badge: ph ? '🧩 短语语境填空' : '🧩 语境深度填空', skill: 'usage' },
      chunk:  { badge: '🧱 短语词块重组', skill: 'usage' },
      spell:  { badge: ph ? '🎧 短语听音产出' : '🎧 听音拼写产出', skill: 'spelling' }
    };
    return map[task] || map.recall;
  }

  /* ---------- Session Navigation ---------- */
  function next() {
    if (ER.stopWordAudio) ER.stopWordAudio();
    if (!S) return renderHome();
    if (S.date !== today()) { clearSession(); renderHome('<p class="hint">已进入新的一天，已为你按最新遗忘曲线重新编排。</p>'); return; }
    while (S.idx < S.queue.length) {
      var cur = S.queue[S.idx];
      if (cur.done) { S.idx++; continue; }
      if (cur.kind === 'test') {
        var found = ER.findWord(cur.word);
        if (!found || found.srs.suspended) { S.idx++; continue; }
      }
      break;
    }
    if (S.idx >= S.queue.length) return summary(false);
    if (!S.practice) saveSession();
    var it = S.queue[S.idx];
    if (it.kind === 'encode') renderEncode(it);
    else renderTest(it);
    window.scrollTo(0, 0);
  }

  function advance() { if (!S) return; S.idx++; if (!S.practice) saveSession(); next(); }

  function progressHtml(v, it) {
    var total = S.queue.length, done = S.idx;
    var pct = Math.round((done / Math.max(1, total)) * 100);
    var memPill = '';
    if (v && v.srs && v.srs.reps > 0) {
      var st = Math.round(SRS.stability(v.srs) * 10) / 10;
      var r = SRS.retrievability(v.srs, today());
      var leech = SRS.isLeech(v.srs);
      memPill = '<span class="mem-pill' + (leech ? ' is-leech' : '') + '">' +
        (leech ? '⚠️ 顽固词 · 降阶巩固' : '稳定度 ' + st + '天' + (r != null ? ' · 保留率 ' + Math.round(r * 100) + '%' : '')) +
        '</span>';
    }
    return '<div class="rv-head session-bar">' +
      '<div class="session-meta"><span class="session-title">' + esc(S.label) + (S.practice ? '（不改排期）' : '') + '</span>' +
      '<span class="muted">' + (done + 1) + ' / ' + total + '</span>' + memPill + '</div>' +
      '<div class="session-ops">' +
      (v && !S.practice ? '<button type="button" id="btnSuspend" class="ghost-btn" title="标记为太熟或暂不复习，以后可在生词本恢复">⏸ 暂停此词</button>' : '') +
      '<button type="button" id="btnQuit">暂停退出</button></div></div>' +
      '<div class="progress"><i style="width:' + pct + '%"></i></div>';
  }

  function bindHeaderActions(v, it) {
    $('btnQuit').onclick = function () { if (!S.practice) saveSession(); summary(true); };
    if ($('btnSuspend') && v) {
      $('btnSuspend').onclick = function () {
        v.srs = SRS.setSuspended(v.srs, true, today());
        ER.saveVocab();
        S.counts.suspended++;
        S.queue.forEach(function (q) { if (norm(q.word) === norm(v.word)) q.done = true; });
        ER.toast('已暂停「' + v.word + '」，可在生词本随时恢复');
        advance();
      };
    }
  }

  /* ---------- Shared Memory Card & Mnemonic Anchor ---------- */
  function memoryCardHtml(v, it) {
    var sent = resolveSentence(v), chunk = '';
    if (v.collocation) chunk = String(v.collocation);
    else if (sent) {
      var hit = clozeBlank(v, sent.en);
      if (hit) {
        var before = sent.en.slice(0, hit.start).trim().split(/\s+/).slice(-2).join(' ');
        var after = sent.en.slice(hit.end).trim().split(/\s+/).slice(0, 2).join(' ');
        chunk = (before + ' ' + hit.form + ' ' + after).trim();
      }
    }
    var leech = SRS.isLeech(v.srs);
    var h = '<div class="memory-card">';
    h += '<div class="mc-head"><span class="answer">' + esc(v.word) + '</span>' +
      '<span class="ipa">' + esc(ER.fmtIpa(v.phonetic)) + '</span>' +
      '<button type="button" class="icon-say" data-say-word="' + esc(v.word) + '" title="再听发音">🔊</button></div>';
    h += '<div class="memory-meaning">' + esc(v.zh || v.en || '暂无中文释义') + '</div>';
    if (chunk) h += '<div class="memory-chunk"><span>' + (isPhrase(v) ? '短语语块' : '搭配语境片段') + '</span>' + esc(chunk) + '</div>';
    if (sent) h += '<div class="qex">' + esc(sent.en) + '</div>' + sentenceChineseHtml(sent);
    if (leech) {
      h += '<div class="leech-tip">⚠️ <b>顽固词提示</b>：你已忘记此词 ' + v.srs.lapses + ' 次。根据「投入量假说」，写一句你自己的场景联想或造句，记忆牢固度可翻倍：</div>';
    }
    h += '<div class="mnemonic-box">' +
      '<label for="mnemonicInput">💡 个人记忆钩子 / 联想笔记（自动保存）</label>' +
      '<input type="text" id="mnemonicInput" value="' + esc(v.note || '') + '" placeholder="例如：词根联想、易混词对比、自己造的一句短句…">' +
      '</div>';
    if (it && it.diff) h += it.diff;
    h += '</div>';
    return h;
  }

  function bindMemoryCard(v) {
    fillSentenceChinese();
    box.querySelectorAll('[data-say-word]').forEach(function (b) {
      b.onclick = function () { ER.speak(v.word, v.audio); };
    });
    var mi = $('mnemonicInput');
    if (mi) {
      mi.onchange = function () {
        var val = mi.value.trim();
        if (val !== (v.note || '')) {
          v.note = val;
          ER.saveVocab();
          ER.toast('已保存记忆钩子');
        }
      };
    }
  }

  /* ---------- 4-Button FSRS Rating Bar with Live Interval Preview ---------- */
  function ratingBarHtml(v, it, defaultRating, allowOverride) {
    if (S.practice) {
      return '<div class="fsrs-ratings practice-ratings">' +
        '<button type="button" data-rate="again" class="r-again"><b>没记住</b><small>稍后再看</small></button>' +
        '<button type="button" data-rate="good" class="r-good is-rec"><b>记住了</b><small>继续下一词</small></button>' +
        '</div><p class="hint">专项加练模式：不改变此词的 FSRS 复习排期。</p>';
    }
    var prev = SRS.preview(v.srs, today(), ReviewPlan.retention(ER.settings), v.word);
    var alreadyScored = v.srs.lastScored === today();
    function label(r, text, keyNum) {
      var sub = alreadyScored
        ? (r === 'again' ? '明天再验' : '本轮巩固')
        : (r === 'again' ? '明天 + 本轮再练' : fmtDays(prev[r].days));
      if (it.assisted && (r === 'good' || r === 'easy') && !alreadyScored) {
        var eff = r === 'easy' ? 'good' : 'hard';
        sub = '提示后 · ' + fmtDays(prev[eff].days);
      }
      var rec = defaultRating === r ? ' is-rec' : '';
      return '<button type="button" data-rate="' + r + '" class="r-' + r + rec + '">' +
        '<kbd>' + keyNum + '</kbd><b>' + text + '</b><small>' + esc(sub) + '</small></button>';
    }
    var hint = allowOverride
      ? '<p class="hint">按 <kbd>1</kbd>–<kbd>4</kbd> 评分（或直接按 <kbd>Enter</kbd> 确认推荐评分）；若仅拼写小笔误可改选「模糊」。</p>'
      : '<p class="hint">诚实评分让 FSRS 遗忘曲线越来越懂你 · 快捷键 <kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> <kbd>4</kbd></p>';
    return '<div class="fsrs-ratings" id="ratingBar">' +
      label('again', '忘了', 1) +
      label('hard', '模糊', 2) +
      label('good', '想起', 3) +
      label('easy', '秒懂', 4) +
      '</div>' + hint;
  }

  function bindRatingBar(it, v) {
    box.querySelectorAll('[data-rate]').forEach(function (b) {
      b.onclick = function () {
        if (it.done) return;
        commitRating(it, v, b.dataset.rate);
      };
    });
  }

  /* ---------- Commit FSRS Rating & Spaced Intra-Session Retry ---------- */
  function commitRating(it, v, rating) {
    if (it.done || !S) return;
    it.done = true;
    var meta = taskMeta(it.task || 'recall', v, it);
    var wasScored = v.srs.lastScored === today();

    v.srs = SRS.record(v.srs, {
      rating: rating,
      date: today(),
      retention: ReviewPlan.retention(ER.settings),
      word: v.word,
      skill: meta.skill,
      task: it.task || 'recall',
      mode: S.mode,
      practice: !!S.practice,
      assisted: !!it.assisted,
      self: it.task === 'recall',
      response: it.response
    });

    if (!S.practice) {
      markDailyWord(v, !!it.isNew);
    }

    var live = ER.findWord(v.word);
    if (live && live !== v) live.srs = v.srs;
    ER.saveVocab();

    S.counts[rating] = (S.counts[rating] || 0) + 1;
    var nextDays = SRS.diffDays(today(), v.srs.due);
    if (!wasScored || S.practice) {
      var existing = S.outcomes.find(function (o) { return norm(o.word) === norm(v.word); });
      if (!existing) {
        S.outcomes.push({ word: v.word, rating: rating, nextDays: nextDays, due: v.srs.due, stability: Math.round(SRS.stability(v.srs) * 10) / 10 });
      }
    }

    // Bounded spaced retry inside the session (NEVER infinite!)
    if (rating === 'again' && (it.retry || 0) < MAX_RETRIES) {
      var insertPos = Math.min(S.queue.length, S.idx + 1 + RETRY_OFFSET);
      S.queue.splice(insertPos, 0, {
        kind: 'test',
        word: v.word,
        isNew: false,
        practice: !!S.practice,
        extraKind: it.extraKind,
        retry: (it.retry || 0) + 1,
        keepTask: it.task === 'spell' && (it.retry || 0) >= 1 ? 'recall' : it.task
      });
      ER.toast('已安排 ' + Math.min(RETRY_OFFSET, S.queue.length - S.idx - 1) + ' 词后再次隔开巩固');
    } else if (!S.practice && rating !== 'again') {
      ER.toast('✓ 已排期：' + fmtDays(nextDays) + '再复习');
    }

    if (!S.practice) saveSession();
    advance();
  }

  /* ---------- Stage 0: Multi-Modal Encoding Card ---------- */
  function renderEncode(it) {
    var v = ER.findWord(it.word), x = it.cet;
    if (!v && x) {
      v = ER.addWord({ word: x.word, phonetic: x.phonetic, zh: x.zh, sentence: x.ex, sentence_zh: x.exzh, source: x.level });
      markSeen(x.word, 'learn');
    }
    if (!v) { it.done = true; advance(); return; }

    var h = '<div class="card study-card">' + progressHtml(v, it) +
      '<div class="qcard" id="qCard" data-type="encode">' +
      '<span class="qtype newcard">' + (x ? '🌱 新词编码 · 四六级' : '🌱 新词编码 · 你的收藏') + '</span>' +
      memoryCardHtml(v, it) +
      '<p class="hint">先听发音、看原句并抓住核心意思；几张卡片后会对你进行首次主动提取检测。</p>' +
      '<div class="row recall-actions">' +
      '<button type="button" id="btnSay">🔊 再听发音</button>' +
      '<button type="button" class="primary big" id="btnGotIt">记住印象，稍后检测 →</button>' +
      '<button type="button" id="btnKnown" class="ghost-btn">已很熟（21天后抽查）</button>' +
      '</div></div></div>';

    box.innerHTML = h;
    bindHeaderActions(v, it);
    bindMemoryCard(v);
    $('btnSay').onclick = function () { ER.speak(v.word, v.audio); };
    $('btnGotIt').onclick = function () { it.done = true; advance(); };
    $('btnKnown').onclick = function () {
      v.srs = SRS.markKnown(v.srs, today(), v.word);
      if (!S.practice) markDailyWord(v, true);
      ER.saveVocab();
      markSeen(v.word, 'learn');
      it.done = true;
      S.counts.known++;
      S.outcomes.push({ word: v.word, rating: 'easy', nextDays: SRS.diffDays(today(), v.srs.due), due: v.srs.due, stability: Math.round(SRS.stability(v.srs)) });
      S.queue.forEach(function (q) { if (q.kind === 'test' && norm(q.word) === norm(v.word)) q.done = true; });
      ER.toast('已标记熟悉，' + fmtDays(SRS.diffDays(today(), v.srs.due)) + '抽查');
      advance();
    };
    ER.speak(v.word, v.audio);
  }

  /* ---------- Dispatch Test Card ---------- */
  function renderTest(it) {
    var v = ER.findWord(it.word);
    if (!v) { it.done = true; advance(); return; }
    var task = chooseTask(v, it);
    it.task = task;
    if (task === 'recall') return renderRecall(it, v);
    if (task === 'cloze') return renderCloze(it, v);
    if (task === 'chunk') return renderChunk(it, v);
    return renderSpell(it, v);
  }

  /* ---------- Stage 1: Active Meaning Recall ---------- */
  function renderRecall(it, v) {
    var meta = taskMeta('recall', v, it), ph = isPhrase(v), sent = resolveSentence(v);
    var retryTag = it.retry ? ' · 隔开再测 #' + it.retry : (it.isNew ? ' · 首次提取' : '');
    var h = '<div class="card study-card">' + progressHtml(v, it) +
      '<div class="qcard" id="qCard" data-type="recall">' +
      '<span class="qtype">' + meta.badge + retryTag + '</span>' +
      '<div class="qword' + (ph ? ' qphrase' : '') + '" id="qPrompt">' + esc(v.word) + '</div>' +
      (v.phonetic ? '<div class="ipa">' + esc(ER.fmtIpa(v.phonetic)) + '</div>' : '') +
      '<div id="recallBefore">' +
      '<p class="recall-instruction">先在脑中主动回想中文意思与用法（提取越用力，记忆越牢固）</p>' +
      '<div class="recall-optional"><input type="text" id="recallInput" autocomplete="off" placeholder="选填：顺手写个关键词帮你检验是否真想起来…" value="' + esc(it.response || '') + '"></div>' +
      '<div id="recallHint" class="hint-box" hidden></div>' +
      '<div class="row recall-actions">' +
      '<button type="button" id="btnSay">🔊 发音</button>' +
      (sent ? '<button type="button" id="btnRecallHint">💡 原句提示</button>' : '') +
      '<button type="button" class="primary big" id="btnReveal">显示答案</button>' +
      '</div></div>' +
      '<div id="recallAfter" hidden></div>' +
      '</div></div>';

    box.innerHTML = h;
    bindHeaderActions(v, it);
    $('btnSay').onclick = function () { ER.speak(v.word, v.audio); };

    var inp = $('recallInput');
    inp.oninput = function () { it.response = inp.value; };

    function showHint() {
      it.assisted = true;
      var hb = $('recallHint');
      hb.hidden = false;
      hb.innerHTML = '<b>语境提示：</b>' + esc(sent.en);
      if ($('btnRecallHint')) $('btnRecallHint').disabled = true;
    }
    if ($('btnRecallHint')) $('btnRecallHint').onclick = showHint;

    function reveal() {
      if (it.revealed) return;
      it.revealed = true;
      it.response = inp.value.trim();
      $('recallBefore').hidden = true;
      var after = $('recallAfter');
      after.hidden = false;
      after.innerHTML = (it.response ? '<div class="recall-comparison"><b>刚才你的回忆：</b>' + esc(it.response) + '</div>' : '') +
        memoryCardHtml(v, it) +
        ratingBarHtml(v, it, 'good', false);
      bindMemoryCard(v);
      bindRatingBar(it, v);
    }
    $('btnReveal').onclick = reveal;
    inp.onkeydown = function (e) { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); reveal(); } };
    ER.speak(v.word, v.audio);
  }

  /* ---------- Stage 2A: Contextualized Cloze ---------- */
  function renderCloze(it, v) {
    var sent = resolveSentence(v), blank = sent && clozeBlank(v, sent.en);
    if (!blank) return renderRecall(it, v);
    var meta = taskMeta('cloze', v, it), ph = isPhrase(v);
    it.answer = blank.accept;
    var retryTag = it.retry ? ' · 隔开再测 #' + it.retry : '';

    var h = '<div class="card study-card">' + progressHtml(v, it) +
      '<div class="qcard" id="qCard" data-type="cloze">' +
      '<span class="qtype">' + meta.badge + retryTag + '</span>' +
      '<div class="cloze-sent" id="clozeSent">' + blank.html + '</div>' +
      '<div class="cloze-cue"><b>要表达的意思：</b>' + esc(v.zh || v.en || '') + '</div>' +
      sentenceChineseHtml(sent) +
      '<div class="spell cloze">' +
      '<input type="text" id="clozeInput" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="填入句子中的英文' + (ph ? '短语' : '单词') + '">' +
      '<button type="button" class="primary" id="btnCheck">核对</button>' +
      '</div>' +
      '<div class="row recall-actions" id="clozeTools">' +
      '<button type="button" id="btnClozeHint">💡 首字母提示</button>' +
      '<button type="button" id="btnDontKnow">想不起来，看答案</button>' +
      '</div>' +
      '<div id="taskAfter" hidden></div>' +
      '</div></div>';

    box.innerHTML = h;
    bindHeaderActions(v, it);
    fillSentenceChinese();

    var cin = $('clozeInput');
    setTimeout(function () { try { cin.focus(); } catch (e) { } }, 40);

    $('btnClozeHint').onclick = function () {
      it.assisted = true;
      cin.placeholder = it.answer.split(/\s+/).map(function (w) { return w[0] + '… (' + w.length + ')'; }).join(' ');
      this.disabled = true;
      cin.focus();
    };

    function finish(ok, skipped) {
      if (it.checked) return;
      it.checked = true;
      cin.readOnly = true;
      $('btnCheck').disabled = true;
      $('clozeTools').hidden = true;
      cin.classList.add(ok ? 'right' : 'wrong');
      if (!ok) {
        it.diff = ph ? diffHtml(cin.value, it.answer) : letterDiff(cin.value, it.answer);
        if (norm(v.word) !== norm(it.answer)) {
          it.diff += '<div class="hint">句中变形：<b>' + esc(it.answer) + '</b>（原形 ' + esc(v.word) + '）</div>';
        }
      }
      var rec = ok ? (it.assisted ? 'hard' : 'good') : 'again';
      var after = $('taskAfter');
      after.hidden = false;
      after.innerHTML = '<div class="feedback ' + (ok ? 'ok' : 'bad') + '"><b>' +
        (ok ? (it.assisted ? '✓ 提示后填对' : '✓ 语境准确无误！') : (skipped ? '先记住语境与用法' : '差一点点，对照一下差异')) +
        '</b></div>' +
        memoryCardHtml(v, it) +
        ratingBarHtml(v, it, rec, true);
      bindMemoryCard(v);
      bindRatingBar(it, v);
      ER.speak(it.answer, it.answer === v.word ? v.audio : '');
    }

    function check() {
      var val = cin.value.trim();
      if (!val) { cin.focus(); return; }
      it.response = val;
      var ok = ph ? normPhrase(val) === normPhrase(it.answer) : (norm(val) === norm(it.answer) || norm(val) === norm(v.word));
      finish(ok, false);
    }

    $('btnCheck').onclick = check;
    $('btnDontKnow').onclick = function () { finish(false, true); };
    cin.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); if (!it.checked) check(); }
    });
  }

  /* ---------- Stage 2B: Lexical Chunk Assembly (Specially for Multi-Word Phrases!) ---------- */
  function renderChunk(it, v) {
    var meta = taskMeta('chunk', v, it), toks = tokens(v.word);
    if (toks.length < 2) return renderRecall(it, v);
    var sent = resolveSentence(v), blank = sent && clozeBlank(v, sent.en);
    var order = toks.map(function (_, i) { return i; });
    for (var tries = 0; tries < 8; tries++) {
      order = shuffle(order);
      if (normPhrase(order.map(function (i) { return toks[i]; }).join(' ')) !== normPhrase(v.word)) break;
    }
    var retryTag = it.retry ? ' · 隔开再测 #' + it.retry : '';

    var h = '<div class="card study-card">' + progressHtml(v, it) +
      '<div class="qcard" id="qCard" data-type="chunk">' +
      '<span class="qtype">' + meta.badge + retryTag + '</span>' +
      '<div class="qzh" id="qPrompt">' + esc(v.zh || v.en || '') + '</div>' +
      (blank ? '<div class="cloze-sent">' + blank.html + '</div>' : '') +
      '<p class="hint">按自然语序点击词块拼出短语（点上方已选词块可放回）</p>' +
      '<div class="order-ans" id="orderAns"></div>' +
      '<div class="order-pool" id="orderPool">' +
      order.map(function (i) { return '<button type="button" class="tile" data-i="' + i + '">' + esc(toks[i]) + '</button>'; }).join('') +
      '</div>' +
      '<div class="row recall-actions" id="chunkTools">' +
      '<button type="button" id="btnSay">🔊 听发音</button>' +
      '<button type="button" id="btnChunkHint">💡 提示下一词</button>' +
      '<button type="button" id="btnReset">↺ 重来</button>' +
      '<button type="button" class="primary" id="btnCheck">核对短语</button>' +
      '<button type="button" id="btnDontKnow">看答案</button>' +
      '</div>' +
      '<div id="taskAfter" hidden></div>' +
      '</div></div>';

    box.innerHTML = h;
    bindHeaderActions(v, it);
    var ans = $('orderAns'), pool = $('orderPool');
    $('btnSay').onclick = function () { ER.speak(v.word, v.audio); };

    pool.onclick = function (e) { var t = e.target.closest('.tile'); if (t && !it.checked) ans.appendChild(t); };
    ans.onclick = function (e) { var t = e.target.closest('.tile'); if (t && !it.checked) pool.appendChild(t); };
    $('btnReset').onclick = function () {
      if (it.checked) return;
      Array.prototype.slice.call(ans.querySelectorAll('.tile')).forEach(function (t) { pool.appendChild(t); });
    };
    $('btnChunkHint').onclick = function () {
      if (it.checked) return;
      it.assisted = true;
      var placed = Array.prototype.slice.call(ans.querySelectorAll('.tile'));
      // Remove any mismatched tail first
      while (placed.length && +placed[placed.length - 1].dataset.i !== placed.length - 1 && norm(placed[placed.length - 1].textContent) !== norm(toks[placed.length - 1])) {
        pool.appendChild(placed.pop());
      }
      var nextIdx = placed.length;
      if (nextIdx < toks.length) {
        var tile = pool.querySelector('.tile[data-i="' + nextIdx + '"]') ||
          Array.prototype.slice.call(pool.querySelectorAll('.tile')).find(function (el) { return norm(el.textContent) === norm(toks[nextIdx]); });
        if (tile) ans.appendChild(tile);
      }
    };

    function finish(ok, skipped) {
      if (it.checked) return;
      it.checked = true;
      ans.classList.add(ok ? 'right' : 'wrong');
      $('chunkTools').hidden = true;
      var rec = ok ? (it.assisted ? 'hard' : 'good') : 'again';
      var after = $('taskAfter');
      after.hidden = false;
      after.innerHTML = '<div class="feedback ' + (ok ? 'ok' : 'bad') + '"><b>' +
        (ok ? (it.assisted ? '✓ 提示后完成词块组合' : '✓ 短语词块顺序完全正确！') : (skipped ? '先记住这个完整短语词块' : '语序有差异，对照一下')) +
        '</b></div>' +
        memoryCardHtml(v, it) +
        ratingBarHtml(v, it, rec, true);
      bindMemoryCard(v);
      bindRatingBar(it, v);
      ER.speak(v.word, v.audio);
    }

    $('btnCheck').onclick = function () {
      var left = pool.querySelectorAll('.tile').length;
      if (left) { ER.toast('还有 ' + left + ' 个词块未放置'); return; }
      var said = Array.prototype.map.call(ans.querySelectorAll('.tile'), function (t) { return t.textContent; }).join(' ');
      it.response = said;
      var ok = normPhrase(said) === normPhrase(v.word);
      if (!ok) it.diff = diffHtml(said, v.word);
      finish(ok, false);
    };
    $('btnDontKnow').onclick = function () { finish(false, true); };
    ER.speak(v.word, v.audio);
  }

  /* ---------- Stage 3: Audio & Meaning Active Production (High-Stability Words) ---------- */
  function renderSpell(it, v) {
    var meta = taskMeta('spell', v, it), ph = isPhrase(v), toks = tokens(v.word);
    var retryTag = it.retry ? ' · 隔开再测 #' + it.retry : '';

    var h = '<div class="card study-card">' + progressHtml(v, it) +
      '<div class="qcard" id="qCard" data-type="spell">' +
      '<span class="qtype">' + meta.badge + retryTag + '</span>' +
      '<div class="qzh" id="qPrompt">' + esc(v.zh || v.en || '') + '</div>' +
      '<p class="hint">听发音并根据意思写出英文（' + (ph ? '共 ' + toks.length + ' 词' : '共 ' + v.word.length + ' 个字符') + '）</p>' +
      '<div class="spell' + (ph ? ' phrase' : '') + '">' +
      '<input type="text" id="spellInput" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="输入英文' + (ph ? '短语' : '单词') + '">' +
      '<button type="button" class="primary" id="btnCheck">核对</button>' +
      '</div>' +
      '<div class="row recall-actions" id="spellTools">' +
      '<button type="button" id="btnSay">🔊 再听发音</button>' +
      '<button type="button" id="btnHint">💡 首字母提示</button>' +
      '<button type="button" id="btnDontKnow">想不起来，看答案</button>' +
      '</div>' +
      '<div id="taskAfter" hidden></div>' +
      '</div></div>';

    box.innerHTML = h;
    bindHeaderActions(v, it);
    ER.speak(v.word, v.audio);

    var inp = $('spellInput');
    setTimeout(function () { try { inp.focus(); } catch (e) { } }, 40);
    $('btnSay').onclick = function () { ER.speak(v.word, v.audio); };
    $('btnHint').onclick = function () {
      it.assisted = true;
      inp.placeholder = ph ? toks.map(function (t) { return t[0] + '…'; }).join(' ') : v.word[0] + ' ' + '_ '.repeat(Math.max(1, v.word.length - 1)).trim();
      this.disabled = true;
      inp.focus();
    };

    function finish(ok, skipped) {
      if (it.checked) return;
      it.checked = true;
      inp.readOnly = true;
      $('btnCheck').disabled = true;
      $('spellTools').hidden = true;
      inp.classList.add(ok ? 'right' : 'wrong');
      if (!ok) it.diff = ph ? diffHtml(inp.value, v.word) : letterDiff(inp.value, v.word);
      var rec = ok ? (it.assisted ? 'hard' : 'good') : 'again';
      var after = $('taskAfter');
      after.hidden = false;
      after.innerHTML = '<div class="feedback ' + (ok ? 'ok' : 'bad') + '"><b>' +
        (ok ? (it.assisted ? '✓ 提示后拼对' : '✓ 拼写完全正确！') : (skipped ? '先看清拼写与语境' : '拼写有小差异，对比一下')) +
        '</b></div>' +
        memoryCardHtml(v, it) +
        ratingBarHtml(v, it, rec, true);
      bindMemoryCard(v);
      bindRatingBar(it, v);
    }

    function check() {
      var val = inp.value.trim();
      if (!val) { inp.focus(); return; }
      it.response = val;
      var ok = ph ? normPhrase(val) === normPhrase(v.word) : norm(val) === norm(v.word);
      finish(ok, false);
    }

    $('btnCheck').onclick = check;
    $('btnDontKnow').onclick = function () { finish(false, true); };
    inp.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); if (!it.checked) check(); }
    });
  }

  /* ---------- Session Summary ---------- */
  function summary(early) {
    if (ER.stopWordAudio) ER.stopWordAudio();
    if (!S) return renderHome();
    var state = S;
    if (!early && !S.practice) clearSession();
    var out = S.outcomes || [];
    var avgNext = out.length ? Math.round(out.reduce(function (a, b) { return a + Math.max(1, b.nextDays); }, 0) / out.length * 10) / 10 : 0;

    var h = '<div class="card" id="summaryCard">' +
      '<h2 class="hero-title" style="margin-bottom:6px">' + (early ? '⏸ 本轮已暂停' : (S.practice ? '🎯 专项巩固完成' : '🎉 今日科学记忆完成！')) + '</h2>' +
      '<p class="hint">' + (S.practice ? '专项巩固不会打乱原有 FSRS 遗忘曲线排期。' : (avgNext ? '本轮词汇平均下次复习已推后至 <b>' + avgNext + ' 天后</b>，彻底告别每天死刷同一批词！' : '所有记录已按 FSRS-6 模型实时保存。')) + '</p>' +
      '<div class="kpi-grid">' +
      '<div class="kpi is-done"><b>' + (S.counts.good + S.counts.easy + S.counts.known) + '</b><span>顺利想起 / 秒懂</span></div>' +
      '<div class="kpi is-new"><b>' + S.counts.hard + '</b><span>模糊巩固</span></div>' +
      '<div class="kpi is-due"><b>' + S.counts.again + '</b><span>遗忘待加强</span></div>' +
      '</div>';

    if (out.length && !S.practice) {
      h += '<h4 style="margin:14px 0 8px;font-size:14px;color:var(--muted)">本轮排期明细（每个词按自己的遗忘曲线错开）</h4><div class="outcome-pills">' +
        out.map(function (o) {
          var cls = o.rating === 'again' ? 'is-bad' : (o.rating === 'hard' ? 'is-warn' : 'is-ok');
          return '<span class="outcome-pill ' + cls + '"><b>' + esc(o.word) + '</b> · ' + esc(fmtDays(o.nextDays)) + '</span>';
        }).join('') + '</div>';
    }

    h += '<div class="row" style="margin-top:18px">' +
      (early ? '<button class="primary big" id="btnContinue">继续刚才的进度 →</button>' : '') +
      '<button class="' + (early ? '' : 'primary ') + 'big" id="btnHome">返回记忆仪表盘</button>' +
      '</div></div>';

    S = null;
    box.innerHTML = h;
    $('btnHome').onclick = function () { renderHome(); };
    if (early && $('btnContinue')) $('btnContinue').onclick = function () { S = state; next(); };
  }

  /* ---------- Clean Keyboard Shortcuts ---------- */
  document.addEventListener('keydown', function (e) {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat || ER.currentTab !== 'review' || !box.getClientRects().length) return;
    if (($('settingsPanel') && !$('settingsPanel').hidden) || document.querySelector('#pop.show')) return;
    var t = e.target;
    if (t && t.closest && t.closest('#translationReviewBox')) return;
    var editing = t && (t.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !t.readOnly && !t.disabled));
    if (e.ctrlKey || e.metaKey) return;

    if (e.key === 'Escape' && S) { e.preventDefault(); var q = $('btnQuit'); if (q) q.click(); return; }
    if (e.altKey) {
      var ak = e.key.toLowerCase();
      if (ak === 'p') { var sb = $('btnSay') || box.querySelector('[data-say-word]'); if (sb) { e.preventDefault(); sb.click(); } }
      if (ak === 'h') { var hb = $('btnRecallHint') || $('btnClozeHint') || $('btnChunkHint') || $('btnHint'); if (hb && !hb.disabled) { e.preventDefault(); hb.click(); } }
      return;
    }
    if (editing) return;

    // 1 / 2 / 3 / 4 FSRS rating keys
    var rateMap = { '1': 'again', '2': 'hard', '3': 'good', '4': 'easy' };
    if (rateMap[e.key]) {
      var rb = box.querySelector('[data-rate="' + rateMap[e.key] + '"]');
      if (rb && rb.getClientRects().length) { e.preventDefault(); rb.click(); return; }
    }
    if (e.key === 'p' || e.key === 'P') {
      var sp = $('btnSay') || box.querySelector('[data-say-word]');
      if (sp && sp.getClientRects().length) { e.preventDefault(); sp.click(); return; }
    }
    if (e.key === ' ' || e.key === 'Enter') {
      var recBtn = box.querySelector('[data-rate].is-rec');
      if (recBtn && recBtn.getClientRects().length) { e.preventDefault(); recBtn.click(); return; }
      var pri = ['btnReveal', 'btnGotIt', 'btnCheck', 'btnContinue', 'btnHome', 'btnResume', 'btnStart']
        .map(function (id) { return $(id); })
        .find(function (b) { return b && !b.hidden && !b.disabled && b.getClientRects().length; });
      if (pri) { e.preventDefault(); pri.click(); }
    }
  }, true);

  ER.views.review = {
    show: function () { if (S) next(); else renderHome(); },
    refresh: function () { if (!S && ER.currentTab === 'review') renderHome(); },
    state: function () { return S; }
  };
})();
