/**
 * Link Lens — shared/compare.js
 *
 * Put your internal link structure next to a competitor's.
 *
 * Everything the crawler builds is site-agnostic — the editorial link
 * graph, internal PageRank, click depth, the anchor histogram — so the
 * same model works for a site you do not own. What is missing for a
 * competitor is Search Console: there is no ranking evidence for their
 * pages, so this compares STRUCTURE only and never pretends otherwise.
 *
 * Pure: two crawl models in, numbers out. No DOM, no chrome.*.
 */
(function (ns) {
  'use strict';
  if (ns.compare) return; // idempotent re-injection guard

  // (textstats is no longer needed here: topic filtering is share-based)

  function median(values) {
    if (!values.length) return 0;
    var v = values.slice().sort(function (a, b) { return a - b; });
    return v[Math.floor(v.length / 2)];
  }

  /**
   * The structural fingerprint of one site. Every figure is a rate or a
   * median rather than a raw count, because a 300-page site and a
   * 3,000-page site are otherwise incomparable.
   */
  function profile(model) {
    if (!model) return null;
    var keys = Object.keys(model.pages);
    if (!keys.length) return null;

    var inbound = [], outbound = [];
    var orphans = 0, totalEdges = 0;
    keys.forEach(function (k) {
      var inb = model.inbound[k] || 0;
      inbound.push(inb);
      if (inb === 0) orphans++;
      var out = (model.pages[k].o || []).length;
      outbound.push(out);
      totalEdges += out;
    });

    // Click depth from the homepage, over editorial links only.
    var depths = ns.intel.clickDepth(model);
    var depthValues = [], buried = 0;
    if (depths) {
      keys.forEach(function (k) {
        var d = depths[k];
        if (d === undefined) return;
        if (d === Infinity) { buried++; return; }
        depthValues.push(d);
        if (d > 3) buried++;
      });
    }

    // Anchor variety: how many DIFFERENT anchors point at each target,
    // and how often one anchor dominates.
    var variety = [], dominated = 0, withAnchors = 0;
    Object.keys(model.anchors || {}).forEach(function (k) {
      var list = model.anchors[k] || [];
      if (!list.length) return;
      withAnchors++;
      variety.push(list.length);
      var total = 0, top = 0;
      list.forEach(function (a) { total += a[1]; if (a[1] > top) top = a[1]; });
      if (total >= 3 && top / total >= 0.7) dominated++;
    });

    return {
      pages: keys.length,
      orphanRate: Math.round(orphans / keys.length * 100),
      medianInbound: median(inbound),
      linksPerPage: Math.round(totalEdges / keys.length * 10) / 10,
      medianDepth: depthValues.length ? median(depthValues) : null,
      buriedRate: depths ? Math.round(buried / keys.length * 100) : null,
      anchorVariety: variety.length ? Math.round(median(variety) * 10) / 10 : 0,
      dominatedRate: withAnchors ? Math.round(dominated / withAnchors * 100) : 0,
      hasDepth: !!depths
    };
  }

  /** The pages a site votes for hardest with its own internal links. */
  function moneyPages(model, limit) {
    if (!model) return [];
    var auth = ns.intel.authority(model);
    var keys = Object.keys(model.pages);
    var rows = keys.map(function (k) {
      var page = model.pages[k];
      return {
        key: k,
        title: (page.t || page.h || k).split(/\s[|\u2013\u2014:\u00b7]\s/)[0],
        inbound: model.inbound[k] || 0,
        authority: auth && auth[k] != null ? Math.round(auth[k] * 100) / 100 : null
      };
    });
    rows.sort(function (a, b) {
      if (b.authority != null && a.authority != null && b.authority !== a.authority) {
        return b.authority - a.authority;
      }
      return b.inbound - a.inbound;
    });
    return rows.slice(0, limit || 15);
  }

  /**
   * A cluster's terms are STEMMED, because that is how the crawler
   * stores them — "savings account rates" is held as "account rat".
   * Showing that to a person reads like a bug, so a cluster is labelled
   * with the title of its best-linked page instead, which is also the
   * more useful thing to see.
   */
  function clusterLabel(model, members) {
    var best = null, bestIn = -1;
    members.forEach(function (k) {
      var inb = model.inbound[k] || 0;
      if (inb > bestIn) { bestIn = inb; best = k; }
    });
    if (!best) return '';
    var page = model.pages[best];
    var title = (page && (page.h || page.t)) || best;
    return String(title).split(/\s[|\u2013\u2014:\u00b7]\s/)[0].trim().slice(0, 70);
  }

  /**
   * How many pages carry a topic, and how tightly those pages link to
   * one another. Density is internal links per page WITHIN the cluster:
   * a silo scores high, a pile of unconnected posts scores near zero.
   */
  function clusterDensity(model, term) {
    var members = [];
    Object.keys(model.pages).forEach(function (k) {
      var terms = model.pages[k].k || [];
      for (var i = 0; i < terms.length; i++) {
        if (terms[i][0] === term) { members.push(k); return; }
      }
    });
    if (members.length < 2) {
      return { pages: members.length, density: 0, links: 0,
               label: clusterLabel(model, members), members: members };
    }

    var inCluster = {};
    members.forEach(function (k) { inCluster[k] = true; });
    var idToKey = {};
    Object.keys(model.ids || {}).forEach(function (k) { idToKey[model.ids[k]] = k; });

    var links = 0;
    members.forEach(function (k) {
      (model.pages[k].o || []).forEach(function (edge) {
        var target = idToKey[edge];
        if (target && target !== k && inCluster[target]) links++;
      });
    });
    return {
      pages: members.length,
      links: links,
      density: Math.round(links / members.length * 100) / 100,
      label: clusterLabel(model, members),
      members: members
    };
  }

  /** Multi-word topics a site actually covers, by how many pages carry them. */
  function topics(model, limit) {
    if (!model) return [];
    var counts = {};
    Object.keys(model.pages).forEach(function (k) {
      var terms = (model.pages[k].k || []).slice(0, 8);
      terms.forEach(function (t) {
        var term = t[0];
        if (term.indexOf(' ') === -1) return;              // phrases only
        // Drop genuine site-wide boilerplate — a phrase on most pages is
        // the brand or the footer, not a topic. Judged as a SHARE of the
        // site rather than by raw idf, which reads very differently on a
        // 20-page site and a 2,000-page one, and only once the site is
        // big enough for "most pages" to mean anything.
        if (model.totalDocs >= 10 &&
            (model.df[term] || 0) / model.totalDocs > 0.5) return;
        counts[term] = (counts[term] || 0) + 1;
      });
    });
    return Object.keys(counts)
      .map(function (term) { return { term: term, pages: counts[term] }; })
      .filter(function (r) { return r.pages >= 2; })
      .sort(function (a, b) { return b.pages - a.pages; })
      .slice(0, limit || 40);
  }

  /**
   * Topics the competitor builds a cluster around that you do not.
   *
   * Two separate gaps, and the difference matters:
   *   missing  — you have almost no pages on it (a content gap)
   *   loose    — you have the pages but they barely link to each other
   *              (a linking gap, which is the one this tool can fix)
   */
  function topicGap(mine, theirs, limit) {
    if (!mine || !theirs) return [];
    var theirTopics = topics(theirs, 60);
    var out = [];

    theirTopics.forEach(function (t) {
      var theirCluster = clusterDensity(theirs, t.term);
      if (theirCluster.pages < 3) return;                   // not a cluster yet

      var mineCluster = clusterDensity(mine, t.term);
      var kind = null;
      if (mineCluster.pages <= 1) kind = 'missing';
      else if (mineCluster.density < theirCluster.density / 2) kind = 'loose';
      if (!kind) return;

      out.push({
        term: t.term,
        // What the user reads: their cluster's best-linked page title,
        // falling back to mine, and only then to the stemmed term.
        label: theirCluster.label || mineCluster.label || t.term,
        kind: kind,
        theirPages: theirCluster.pages,
        theirDensity: theirCluster.density,
        myPages: mineCluster.pages,
        myDensity: mineCluster.density,
        // How much denser theirs is, for ranking the list.
        gap: Math.round((theirCluster.density - mineCluster.density) * 100) / 100
      });
    });

    out.sort(function (a, b) {
      if (a.kind !== b.kind) return a.kind === 'loose' ? -1 : 1; // fixable first
      return b.gap - a.gap;
    });
    return out.slice(0, limit || 25);
  }

  /** Everything the Compare tab needs, in one object. */
  function build(mine, theirs, opts) {
    opts = opts || {};
    var a = profile(mine), b = profile(theirs);
    if (!a || !b) return null;
    return {
      mine: a,
      theirs: b,
      myMoneyPages: moneyPages(mine, opts.limit || 10),
      theirMoneyPages: moneyPages(theirs, opts.limit || 10),
      gaps: topicGap(mine, theirs, opts.gapLimit || 25),
      builtAt: Date.now()
    };
  }

  ns.compare = {
    profile: profile,
    clusterLabel: clusterLabel,
    moneyPages: moneyPages,
    clusterDensity: clusterDensity,
    topics: topics,
    topicGap: topicGap,
    build: build
  };
})(self.__linkLens = self.__linkLens || {});
