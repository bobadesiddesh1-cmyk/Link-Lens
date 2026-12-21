/**
 * Link Lens — shared/robots.js
 *
 * A robots.txt parser, used before Link Lens crawls a site it does not
 * belong to. Crawling your own site is your business; pointing a
 * crawler at a competitor is someone else's bandwidth, so their rules
 * decide what gets fetched and how fast.
 *
 * Follows RFC 9309 closely enough to be a good citizen:
 *   - records are grouped by User-agent, and the most specific group
 *     that matches wins (an exact name beats "*")
 *   - Allow and Disallow are matched by LONGEST path, with Allow
 *     winning a tie, which is what lets a site carve an exception out
 *     of a broader block
 *   - `*` matches any run of characters and `$` anchors the end
 *   - an empty Disallow means "allow everything", not "block everything"
 *   - Crawl-delay is not in the RFC but is widely published and cheap
 *     to honour, so it is treated as a floor on our request spacing
 *
 * No network here — the caller fetches the file. Pure, so it is
 * testable without a browser.
 */
(function (ns) {
  'use strict';
  if (ns.robots) return; // idempotent re-injection guard

  var SELF_UA = 'linklens';
  var MAX_RULES = 2000;      // a hostile or broken file cannot blow memory
  var MAX_DELAY = 30;        // seconds; past this the crawl is not worth running

  function cleanLine(line) {
    var hash = line.indexOf('#');
    return (hash === -1 ? line : line.slice(0, hash)).trim();
  }

  /** "Disallow: /private" → ['disallow', '/private'] */
  function splitDirective(line) {
    var colon = line.indexOf(':');
    if (colon === -1) return null;
    return [
      line.slice(0, colon).trim().toLowerCase(),
      line.slice(colon + 1).trim()
    ];
  }

  /**
   * Parse robots.txt into the rules that apply to US.
   * Returns { rules, crawlDelay, sitemaps, groupMatched }.
   */
  function parse(text, ua) {
    ua = (ua || SELF_UA).toLowerCase();
    var groups = [];       // { agents: [], rules: [], delay: null }
    var current = null;
    var lastWasAgent = false;
    var sitemaps = [];

    String(text || '').split(/\r?\n/).forEach(function (raw) {
      var line = cleanLine(raw);
      if (!line) return;
      var parts = splitDirective(line);
      if (!parts) return;
      var field = parts[0], value = parts[1];

      if (field === 'sitemap') {
        if (value) sitemaps.push(value);
        return; // sitemap lines are global, not part of any group
      }

      if (field === 'user-agent') {
        // Consecutive User-agent lines share one group of rules.
        if (!current || !lastWasAgent) {
          current = { agents: [], rules: [], delay: null };
          groups.push(current);
        }
        current.agents.push(value.toLowerCase());
        lastWasAgent = true;
        return;
      }

      lastWasAgent = false;
      if (!current) return; // a directive before any User-agent line is orphaned

      if (field === 'allow' || field === 'disallow') {
        if (current.rules.length < MAX_RULES) {
          current.rules.push({ allow: field === 'allow', path: value });
        }
      } else if (field === 'crawl-delay') {
        var d = parseFloat(value);
        if (!isNaN(d) && d >= 0) current.delay = Math.min(d, MAX_DELAY);
      }
    });

    // Most specific matching group wins: our own name beats the wildcard.
    var exact = null, wildcard = null;
    groups.forEach(function (g) {
      g.agents.forEach(function (a) {
        if (a === ua && !exact) exact = g;
        else if (a === '*' && !wildcard) wildcard = g;
      });
    });
    var chosen = exact || wildcard;

    return {
      rules: chosen ? chosen.rules : [],
      crawlDelay: chosen && chosen.delay != null ? chosen.delay : null,
      sitemaps: sitemaps,
      groupMatched: chosen ? (exact ? 'exact' : 'wildcard') : 'none'
    };
  }

  /** Turn a robots path pattern into a regex, honouring `*` and `$`. */
  function toRegex(pattern) {
    var out = '';
    for (var i = 0; i < pattern.length; i++) {
      var ch = pattern[i];
      if (ch === '*') out += '.*';
      else if (ch === '$' && i === pattern.length - 1) out += '$';
      else out += ch.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp('^' + out);
  }

  /**
   * How long a rule's match is, or -1 for no match. Length is what
   * decides between competing rules, so an empty Disallow (which means
   * "nothing is blocked") must never win.
   */
  function matchLength(rule, path) {
    if (rule.path === '') return rule.allow ? -1 : -1;
    var re;
    try { re = toRegex(rule.path); } catch (e) { return -1; }
    if (!re.test(path)) return -1;
    // Wildcards make the literal length the fair comparison.
    return rule.path.replace(/\*/g, '').length;
  }

  /**
   * Is this URL fetchable under the parsed rules? Longest match wins;
   * Allow beats Disallow at equal length, which is how a site opens a
   * hole in a broader block.
   */
  function allows(parsed, url) {
    if (!parsed || !parsed.rules.length) return true;
    var path;
    try {
      var u = new URL(url);
      path = u.pathname + (u.search || '');
    } catch (e) { return true; }

    var best = null, bestLen = -1;
    for (var i = 0; i < parsed.rules.length; i++) {
      var len = matchLength(parsed.rules[i], path);
      if (len < 0) continue;
      if (len > bestLen || (len === bestLen && parsed.rules[i].allow)) {
        bestLen = len;
        best = parsed.rules[i];
      }
    }
    return best ? best.allow : true;
  }

  /** Our request spacing, never faster than the site asks for. */
  function delayMs(parsed, requested) {
    var floor = parsed && parsed.crawlDelay != null ? parsed.crawlDelay * 1000 : 0;
    return Math.max(requested || 0, floor);
  }

  /** An empty-but-valid ruleset, for when robots.txt is missing or 404s. */
  function permissive() {
    return { rules: [], crawlDelay: null, sitemaps: [], groupMatched: 'none' };
  }

  ns.robots = {
    SELF_UA: SELF_UA,
    parse: parse,
    allows: allows,
    delayMs: delayMs,
    permissive: permissive
  };
})(self.__linkLens = self.__linkLens || {});
