/**
 * Link Lens — content/main.js
 * In-tab orchestrator. Receives commands from the popup, drives
 * index build → match → highlight → panel, and runs bulk mode
 * (same-origin fetch + DOMParser, off-DOM matching) with progress
 * streamed to the runtime (popup + background).
 *
 * Message contract (see DECISIONS.md):
 *   in : LL_PING | LL_STATUS | LL_SCAN {force} | LL_REBUILD | LL_CLEAR |
 *        LL_BULK_START {urls} | LL_BULK_CANCEL
 *   out: LL_PROGRESS {stage, message} | LL_SCAN_DONE {summary} |
 *        LL_BULK_PROGRESS {done,total,url,ok,error,found} |
 *        LL_BULK_DONE {rows, failures}
 */
(function (ns) {
  'use strict';
  if (self.__linkLensInjected) return; // idempotent injection
  self.__linkLensInjected = true;

  var ORIGIN = location.origin;
  var lastScan = null;      // { suggestions, alreadyLinked, capped, indexInfo }
  var bulkCancelled = false;
  var bulkRunning = false;

  /* ------------------------------------------------------------------ */

  function broadcast(msg) {
    try {
      chrome.runtime.sendMessage(msg, function () {
        void chrome.runtime.lastError; // popup may be closed — fine
      });
    } catch (e) { /* extension context gone; nothing to do */ }
  }

  function progress(stage, message) {
    broadcast({ type: 'LL_PROGRESS', stage: stage, message: message });
  }

  /* ------------------------------------------------------------------ *
   * Index
   * ------------------------------------------------------------------ */

  function getIndex(force) {
    if (force) return buildIndex();
    return ns.storage.getIndex(ORIGIN).then(function (cached) {
      if (cached) {
        progress('index', 'Using cached site index (' + cached.targets.length + ' targets).');
        return cached;
      }
      return buildIndex();
    });
  }

  function buildIndex() {
    progress('index', 'Building site index — fetching sitemap…');
    return ns.indexer.build(ORIGIN, document, function (msg) {
      progress('index', msg);
    }).then(function (index) {
      return ns.storage.setIndex(ORIGIN, index).then(function () {
        progress('index', 'Index ready: ' + index.targets.length + ' link targets' +
          (index.shallow ? ' (shallow mode)' : '') + '.');
        return index;
      });
    });
  }

  /* ------------------------------------------------------------------ *
   * Scan current page
   * ------------------------------------------------------------------ */

  function onHighlightClick(id) {
    var s = lastScan && lastScan.suggestions[id];
    if (!s) return;
    var span = ns.highlighter.getSpan(id);
    if (!span) return;
    var decision = ns.decisions.decisionFor(lastDecisions, location.href, s.url);
    ns.card.show(s, span, decision);
  }

  /**
   * Persist what the user decided about one suggestion. A rejection
   * also clears the highlight straight away: leaving it on the page
   * after the user has said no reads as the tool ignoring them.
   */
  function onDecision(decision, suggestion) {
    ns.decisions.record(ORIGIN, {
      decision: decision,
      sourceUrl: location.href,
      targetUrl: suggestion.url,
      anchor: suggestion.anchorText,
      keyword: suggestion.keyword
    }).then(function () {
      return ns.decisions.load(ORIGIN);
    }).then(function (records) {
      lastDecisions = records;
      if (decision === 'rejected' && lastScan) {
        var idx = lastScan.suggestions.indexOf(suggestion);
        if (idx !== -1) ns.highlighter.removeSuggestion(idx);
      }
    });
  }

  function renderPanel() {
    ns.panel.render(document, {
      suggestions: lastScan.suggestions,
      alreadyLinked: lastScan.alreadyLinked,
      capped: lastScan.capped,
      indexInfo: lastScan.indexInfo,
      diagnosis: lastScan.diagnosis || null,
      pageUrl: location.href
    }, {
      onFocus: function (id) {
        ns.card.hide();
        ns.highlighter.focusSuggestion(id);
      },
      onClear: clearAll,
      onExport: exportCsv
    });
  }

  function exportCsv() {
    if (!lastScan) return;
    var rows = lastScan.suggestions.map(function (s) {
      return [
        location.href, s.anchorText, s.url, s.keyword || '', s.title || '',
        s.score == null ? '' : s.score,
        s.matchType, s.position || 'body',
        s.inbound == null ? '' : s.inbound,
        s.gscPosition == null ? '' : s.gscPosition,
        s.gscClicks == null ? '' : s.gscClicks,
        (s.reasons || []).join('; '),
        s.contextSentence
      ];
    });
    var csv = ns.csv.build(
      ['source_url', 'anchor_text', 'target_url', 'target_keyword', 'target_title', 'score',
        'match_type', 'position', 'target_inbound_links', 'target_gsc_position',
        'target_gsc_clicks', 'why', 'context_sentence'],
      rows
    );
    ns.csv.download('link-lens-' + location.hostname + '.csv', csv, document);
  }

  function clearAll() {
    ns.highlighter.clear();
    ns.card.destroy();
    ns.panel.destroy();
    lastScan = null;
  }

  /**
   * Load the crawl model (if the site has been crawled) and enrich the
   * index targets with it: content phrases, topical vectors, inbound
   * link counts. Returns null when no crawl exists — everything still
   * works, just on slug phrases alone.
   */
  var lastGsc = null;       // Search Console model for this origin, if connected
  var lastDecisions = null; // what the user has applied or rejected here

  function getGsc() {
    return new Promise(function (resolve) {
      var key = 'll_gsc:' + ORIGIN;
      chrome.storage.local.get(key, function (obj) {
        void chrome.runtime.lastError;
        resolve((obj && obj[key]) || null);
      });
    }).catch(function () { return null; });
  }

  /**
   * Keep a short history of the link debt score so the panel can show a
   * direction, not just a number. A new point is only kept when the
   * score actually moved or a day has passed — otherwise reopening the
   * tab five times a day would bury the trend in duplicates.
   */
  function recordDebt(debt) {
    if (!debt) return Promise.resolve([]);
    var key = 'll_debt:' + ORIGIN;
    return new Promise(function (resolve) {
      chrome.storage.local.get(key, function (obj) {
        void chrome.runtime.lastError;
        var history = (obj && obj[key]) || [];
        var last = history[history.length - 1];
        var aDay = 20 * 60 * 60 * 1000;
        if (!last || last.score !== debt.score || (Date.now() - last.at) > aDay) {
          history = history.concat([{ at: Date.now(), score: debt.score, pages: debt.basis.pages }]);
          if (history.length > 30) history = history.slice(-30);
          var write = {};
          write[key] = history;
          chrome.storage.local.set(write, function () {
            void chrome.runtime.lastError; // a full disk must not break the report
            resolve(history);
          });
          return;
        }
        resolve(history);
      });
    });
  }

  function getModel(index) {
    return Promise.all([
      ns.storage.getCrawl(ORIGIN), getGsc(), ns.decisions.load(ORIGIN)
    ]).then(function (parts) {
      var model = ns.intel.buildModel(parts[0]);
      lastGsc = parts[1];
      lastDecisions = parts[2];
      ns.intel.enrich(index.targets, model, lastGsc);
      return model;
    }).catch(function () {
      lastGsc = null;
      lastDecisions = null;
      ns.intel.enrich(index.targets, null, null);
      return null;
    });
  }

  function scan(force) {
    // Restore the DOM before matching so a re-scan sees the original text,
    // not our own highlight spans.
    ns.highlighter.clear();
    ns.card.hide();
    return getIndex(force).then(function (index) {
      return getModel(index).then(function (model) {
        return { index: index, model: model };
      });
    }).then(function (ctx) {
      var index = ctx.index, model = ctx.model;
      progress('match', 'Scanning page copy against ' + index.targets.length + ' targets' +
        (model ? ' (with site intelligence from ' + model.totalDocs + ' crawled pages)' : '') + '…');
      var t0 = performance.now();
      var result = ns.matcher.match({
        doc: document,
        pageUrl: location.href,
        targets: index.targets,
        model: model,
        decisions: lastDecisions
      });
      var elapsed = Math.round(performance.now() - t0);

      lastScan = {
        suggestions: result.suggestions,
        alreadyLinked: result.alreadyLinked,
        capped: result.capped,
        indexInfo: {
          shallow: index.shallow,
          skippedGz: index.skippedGz,
          capped: index.capped,
          source: index.source,
          builtAt: index.builtAt,
          targetCount: index.targets.length,
          crawledPages: model ? model.totalDocs : 0
        }
      };

      ns.card.setDecisionHandler(onDecision);
      ns.highlighter.apply(result.suggestions, result.words, onHighlightClick);
      renderPanel();

      // When a scan finds nothing, say WHY — a bare zero looks broken.
      var diagnosis = null;
      if (result.suggestions.length === 0) {
        if (result.wordCount === 0) {
          diagnosis = 'Could not extract readable text from this page (unusual page structure). Try another page of this site — and please report this page.';
        } else if (index.targets.length === 0) {
          diagnosis = 'The site index has no usable link targets — the sitemap URLs did not yield keyword slugs.';
        } else if (result.alreadyLinked.length > 0) {
          diagnosis = 'No new opportunities: this page already links ' + result.alreadyLinked.length +
            ' of the matching targets, and no other target phrases appear in its copy (' + result.wordCount + ' words scanned).';
        } else {
          diagnosis = 'None of the ' + index.targets.length + ' target phrases appear in this page\'s copy (' +
            result.wordCount + ' words scanned). Longer articles surface more opportunities.';
        }
      }

      var summary = {
        suggestions: result.suggestions.length,
        alreadyLinked: result.alreadyLinked.length,
        wordCount: result.wordCount,
        elapsedMs: elapsed,
        shallow: index.shallow,
        targetCount: index.targets.length,
        source: index.source,
        crawledPages: model ? model.totalDocs : 0,
        diagnosis: diagnosis
      };
      lastScan.diagnosis = diagnosis;
      broadcast({ type: 'LL_SCAN_DONE', summary: summary });
      return summary;
    });
  }

  /* ------------------------------------------------------------------ *
   * Bulk mode — fetch + match off-DOM, 1 request/second
   * ------------------------------------------------------------------ */

  function fetchHtml(url) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 15000);
    return fetch(url, { credentials: 'include', redirect: 'follow', signal: controller.signal })
      .then(function (res) {
        clearTimeout(timer);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct && ct.indexOf('html') === -1) throw new Error('not HTML (' + ct.split(';')[0] + ')');
        return res.text();
      }, function (err) {
        clearTimeout(timer);
        throw (err && err.name === 'AbortError') ? new Error('timeout') : err;
      });
  }

  function delay(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function runBulk(urls) {
    bulkCancelled = false;
    bulkRunning = true;
    var rows = [];       // combined CSV rows
    var failures = [];   // [{url, error}]
    var total = urls.length;

    return getIndex(false).then(function (index) {
      var chain = Promise.resolve();
      urls.forEach(function (url, i) {
        chain = chain.then(function () {
          if (bulkCancelled) return;
          var started = Date.now();
          return fetchHtml(url).then(function (html) {
            var doc = new DOMParser().parseFromString(html, 'text/html');
            var result = ns.matcher.match({ doc: doc, pageUrl: url, targets: index.targets });
            result.suggestions.forEach(function (s) {
              rows.push([url, s.anchorText, s.url, s.matchType, s.position || 'body', s.contextSentence]);
            });
            broadcast({
              type: 'LL_BULK_PROGRESS',
              done: i + 1, total: total, url: url, ok: true,
              found: result.suggestions.length
            });
          }).catch(function (err) {
            failures.push({ url: url, error: String(err && err.message || err) });
            broadcast({
              type: 'LL_BULK_PROGRESS',
              done: i + 1, total: total, url: url, ok: false,
              error: String(err && err.message || err)
            });
          }).then(function () {
            // Rate limit: ≥1000ms between request STARTS (skip after last).
            if (i < total - 1 && !bulkCancelled) {
              var wait = 1000 - (Date.now() - started);
              if (wait > 0) return delay(wait);
            }
          });
        });
      });
      return chain.then(function () {
        bulkRunning = false;
        var payload = {
          type: 'LL_BULK_DONE',
          cancelled: bulkCancelled,
          rows: rows,
          failures: failures,
          total: total
        };
        broadcast(payload);
        return payload;
      });
    }).catch(function (err) {
      bulkRunning = false;
      var payload = {
        type: 'LL_BULK_DONE',
        cancelled: false,
        rows: rows,
        failures: [{ url: '(index)', error: String(err && err.message || err) }],
        total: total
      };
      broadcast(payload);
      return payload;
    });
  }

  /**
   * Plan/audit rows → the Ahrefs Link-opportunities schema.
   *
   * Columns we cannot know honestly are left blank rather than filled with
   * a lookalike number: Search Console reports impressions, not search
   * volume, and there is no keyword-difficulty equivalent. Ahrefs itself
   * ships blanks in `Source URL Rating`, so blank is a valid value here.
   */
  function ahrefsRows(rows, model) {
    var auth = model ? ns.intel.authority(model) : null;
    return rows.map(function (r) {
      var sourceUrl = r[0];
      var key = ns.tokenizer.siteKey(sourceUrl);
      var page = (model && model.pages[key]) || null;
      var gscPage = lastGsc ? ns.gsc.forPage(lastGsc, key) : null;
      var pr = auth && auth[key] != null ? Math.round(auth[key] * 100) / 100 : '';
      return [
        pr,                                       // 1  PR (Link Lens internal PageRank)
        sourceUrl,                                // 2  Source page
        page ? String(!page.c) : '',              // 3  Source is canonical
        page ? String(page.x === 1) : '',         // 4  Source is noindex
        '',                                       // 5  Source URL Rating (not available)
        gscPage ? gscPage.c : '',                 // 6  Source total traffic (GSC clicks)
        r[1],                                     // 7  Keyword = the anchor text
        r[12],                                    // 8  Keyword context (verbatim sentence)
        '',                                       // 9  Link opportunity patch (UI-only)
        '',                                       // 10 Link opportunity patch status (UI-only)
        '',                                       // 11 Keyword search volume (not available)
        '',                                       // 12 Keyword difficulty (not available)
        r[2],                                     // 13 Target page
        r[9] == null ? '' : r[9],                 // 14 Target position (GSC)
        r[10] == null ? '' : r[10]                // 15 Target traffic (GSC clicks)
      ];
    }).filter(function (row) {
      return row[1] && row[12] && row[1] !== row[12]; // never a self-link
    });
  }

  /* ------------------------------------------------------------------ *
   * Keyword mode — where should this keyword be linked FROM?
   * Fetches site pages (from the index, shallowest first, 1/sec) and
   * reports every page that mentions the keyword but doesn't yet link
   * the target.
   * ------------------------------------------------------------------ */

  var KEYWORD_PAGE_LIMIT = 20;

  function pickTargetForKeyword(index, stems) {
    return ns.intel.pickTarget(index.targets, stems, lastGsc);
  }

  /** "savings account, bank account" → ['savings account', 'bank account'] */
  function splitKeywords(raw, list) {
    var out = [];
    (Array.isArray(list) ? list : []).concat(String(raw || '').split(/[,\n;]+/))
      .forEach(function (k) {
        var t = String(k || '').trim();
        if (t && out.indexOf(t) === -1) out.push(t);
      });
    return out;
  }

  function keywordStems(keyword) {
    var kwTokens = ns.tokenizer.tokenizeText(keyword)
      .filter(function (t) { return t.length >= 2; });
    if (kwTokens.length === 0) return null;
    return kwTokens.map(ns.tokenizer.stem);
  }

  /**
   * On-page keyword mode: highlight, inline on THIS page, every spot
   * where the keyword could become an internal link to the target.
   */
  function runKeywordHere(keywordRaw, targetUrl, keywordList) {
    return getIndex(false).then(function (index) {
      return getModel(index).then(function (model) {
        var keywords = splitKeywords(keywordRaw, keywordList);
        if (keywords.length === 0) throw new Error('Enter at least one keyword.');

        ns.highlighter.clear();
        ns.card.hide();

        var suggestions = [];
        var linked = [];
        var perKeyword = [];
        var words = null;

        keywords.forEach(function (keyword) {
          var stems = keywordStems(keyword);
          if (!stems) return;
          var target = null;
          if (targetUrl) {
            target = { url: targetUrl, siteKey: ns.tokenizer.siteKey(targetUrl) };
          } else {
            var picked = pickTargetForKeyword(index, stems);
            if (picked) target = { url: picked.url, siteKey: picked.siteKey };
          }
          var res = ns.matcher.keywordScan({
            doc: document, pageUrl: location.href, stems: stems,
            targetKey: target ? target.siteKey : null,
            maxOccurrences: 30, withWords: true
          });
          if (res.words) words = res.words;
          if (res.alreadyLinked) {
            linked.push({ url: target.url, phrase: keyword });
            perKeyword.push({ keyword: keyword, found: 0, alreadyLinked: true, targetUrl: target.url });
            return;
          }
          res.occurrences.forEach(function (o) {
            suggestions.push({
              url: target ? target.url : '(no matching target in the site index — set a target URL)',
              phrase: keyword,
              keyword: keyword,
              matchType: o.matchType,
              inHeading: o.inHeading,
              position: o.position,
              anchorText: o.anchorText,
              contextSentence: o.contextSentence,
              startIdx: o.startIdx,
              endIdx: o.endIdx
            });
          });
          perKeyword.push({
            keyword: keyword, found: res.occurrences.length, alreadyLinked: false,
            targetUrl: target ? target.url : null, wordCount: res.wordCount
          });
        });

        // document order, so the panel reads top-to-bottom
        suggestions.sort(function (a, b) { return a.startIdx - b.startIdx; });

        lastScan = {
          suggestions: suggestions,
          alreadyLinked: linked,
          capped: false,
          indexInfo: {
            shallow: index.shallow, skippedGz: 0, capped: false,
            source: 'keywords: ' + keywords.join(', '),
            builtAt: index.builtAt, targetCount: index.targets.length
          },
          diagnosis: suggestions.length === 0
            ? (linked.length === keywords.length
              ? 'This page already links every target for: ' + keywords.join(', ') + '.'
              : 'None of the keywords appear in this page\'s copy outside existing links.')
            : null
        };

        if (words) ns.highlighter.apply(suggestions, words, onHighlightClick);
        renderPanel();

        return {
          ok: true,
          found: suggestions.length,
          alreadyLinked: linked.length > 0 && suggestions.length === 0,
          keywords: perKeyword,
          targetUrl: perKeyword.length === 1 ? perKeyword[0].targetUrl : null
        };
      });
    });
  }

  /** Keyword variations, mined from the crawl model (templates without one). */
  function keywordVariants(keywordRaw, keywordList, targetUrl) {
    return getIndex(false).then(function (index) {
      return getModel(index).then(function (model) {
        var keywords = splitKeywords(keywordRaw, keywordList);
        return {
          ok: true,
          hasModel: !!model,
          hasGsc: !!lastGsc,
          keywords: keywords.map(function (keyword) {
            var stems = keywordStems(keyword) || [];
            var targetKey = null, tUrl = null;
            if (targetUrl) { targetKey = ns.tokenizer.siteKey(targetUrl); tUrl = targetUrl; }
            else {
              var picked = pickTargetForKeyword(index, stems);
              if (picked) { targetKey = picked.siteKey; tUrl = picked.url; }
            }
            return {
              keyword: keyword,
              targetUrl: tUrl,
              variants: ns.intel.keywordVariants(model, keyword, targetKey, 12, lastGsc)
            };
          })
        };
      });
    });
  }

  function runKeyword(keyword, targetUrl, limit) {
    bulkCancelled = false;
    bulkRunning = true;
    var rows = [];
    var failures = [];
    var skippedLinked = 0;

    return getIndex(false).then(function (index) {
      var kwTokens = ns.tokenizer.tokenizeText(keyword)
        .filter(function (t) { return t.length >= 2; });
      if (kwTokens.length === 0) throw new Error('Keyword has no usable words.');
      var stems = kwTokens.map(ns.tokenizer.stem);

      var target = null;
      if (targetUrl) {
        target = { url: targetUrl, siteKey: ns.tokenizer.siteKey(targetUrl) };
      } else {
        var picked = pickTargetForKeyword(index, stems);
        if (picked) target = { url: picked.url, siteKey: picked.siteKey };
      }
      var targetKey = target ? target.siteKey : null;

      // Pages to check: index URLs, shallowest first, excluding the target.
      var pages = index.targets
        .filter(function (t) { return t.siteKey !== targetKey; })
        .sort(function (a, b) { return a.depth - b.depth; })
        .slice(0, Math.min(limit || KEYWORD_PAGE_LIMIT, KEYWORD_PAGE_LIMIT))
        .map(function (t) { return t.url; });
      var total = pages.length;

      var chain = Promise.resolve();
      pages.forEach(function (url, i) {
        chain = chain.then(function () {
          if (bulkCancelled) return;
          var started = Date.now();
          return fetchHtml(url).then(function (html) {
            var doc = new DOMParser().parseFromString(html, 'text/html');
            var res = ns.matcher.keywordScan({
              doc: doc, pageUrl: url, stems: stems, targetKey: targetKey
            });
            if (res.alreadyLinked) skippedLinked++;
            else res.occurrences.forEach(function (o) {
              rows.push([url, o.anchorText, keyword, target ? target.url : '',
                o.position, o.relevance, o.contextSentence]);
            });
            broadcast({
              type: 'LL_KEYWORD_PROGRESS', done: i + 1, total: total, url: url,
              ok: true, found: res.alreadyLinked ? 0 : res.occurrences.length,
              alreadyLinked: !!res.alreadyLinked
            });
          }).catch(function (err) {
            failures.push({ url: url, error: String(err && err.message || err) });
            broadcast({
              type: 'LL_KEYWORD_PROGRESS', done: i + 1, total: total, url: url,
              ok: false, error: String(err && err.message || err)
            });
          }).then(function () {
            if (i < total - 1 && !bulkCancelled) {
              var wait = 1000 - (Date.now() - started);
              if (wait > 0) return delay(wait);
            }
          });
        });
      });
      return chain.then(function () {
        bulkRunning = false;
        var payload = {
          type: 'LL_KEYWORD_DONE', cancelled: bulkCancelled,
          keyword: keyword, targetUrl: target ? target.url : null,
          rows: rows, failures: failures, skippedLinked: skippedLinked, total: total
        };
        broadcast(payload);
        return payload;
      });
    }).catch(function (err) {
      bulkRunning = false;
      var payload = {
        type: 'LL_KEYWORD_DONE', cancelled: false, keyword: keyword,
        targetUrl: targetUrl || null, rows: rows,
        failures: [{ url: '(setup)', error: String(err && err.message || err) }],
        skippedLinked: skippedLinked, total: 0
      };
      broadcast(payload);
      return payload;
    });
  }

  /* ------------------------------------------------------------------ *
   * Command listener
   * ------------------------------------------------------------------ */

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'LL_PING':
        sendResponse({ ok: true, origin: ORIGIN });
        return;

      case 'LL_STATUS':
        ns.storage.getIndex(ORIGIN).then(function (cached) {
          sendResponse({
            ok: true,
            origin: ORIGIN,
            url: location.href,
            indexCached: !!cached,
            builtAt: cached ? cached.builtAt : null,
            targetCount: cached ? cached.targets.length : 0,
            shallow: cached ? cached.shallow : false,
            source: cached ? cached.source : null,
            highlightsActive: ns.highlighter.isActive(),
            bulkRunning: bulkRunning
          });
        });
        return true; // async

      case 'LL_SCAN':
        scan(!!msg.force).then(function (summary) {
          sendResponse({ ok: true, summary: summary });
        }).catch(function (err) {
          sendResponse({ ok: false, error: String(err && err.message || err) });
        });
        return true;

      case 'LL_REBUILD':
        ns.storage.clearIndex(ORIGIN).then(function () {
          return scan(true);
        }).then(function (summary) {
          sendResponse({ ok: true, summary: summary });
        }).catch(function (err) {
          sendResponse({ ok: false, error: String(err && err.message || err) });
        });
        return true;

      case 'LL_CLEAR':
        clearAll();
        sendResponse({ ok: true });
        return;

      case 'LL_BULK_START':
        if (bulkRunning) {
          sendResponse({ ok: false, error: 'A bulk run is already in progress.' });
          return;
        }
        runBulk(msg.urls || []);
        sendResponse({ ok: true, started: true, total: (msg.urls || []).length });
        return;

      case 'LL_BULK_CANCEL':
        bulkCancelled = true;
        sendResponse({ ok: true });
        return;

      case 'LL_KEYWORD_START':
        if (bulkRunning) {
          sendResponse({ ok: false, error: 'Another batch is already in progress.' });
          return;
        }
        runKeyword(msg.keyword || '', msg.targetUrl || null, msg.limit);
        sendResponse({ ok: true, started: true });
        return;

      case 'LL_INTEL_REPORT':
        // Build the site-wide audit reports from the crawl model.
        getIndex(false).then(function (index) {
          return getModel(index).then(function (model) {
            if (!model) {
              sendResponse({ ok: false, error: 'No crawl data yet — run the site crawl first.' });
              return;
            }
            var targets = index.targets;
            var auth = ns.intel.authority(model);
            var depths = ns.intel.clickDepth(model);
            var under = ns.intel.underLinked(model, targets, 200);
            var buried = 0;
            under.forEach(function (r) {
              var k = ns.tokenizer.siteKey(r.url);
              if (auth) r.authority = auth[k] != null ? Math.round(auth[k] * 100) / 100 : null;
              if (depths) {
                var d = depths[k];
                r.clickDepth = (d === Infinity || d == null) ? '' : d;
                if (d === Infinity || d > 3) buried++;
              }
            });
            // With Search Console connected, report cannibalization that
            // Google is ACTUALLY showing (two URLs on one query) rather
            // than the topic-similarity inference. Quick wins likewise
            // come straight from real positions.
            var noindexed = targets.filter(function (t) { return t.noindex; }).length;
            var canonicalised = targets.filter(function (t) { return t.canonicalTo; }).length;
            var debt = ns.intel.debtScore(model, targets, lastGsc);
            // Check the links the user said they added: did they go live?
            // verify() stamps each record, so write the results back.
            var verified = ns.decisions.verify(lastDecisions, model);
            if (lastDecisions) ns.decisions.save(ORIGIN, lastDecisions);
            recordDebt(debt).then(function (history) {
            sendResponse({
              ok: true,
              debt: debt,
              debtHistory: history,
              verified: verified,
              coverage: model.coverage,
              orphans: ns.intel.orphanPages(model, targets),
              underLinked: under,
              anchorRisks: ns.intel.anchorRisks(model, targets, 100),
              cannibals: ns.intel.cannibalization(model, targets, { limit: 60 }),
              gscCannibals: lastGsc ? ns.gsc.cannibalQueries(lastGsc, { limit: 100 }) : null,
              quickWins: lastGsc ? ns.gsc.quickWins(lastGsc, { limit: 100 }) : null,
              buried: buried,
              noindexed: noindexed,
              canonicalised: canonicalised,
              hasAuthority: !!auth,
              hasDepth: !!depths,
              hasGsc: !!lastGsc
            });
            });
          });
        }).catch(function (err) {
          sendResponse({ ok: false, error: String(err && err.message || err) });
        });
        return true;

      case 'LL_AHREFS_ROWS':
        // Reshape plan/audit rows into the Ahrefs "Link opportunities"
        // 15-column schema, filling the source-side columns from the crawl
        // and Search Console models (which only this context holds).
        getIndex(false).then(function (index) {
          return getModel(index).then(function (model) {
            sendResponse({ ok: true, rows: ahrefsRows(msg.rows || [], model) });
          });
        }).catch(function (err) {
          sendResponse({ ok: false, error: String(err && err.message || err) });
        });
        return true;

      case 'LL_COMPARE_REPORT': {
        // Structure-only comparison against a rival's crawl. Their
        // Search Console data is not ours to have, so nothing here
        // claims anything about how their pages rank.
        var rivalKey = 'll_crawl:' + msg.rival;
        chrome.storage.local.get([rivalKey], function (obj) {
          void chrome.runtime.lastError;
          var rivalCrawl = obj && obj[rivalKey];
          if (!rivalCrawl || !rivalCrawl.pages || !Object.keys(rivalCrawl.pages).length) {
            sendResponse({ ok: false, error: 'No crawl of ' + msg.rival + ' yet.' });
            return;
          }
          ns.storage.getCrawl(ORIGIN).then(function (myCrawl) {
            var mine = ns.intel.buildModel(myCrawl);
            if (!mine) {
              sendResponse({ ok: false, error: 'Crawl your own site first — there is nothing to compare against.' });
              return;
            }
            var theirs = ns.intel.buildModel(rivalCrawl);
            var report = ns.compare.build(mine, theirs, { limit: 10, gapLimit: 25 });
            sendResponse({
              ok: true,
              rival: msg.rival,
              report: report,
              rivalCrawledAt: rivalCrawl.updatedAt || rivalCrawl.startedAt || null,
              rivalBlocked: rivalCrawl.blocked || 0
            });
          }).catch(function (err) {
            sendResponse({ ok: false, error: String(err && err.message || err) });
          });
        });
        return true;
      }

      case 'LL_INDEX_URLS':
        // The panel needs the sitemap URL list to feed the crawler.
        getIndex(!!msg.force).then(function (index) {
          sendResponse({
            ok: true,
            urls: index.targets.map(function (t) { return t.url; }),
            shallow: index.shallow,
            source: index.source
          });
        }).catch(function (err) {
          sendResponse({ ok: false, error: String(err && err.message || err) });
        });
        return true;

      case 'LL_KEYWORD_VARIANTS':
        keywordVariants(msg.keyword || '', msg.keywords, msg.targetUrl || null).then(function (r) {
          sendResponse(r);
        }).catch(function (err) {
          sendResponse({ ok: false, error: String(err && err.message || err) });
        });
        return true;

      case 'LL_KEYWORD_HERE':
        runKeywordHere(msg.keyword || '', msg.targetUrl || null, msg.keywords).then(function (r) {
          sendResponse(r);
        }).catch(function (err) {
          sendResponse({ ok: false, error: String(err && err.message || err) });
        });
        return true;
    }
  });
})(self.__linkLens = self.__linkLens || {});
