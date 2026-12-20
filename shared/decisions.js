/**
 * Link Lens — shared/decisions.js
 *
 * What the user did about each suggestion. Until now the tool ended at
 * "here is a CSV" and forgot everything, so the same rejected
 * suggestion came back on every scan and nothing could say whether the
 * work was ever done.
 *
 * One record per (source page → target page) pair, per origin:
 *   applied  — the user says the link is in. The next crawl checks
 *              whether it actually went live, which turns the plan into
 *              an implementation tracker.
 *   rejected — never suggest this pairing again on this page.
 *
 * Stored locally like everything else; nothing is sent anywhere.
 */
(function (ns) {
  'use strict';
  if (ns.decisions) return; // idempotent re-injection guard

  var tok = ns.tokenizer;
  var MAX_RECORDS = 5000; // ~1 MB; oldest decisions fall off first

  function key(origin) { return 'll_decisions:' + origin; }

  /** Pair identity is source+target, so the same target on another page
   *  is still a fresh suggestion. */
  function pairId(sourceUrl, targetUrl) {
    var s = tok.siteKey(sourceUrl);
    var t = tok.siteKey(targetUrl);
    if (!s || !t) return null;
    return s + '>' + t;
  }

  function load(origin) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get(key(origin), function (obj) {
          void chrome.runtime.lastError;
          resolve((obj && obj[key(origin)]) || {});
        });
      } catch (e) { resolve({}); }
    });
  }

  function save(origin, records) {
    return new Promise(function (resolve) {
      // Trim oldest first so a long-running site cannot grow without bound.
      var ids = Object.keys(records);
      if (ids.length > MAX_RECORDS) {
        ids.sort(function (a, b) { return (records[a].at || 0) - (records[b].at || 0); });
        ids.slice(0, ids.length - MAX_RECORDS).forEach(function (id) { delete records[id]; });
      }
      var write = {};
      write[key(origin)] = records;
      try {
        chrome.storage.local.set(write, function () {
          void chrome.runtime.lastError; // a full disk must not break the scan
          resolve(records);
        });
      } catch (e) { resolve(records); }
    });
  }

  /**
   * Record a decision. `anchor` and `keyword` are kept so the verified
   * report can say what was added, not just that something was.
   */
  function record(origin, opts) {
    var id = pairId(opts.sourceUrl, opts.targetUrl);
    if (!id) return Promise.resolve(null);
    return load(origin).then(function (records) {
      if (opts.decision === 'clear') {
        delete records[id];
      } else {
        records[id] = {
          d: opts.decision,
          at: Date.now(),
          s: opts.sourceUrl,
          t: opts.targetUrl,
          a: (opts.anchor || '').slice(0, 80),
          k: (opts.keyword || '').slice(0, 80),
          live: null            // filled by verify() after the next crawl
        };
      }
      return save(origin, records).then(function () { return records[id] || null; });
    });
  }

  /** Was this exact pairing turned down before? */
  function isRejected(records, sourceUrl, targetUrl) {
    if (!records) return false;
    var id = pairId(sourceUrl, targetUrl);
    var rec = id && records[id];
    return !!(rec && rec.d === 'rejected');
  }

  function decisionFor(records, sourceUrl, targetUrl) {
    if (!records) return null;
    var id = pairId(sourceUrl, targetUrl);
    return (id && records[id]) || null;
  }

  /**
   * Check every "applied" decision against the crawl's link graph: is
   * the link actually on the page now? A crawl stores out-edges as
   * interned ids, so resolve them back to page keys.
   *
   * Pages the crawl did not reach are left as null — unknown, not
   * missing, because claiming a link vanished when we simply did not
   * look would be worse than saying nothing.
   */
  function verify(records, model) {
    var out = { applied: 0, live: 0, missing: 0, unchecked: 0, rejected: 0, rows: [] };
    if (!records) return out;

    var idToKey = {};
    if (model && model.ids) {
      Object.keys(model.ids).forEach(function (k) { idToKey[model.ids[k]] = k; });
    }

    Object.keys(records).forEach(function (id) {
      var rec = records[id];
      if (rec.d === 'rejected') { out.rejected++; return; }
      if (rec.d !== 'applied') return;
      out.applied++;

      var parts = id.split('>');
      var sourceKey = parts[0], targetKey = parts[1];
      var page = model && model.pages[sourceKey];

      if (!page || !Array.isArray(page.o)) {
        rec.live = null;
        out.unchecked++;
      } else {
        var found = page.o.some(function (edgeId) { return idToKey[edgeId] === targetKey; });
        rec.live = found;
        if (found) out.live++; else out.missing++;
      }
      out.rows.push({
        source: rec.s, target: rec.t, anchor: rec.a, keyword: rec.k,
        at: rec.at, live: rec.live
      });
    });

    out.rows.sort(function (a, b) { return b.at - a.at; });
    return out;
  }

  ns.decisions = {
    pairId: pairId,
    load: load,
    save: save,
    record: record,
    isRejected: isRejected,
    decisionFor: decisionFor,
    verify: verify
  };
})(self.__linkLens = self.__linkLens || {});
