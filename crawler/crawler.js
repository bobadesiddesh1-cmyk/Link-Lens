/**
 * Link Lens — crawler/crawler.js  (runs in the offscreen document)
 *
 * Crawls the site's sitemap URLs one at a time (polite, configurable
 * delay), extracts a compact content profile per page, and accumulates
 * the site-wide link graph. State is persisted to chrome.storage.local
 * after every batch, so a crawl survives tab switches, navigation, and
 * even a service-worker restart (the background alarm resumes it).
 *
 * Per-page profile (kept small — 2,000 pages must fit in storage):
 *   t: <title>, h: first H1, d: meta description (trimmed),
 *   w: word count, k: top TF terms [[term, count], ...]
 * Aggregates: df (document frequency), inbound (link counts),
 *   anchors (anchor text histogram per target).
 */
(function (ns) {
  'use strict';

  var tok = ns.tokenizer;
  var ts = ns.textstats;

  var CRAWL_VERSION = 2; // v2 adds the out-edge list (for authority flow)
  var PERSIST_EVERY = 8;      // pages between storage writes
  var FETCH_TIMEOUT = 15000;
  var MAX_TERMS_PER_PAGE = 30;
  var MAX_ANCHORS_PER_TARGET = 8;
  var MAX_ERRORS = 50;

  var state = null;
  var robots = null;   // rules for the origin being crawled, when third-party    // live crawl record
  var running = false;
  var stopRequested = false;
  var sincePersist = 0;

  function key(origin) { return 'll_crawl:' + origin; }

  function load(origin) {
    return chrome.storage.local.get(key(origin)).then(function (o) {
      return o[key(origin)] || null;
    });
  }

  var DF_SOFT_CAP = 40000;

  /**
   * Keep the document-frequency table from exploding on big sites.
   * Terms seen on exactly one page carry no comparative signal (idf()
   * already treats unknown terms as maximally rare), and they are the
   * bulk of the table — dropping them keeps a 2,000-page crawl inside
   * chrome.storage.local's 10 MB budget.
   */
  function pruneDf() {
    var keys = Object.keys(state.df);
    if (keys.length <= DF_SOFT_CAP) return;
    for (var i = 0; i < keys.length; i++) {
      if (state.df[keys[i]] <= 1) delete state.df[keys[i]];
    }
    state.dfPruned = true;
  }

  function persist() {
    if (!state) return Promise.resolve();
    pruneDf();
    state.updatedAt = Date.now();
    var obj = {};
    obj[key(state.origin)] = state;
    return chrome.storage.local.set(obj).catch(function (e) {
      // Storage full: stop cleanly rather than corrupting the record.
      state.status = 'error';
      state.lastError = String(e && e.message || e);
      running = false;
    });
  }

  function report(extra) {
    var msg = {
      type: 'LL_CRAWL_PROGRESS',
      origin: state.origin,
      status: state.status,
      done: state.done,
      failed: state.failed,
      total: state.total,
      pages: Object.keys(state.pages).length
    };
    if (extra) Object.assign(msg, extra);
    chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; });
  }

  /* ------------------------------------------------------------------ *
   * Page profiling
   * ------------------------------------------------------------------ */

  var SKIP = 'script,style,noscript,template,svg,nav,footer,aside,form,iframe,button,select';

  function mainText(doc) {
    var root = doc.querySelector('article') || doc.querySelector('main') ||
      doc.querySelector('[role="main"]') || doc.body;
    if (!root) return '';
    // Clone so removals don't disturb link extraction below.
    var clone = root.cloneNode(true);
    var junk = clone.querySelectorAll(SKIP);
    for (var i = 0; i < junk.length; i++) junk[i].remove();
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /**
   * The element whose links count as EDITORIAL links. Site-wide nav and
   * footer links are boilerplate — counting them would make every page
   * look well-linked and hide true orphans, so they are excluded.
   */
  function linkRoot(doc) {
    return doc.querySelector('article') || doc.querySelector('main') ||
      doc.querySelector('[role="main"]') || doc.body;
  }

  function inBoilerplate(el, root) {
    for (var n = el; n && n !== root; n = n.parentElement) {
      var tag = n.tagName;
      if (tag === 'NAV' || tag === 'FOOTER' || tag === 'ASIDE' || tag === 'HEADER') return true;
      var role = n.getAttribute && n.getAttribute('role');
      if (role === 'navigation' || role === 'banner' || role === 'contentinfo') return true;
    }
    return false;
  }

  /**
   * Indexability, read from the page rather than assumed.
   * A noindex page must never be recommended as a link target: the link
   * would pass equity to something Google will not rank, and it lands in
   * a client deliverable as an error.
   */
  function robotsFlags(doc) {
    var out = { noindex: false, nofollow: false };
    var metas = doc.querySelectorAll('meta[name]');
    for (var i = 0; i < metas.length; i++) {
      var name = (metas[i].getAttribute('name') || '').toLowerCase();
      // googlebot overrides the generic robots directive
      if (name !== 'robots' && name !== 'googlebot') continue;
      var content = (metas[i].getAttribute('content') || '').toLowerCase();
      if (/\bnoindex\b/.test(content)) out.noindex = true;
      if (/\bnofollow\b/.test(content)) out.nofollow = true;
      if (/\bnone\b/.test(content)) { out.noindex = true; out.nofollow = true; }
    }
    return out;
  }

  /** The URL this page declares as canonical, when it points elsewhere. */
  function canonicalOf(doc, pageUrl) {
    var link = doc.querySelector('link[rel="canonical"]');
    if (!link) return null;
    var href = link.getAttribute('href');
    if (!href) return null;
    var key = tok.siteKey(href, pageUrl);
    if (!key || key === tok.siteKey(pageUrl)) return null; // self-canonical
    return key;
  }

  /** rel="nofollow"/"ugc"/"sponsored" links pass no equity, so they are not
   *  editorial inbound links either. */
  function isNofollow(a) {
    var rel = (a.getAttribute('rel') || '').toLowerCase();
    return /\b(nofollow|ugc|sponsored)\b/.test(rel);
  }

  function profile(html, pageUrl) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var titleEl = doc.querySelector('title');
    var h1 = doc.querySelector('h1');
    var desc = doc.querySelector('meta[name="description"]');
    var robots = robotsFlags(doc);
    var canonical = canonicalOf(doc, pageUrl);
    var text = mainText(doc);
    var counts = ts.termCounts(text);

    // Outbound EDITORIAL internal links + their anchor text.
    var links = [];
    var root = linkRoot(doc);
    var anchors = root ? root.querySelectorAll('a[href]') : [];
    var seen = new Set();
    for (var i = 0; i < anchors.length; i++) {
      var href = anchors[i].getAttribute('href');
      if (!href) continue;
      if (inBoilerplate(anchors[i], root)) continue; // nav/footer boilerplate
      if (robots.nofollow || isNofollow(anchors[i])) continue; // passes no equity
      var k = tok.siteKey(href, pageUrl);
      if (!k || !tok.sameSite(new URL(href, pageUrl).href, pageUrl)) continue;
      var anchorText = (anchors[i].textContent || '').replace(/\s+/g, ' ').trim();
      var dedupe = k + '\u0000' + anchorText.toLowerCase();
      if (seen.has(dedupe)) continue;      // same link repeated on the page
      seen.add(dedupe);
      links.push([k, anchorText.slice(0, 80)]);
    }

    return {
      p: {
        t: (titleEl && titleEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140),
        h: (h1 && h1.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140),
        d: (desc && desc.getAttribute('content') || '').replace(/\s+/g, ' ').trim().slice(0, 180),
        w: text ? text.split(' ').length : 0,
        k: ts.topTerms(counts, MAX_TERMS_PER_PAGE),
        x: robots.noindex ? 1 : 0,          // excluded from search
        c: canonical || undefined           // canonical elsewhere
      },
      terms: counts,
      links: links
    };
  }

  /** Intern a page key to a small integer so edge lists stay compact. */
  function idOf(key) {
    var id = state.ids[key];
    if (id === undefined) { id = state.nextId++; state.ids[key] = id; }
    return id;
  }

  function absorb(pageKey, prof, selfKey) {
    state.pages[pageKey] = prof.p;

    // Document frequency: count each distinct term once per page.
    prof.terms.forEach(function (_, term) {
      state.df[term] = (state.df[term] || 0) + 1;
    });

    // Link graph: inbound counts + anchor histograms (never self-links),
    // plus the out-edge list that powers internal authority flow.
    var out = [];
    var outSeen = new Set();
    for (var i = 0; i < prof.links.length; i++) {
      var targetKey = prof.links[i][0];
      var anchorText = prof.links[i][1];
      if (targetKey === selfKey) continue;
      if (!outSeen.has(targetKey)) { outSeen.add(targetKey); out.push(idOf(targetKey)); }
      state.inbound[targetKey] = (state.inbound[targetKey] || 0) + 1;
      if (!anchorText) continue;
      var list = state.anchors[targetKey] || (state.anchors[targetKey] = []);
      var hit = null;
      for (var j = 0; j < list.length; j++) {
        if (list[j][0].toLowerCase() === anchorText.toLowerCase()) { hit = list[j]; break; }
      }
      if (hit) hit[1]++;
      else if (list.length < MAX_ANCHORS_PER_TARGET) list.push([anchorText, 1]);
    }
    state.pages[pageKey].o = out;   // out-edges, as interned ids
  }

  /* ------------------------------------------------------------------ *
   * Crawl loop
   * ------------------------------------------------------------------ */

  function fetchPage(url) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, FETCH_TIMEOUT);
    return fetch(url, { credentials: 'include', redirect: 'follow', signal: controller.signal })
      .then(function (res) {
        clearTimeout(timer);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct && ct.indexOf('html') === -1) throw new Error('not HTML');
        return res.text();
      }, function (err) {
        clearTimeout(timer);
        throw (err && err.name === 'AbortError') ? new Error('timeout') : err;
      });
  }

  function step() {
    if (!running || stopRequested) {
      state.status = stopRequested ? 'paused' : state.status;
      running = false;
      return persist().then(report);
    }
    if (state.queue.length === 0) {
      state.status = 'done';
      running = false;
      return persist().then(function () { report({ finished: true }); });
    }

    var url = state.queue.shift();
    // Their rules decide what we may fetch. A blocked URL is not a
    // failure — it is a page we were asked not to look at.
    if (state.respectRobots && robots && !ns.robots.allows(robots, url)) {
      state.blocked = (state.blocked || 0) + 1;
      state.done++;
      return Promise.resolve().then(step);
    }
    var started = Date.now();
    var pageKey = tok.siteKey(url);

    return fetchPage(url).then(function (html) {
      var prof = profile(html, url);
      absorb(pageKey, prof, pageKey);
      state.done++;
    }).catch(function (err) {
      state.failed++;
      if (state.errors.length < MAX_ERRORS) {
        state.errors.push({ url: url, error: String(err && err.message || err) });
      }
    }).then(function () {
      report({ url: url });
      if (++sincePersist >= PERSIST_EVERY) { sincePersist = 0; return persist(); }
    }).then(function () {
      var wait = Math.max(0, state.delayMs - (Date.now() - started));
      return new Promise(function (r) { setTimeout(r, wait); });
    }).then(step);
  }

  /* ------------------------------------------------------------------ *
   * Commands (from the service worker)
   * ------------------------------------------------------------------ */

  /**
   * Prepare a crawl of a site that is not the user's own: read its
   * robots.txt, and find its sitemap ourselves. For the user's own site
   * the content script has already done the discovery from the page, so
   * neither step runs.
   */
  function prepareForeign(msg) {
    if (!msg.respectRobots) { robots = null; return Promise.resolve(msg); }
    // NOT fetchPage: that one rejects anything whose content-type is not
    // HTML, so it would throw on every text/plain robots.txt and leave
    // us quietly permissive — the worst possible failure for this file.
    return ns.sitemap.fetchText(msg.origin + '/robots.txt').then(function (text) {
      robots = ns.robots.parse(text, ns.robots.SELF_UA);
      return text;
    }).catch(function () {
      robots = ns.robots.permissive(); // absent or unreachable: nothing to obey
      return '';
    }).then(function () {
      msg.delayMs = ns.robots.delayMs(robots, msg.delayMs || 1000);
      if (msg.urls && msg.urls.length) return msg;
      // No list supplied, so discover it here rather than in the page.
      return ns.sitemap.discover(msg.origin, function (note) {
        chrome.runtime.sendMessage({
          type: 'LL_CRAWL_PROGRESS', origin: msg.origin, status: 'running',
          done: 0, failed: 0, total: 0, pages: 0, note: note
        }, function () { void chrome.runtime.lastError; });
      }).then(function (found) {
        msg.urls = (found.urls || []).map(function (u) { return u.loc || u; });
        msg.discovered = { count: msg.urls.length, source: found.source, shallow: !!found.shallow };
        return msg;
      }).catch(function (e) {
        throw new Error('Could not find a sitemap for ' + msg.origin + ' (' +
          String(e && e.message || e) + '). The comparison needs one.');
      });
    });
  }

  function start(msg) {
    stopRequested = false;
    return prepareForeign(msg).then(function () {
    return load(msg.origin).then(function (existing) {
      var reuse = existing && existing.version === CRAWL_VERSION &&
        !msg.fresh && existing.origin === msg.origin;

      if (reuse && existing.queue && existing.queue.length > 0) {
        state = existing;                 // resume where we left off
      } else {
        var urls = (msg.urls || []).slice(0, msg.limit || 2000);
        // Hub pages (the homepage especially) are often absent from the
        // sitemap yet carry the most outgoing editorial links — crawl the
        // site root too so the link graph isn't missing its biggest node.
        var rootUrl = msg.origin + '/';
        var haveRoot = urls.some(function (u) {
          return tok.siteKey(u) === tok.siteKey(rootUrl);
        });
        if (!haveRoot) urls.unshift(rootUrl);
        state = {
          version: CRAWL_VERSION,
          origin: msg.origin,
          startedAt: Date.now(),
          updatedAt: Date.now(),
          status: 'running',
          total: urls.length,
          done: 0,
          failed: 0,
          delayMs: msg.delayMs || 1000,
          queue: urls,
          pages: {},
          ids: {},
          nextId: 0,
          df: {},
          inbound: {},
          anchors: {},
          errors: []
        };
      }
      if (!state.ids) { state.ids = {}; state.nextId = 0; }
      state.status = 'running';
      if (msg.delayMs) state.delayMs = msg.delayMs;
      running = true;
      sincePersist = 0;
      state.respectRobots = !!msg.respectRobots;
      report({ started: true });
      step();
      return { ok: true, total: state.total, resumed: !!reuse,
               discovered: msg.discovered || null,
               crawlDelay: robots && robots.crawlDelay };
    });
    });
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || msg.target !== 'll-offscreen') return;

    if (msg.type === 'LL_CRAWL_START') {
      if (running) { sendResponse({ ok: false, error: 'A crawl is already running.' }); return; }
      // Acknowledge SYNCHRONOUSLY. Deferred sendResponse across the
      // offscreen boundary is unreliable when several listeners live in
      // the same document, so failures are reported via progress events
      // instead of the reply channel.
      sendResponse({ ok: true, accepted: true });
      start(msg).catch(function (e) {
        var message = String(e && e.message || e);
        if (state) { state.status = 'error'; state.lastError = message; }
        chrome.runtime.sendMessage({
          type: 'LL_CRAWL_PROGRESS', origin: msg.origin, status: 'error',
          done: 0, failed: 0, total: 0, pages: 0, error: message
        }, function () { void chrome.runtime.lastError; });
      });
      return;
    }
    if (msg.type === 'LL_CRAWL_STOP') {
      stopRequested = true;
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'LL_CRAWL_PING') {
      sendResponse({ ok: true, running: running, origin: state ? state.origin : null });
      return;
    }
  });
})(self.__linkLens = self.__linkLens || {});
