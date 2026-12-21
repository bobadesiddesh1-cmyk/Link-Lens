/**
 * Link Lens — popup/popup.js
 * Scan tab: injects the content-script bundle into the active tab
 * (activeTab + scripting) and drives LL_SCAN / LL_REBUILD / LL_CLEAR.
 * Bulk / Keyword / Site intel tabs: drive the background worker
 * (crawler + planner in the offscreen document) via background.js and
 * render its persisted progress, so runs survive the panel closing.
 */
'use strict';

var ns = self.__linkLens; // tokenizer + csv, loaded by popup.html

var CONTENT_FILES = [
  'shared/tokenizer.js',
  'shared/textstats.js',
  'shared/gsc.js',
  'shared/intel.js',
  'shared/theme.js',
  'shared/decisions.js',
  'shared/robots.js',
  'shared/compare.js',
  'shared/storage.js',
  'shared/csv.js',
  'content/sitemap.js',
  'content/indexer.js',
  'content/matcher.js',
  'content/highlighter.js',
  'content/card.js',
  'content/panel.js',
  'content/main.js'
];

var tab = null;         // active tab
var origin = null;      // its origin
var lastSummary = null; // last scan summary, for the debug-info copy

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function $(id) { return document.getElementById(id); }

function show(el) { el.classList.remove('hidden'); }
function hide(el) { el.classList.add('hidden'); }

function sendToTab(msg) {
  return new Promise(function (resolve, reject) {
    chrome.tabs.sendMessage(tab.id, msg, function (res) {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(res);
    });
  });
}

function sendToBackground(msg) {
  return new Promise(function (resolve) {
    chrome.runtime.sendMessage(msg, function (res) {
      void chrome.runtime.lastError;
      resolve(res);
    });
  });
}

/**
 * Make sure we can script the current site. activeTab (icon click) covers
 * the first run; otherwise ask Chrome ONCE for this site via optional
 * host permissions — after the user approves, scans work on this site
 * permanently, across tab switches and reloads.
 */
function ensureSiteAccess() {
  return new Promise(function (resolve, reject) {
    var req = { origins: [origin + '/*'] };
    chrome.permissions.contains(req, function (has) {
      if (has) return resolve(true);
      chrome.permissions.request(req, function (granted) {
        void chrome.runtime.lastError;
        resolve(!!granted); // not granted → fall back to activeTab attempt
      });
    });
  });
}

function injectBundle() {
  return chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: CONTENT_FILES
  }).then(function () {
    return sendToTab({ type: 'LL_PING' });
  });
}

/** Inject the content bundle once; a live LL_PING short-circuits. */
function ensureInjected() {
  return sendToTab({ type: 'LL_PING' }).catch(function () {
    return ensureSiteAccess().then(injectBundle);
  });
}

function fail(el, message) {
  el.textContent = message;
  show(el);
}

/** Map Chrome's activeTab denial to an actionable instruction. */
function friendlyError(err) {
  var m = String(err && err.message || err);
  if (/cannot access|cannot be scripted|activeTab|not been invoked|missing host permission/i.test(m)) {
    return 'Chrome blocked access to this page. Click the button again and choose "Allow" when Chrome asks for permission on this site (one-time per site).';
  }
  return 'Could not run on this page: ' + m;
}

function timeAgo(ts) {
  var mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + ' min ago';
  var hrs = Math.round(mins / 60);
  return hrs + ' h ago';
}

/* ------------------------------------------------------------------ *
 * Scan tab
 * ------------------------------------------------------------------ */

function refreshCacheStatus() {
  var key = 'll_index:' + origin;
  chrome.storage.local.get(key, function (obj) {
    var entry = obj[key];
    var dot = $('cache-dot');
    var fresh = entry && entry.builtAt &&
      (Date.now() - entry.builtAt) < 24 * 60 * 60 * 1000;
    if (fresh) {
      dot.className = 'dot fresh';
      $('cache-text').textContent = 'Site index cached — ' +
        entry.targets.length + ' targets';
      $('cache-sub').textContent =
        (entry.shallow ? 'Shallow mode (no sitemap). ' : '') +
        'Built ' + timeAgo(entry.builtAt) + ' · source: ' + (entry.source || 'sitemap');
    } else {
      dot.className = 'dot stale';
      $('cache-text').textContent = 'No site index cached for ' + new URL(origin).hostname;
      $('cache-sub').textContent = 'First scan will fetch the sitemap and build it (cached 24 h).';
    }
  });
}

function setScanBusy(busy) {
  $('btn-scan').disabled = busy;
  $('btn-rebuild').disabled = busy;
}

function runScan(msgType) {
  hide($('scan-error'));
  hide($('scan-result'));
  setScanBusy(true);
  var prog = $('scan-progress');
  prog.innerHTML = '<span class="spin">◌</span> Starting…';
  show(prog);

  ensureInjected().then(function () {
    return sendToTab({ type: msgType, force: false });
  }).then(function (res) {
    setScanBusy(false);
    hide(prog);
    if (!res || !res.ok) {
      fail($('scan-error'), (res && res.error) || 'Scan failed — try reloading the page.');
      return;
    }
    var s = res.summary;
    $('result-count').textContent = s.suggestions;
    $('result-label').textContent =
      s.suggestions === 1 ? 'opportunity highlighted on the page'
        : 'opportunities highlighted on the page';
    $('result-sub').textContent =
      s.alreadyLinked + ' already linked · ' + s.targetCount + ' targets' +
      (s.shallow ? ' (shallow mode)' : '') +
      ' · matched ' + s.wordCount + ' words in ' + s.elapsedMs + ' ms';
    if (s.diagnosis) {
      $('result-diagnosis').textContent = s.diagnosis;
      show($('result-diagnosis'));
      lastSummary = s;
      show($('btn-debug'));
    } else {
      hide($('result-diagnosis'));
      hide($('btn-debug'));
    }
    show($('scan-result'));
    refreshCacheStatus();
  }).catch(function (err) {
    setScanBusy(false);
    hide(prog);
    fail($('scan-error'), friendlyError(err));
  });
}

/* ------------------------------------------------------------------ *
 * Bulk tab
 * ------------------------------------------------------------------ */

function parseBulkUrls(raw) {
  var lines = raw.split(/\r?\n/).map(function (l) { return l.trim(); })
    .filter(function (l) { return l.length > 0; });
  if (lines.length === 0) throw new Error('Paste at least one URL.');
  if (lines.length > 500) throw new Error('Maximum 500 URLs per batch (you pasted ' + lines.length + ').');
  var seen = new Set();
  var urls = [];
  for (var i = 0; i < lines.length; i++) {
    var u;
    try { u = new URL(lines[i]); }
    catch (e) { throw new Error('Not a valid URL: "' + lines[i] + '"'); }
    if (u.origin !== origin) {
      throw new Error('Off-domain URL (must be on ' + new URL(origin).hostname + '): ' + lines[i]);
    }
    if (!seen.has(u.href)) { seen.add(u.href); urls.push(u.href); }
  }
  return urls;
}

function startBulk() {
  hide($('bulk-error'));
  hide($('bulk-done'));
  var urls;
  try {
    urls = parseBulkUrls($('bulk-urls').value);
  } catch (err) {
    fail($('bulk-error'), err.message);
    return;
  }
  $('btn-bulk').disabled = true;
  show($('btn-bulk-cancel'));
  var resume = canResume('audit');

  // The site index must exist for the background worker; a scan builds it.
  ensureInjected().then(function () {
    return sendToTab({ type: 'LL_INDEX_URLS', force: false });
  }).then(function () {
    // A paused batch resumes where it stopped; anything else starts clean.
    if (!resume) return sendToBackground({ type: 'LL_PLAN_CLEAR', mode: 'audit', origin: origin });
  }).then(function () {
    return sendToBackground({
      type: 'LL_PLAN_START', mode: 'audit', origin: origin, urls: urls, fresh: !resume,
      limit: 500, delayMs: parseInt($('crawl-speed').value, 10) || 1000
    });
  }).then(function (res) {
    if (!res || !res.ok) {
      $('btn-bulk').disabled = false;
      hide($('btn-bulk-cancel'));
      fail($('bulk-error'), (res && res.error) || 'Could not start the batch.');
      return;
    }
    refreshRun('audit');
  }).catch(function (err) {
    $('btn-bulk').disabled = false;
    hide($('btn-bulk-cancel'));
    fail($('bulk-error'), friendlyError(err));
  });
}

var runState = { audit: null, keywords: null }; // last known background state

/** Is there a paused run of this mode that the Start button should resume? */
function canResume(mode, keywords) {
  var p = runState[mode];
  if (!p || p.status === 'running' || !(p.remaining > 0)) return false;
  if (mode === 'keywords') {
    // Changing the keyword list means a new run, not a resume.
    var prev = (p.keywords || []).slice().sort().join('\n');
    var next = (keywords || []).slice().sort().join('\n');
    return prev === next;
  }
  return true;
}

/** Render progress for a background run (audit / keywords) into its tab. */
function renderRun(mode, p) {
  runState[mode] = p || null;
  var ids = mode === 'audit'
    ? { prog: 'bulk-progress', btn: 'btn-bulk', stop: 'btn-bulk-cancel', done: 'bulk-done',
        count: 'bulk-count', sub: 'bulk-sub', err: 'bulk-error' }
    : { prog: 'kw-progress', btn: 'btn-kw', stop: 'btn-kw-cancel', done: 'kw-done',
        count: 'kw-count', sub: 'kw-sub', err: 'kw-error' };
  if (!p) { hide($(ids.prog)); return; }
  if (p.status === 'error') {
    fail($(ids.err), p.error || p.lastError || 'The background run hit an error.');
    $(ids.btn).disabled = false; hide($(ids.stop)); hide($(ids.prog));
    return;
  }
  var running = p.status === 'running';
  var pct = p.total ? Math.round((p.done + p.failed) / p.total * 100) : 0;
  $(ids.prog).innerHTML = '<div>' + (running ? 'Checking… ' : 'Checked ') + pct + '% · ' +
    p.done + ' of ' + p.total + ' pages · ' + p.links + ' found' +
    (p.failed ? ' · ' + p.failed + ' failed' : '') +
    (p.linked ? ' · ' + p.linked + ' already linked' : '') +
    '</div><div class="bar"><i style="width:' + pct + '%"></i></div>';
  show($(ids.prog));
  $(ids.btn).disabled = running;
  $(ids.stop).classList.toggle('hidden', !running);
  if (!running && p.remaining > 0) {
    $(ids.btn).textContent = '▶ Resume (' + p.remaining + ' pages left)';
  } else {
    $(ids.btn).textContent = mode === 'audit' ? 'Run bulk audit'
      : 'Check the whole site for link placements';
  }
  if (!running && (p.status === 'done' || p.status === 'paused')) {
    $(ids.count).textContent = p.links;
    $(ids.sub).textContent = p.done + ' pages checked · ' + (p.failed || 0) + ' failed' +
      (p.linked ? ' · ' + p.linked + ' page/keyword pairs already linked' : '') +
      (p.status === 'paused' ? ' · paused' : '');
    if (p.links > 0 || p.status === 'done') show($(ids.done));
  }
}

function refreshRun(mode) {
  sendToBackground({ type: 'LL_PLAN_STATUS', mode: mode, origin: origin }).then(function (res) {
    renderRun(mode, res && res.plan);
  });
}

function downloadRunCsv(mode) {
  sendToBackground({ type: 'LL_PLAN_ROWS', mode: mode, origin: origin }).then(function (res) {
    if (!res || !res.rows || !res.rows.length) return;
    var header = mode === 'keywords'
      ? ['page_url', 'suggested_anchor', 'keyword', 'target_url', 'target_gsc_position',
         'keyword_impressions', 'position', 'relevance', 'context_sentence']
      : ['source_url', 'anchor_text', 'target_url', 'target_keyword', 'target_title', 'score',
         'match_type', 'position', 'target_inbound_links', 'target_gsc_position',
         'target_gsc_clicks', 'why', 'context_sentence'];
    var name = mode === 'keywords' ? 'keyword-placements' : (mode === 'audit' ? 'bulk-audit' : 'site-plan');
    ns.csv.download('link-lens-' + name + '-' + new URL(origin).hostname + '.csv',
      ns.csv.build(header, res.rows), document);
  });
}

var AHREFS_HEADERS = [
  'PR', 'Source page', 'Source is canonical', 'Source is noindex',
  'Source URL Rating', 'Source total traffic', 'Keyword', 'Keyword context',
  'Link opportunity patch', 'Link opportunity patch status',
  'Keyword search volume', 'Keyword difficulty', 'Target page',
  'Target position', 'Target traffic'
];

/**
 * Export a run in the Ahrefs Site Audit "Link opportunities" shape — same
 * 15 columns, same order, same UTF-16/TAB encoding — so it drops into the
 * team's existing workbooks without reshaping.
 */
function downloadAhrefs(mode) {
  sendToBackground({ type: 'LL_PLAN_ROWS', mode: mode, origin: origin }).then(function (res) {
    if (!res || !res.rows || !res.rows.length) return;
    return ensureInjected()
      .then(function () { return sendToTab({ type: 'LL_AHREFS_ROWS', rows: res.rows }); })
      .then(function (out) {
        if (!out || !out.ok || !out.rows.length) return;
        ns.csv.downloadUtf16(
          'link-lens-link-opportunities-' + new URL(origin).hostname + '.tsv',
          ns.csv.buildTsv(AHREFS_HEADERS, out.rows), document);
      });
  }).catch(function (err) {
    var box = mode === 'audit' ? $('bulk-error') : $('plan-error');
    fail(box, friendlyError(err));
  });
}

function restoreBulkState() {
  refreshRun('audit');
  refreshRun('keywords');
}

function downloadBulkCsv() { downloadRunCsv('audit'); }

/* ------------------------------------------------------------------ *
 * Keyword tab
 * ------------------------------------------------------------------ */


function keywordList() {
  return $('kw-keyword').value.split(/[,\n;]+/).map(function (k) { return k.trim(); })
    .filter(function (k, i, arr) { return k && arr.indexOf(k) === i; });
}

function startKeyword() {
  hide($('kw-error'));
  hide($('kw-done'));
  var keywords = keywordList();
  if (keywords.length === 0) { fail($('kw-error'), 'Enter at least one keyword.'); return; }
  var targetUrl = $('kw-target').value.trim() || null;
  if (targetUrl) {
    try {
      if (new URL(targetUrl).origin !== origin) {
        fail($('kw-error'), 'Target URL must be on ' + new URL(origin).hostname);
        return;
      }
    } catch (e) { fail($('kw-error'), 'Target URL is not a valid URL.'); return; }
  }
  $('btn-kw').disabled = true;
  show($('btn-kw-cancel'));
  var resume = canResume('keywords', keywords);

  ensureInjected().then(function () {
    return sendToTab({ type: 'LL_INDEX_URLS', force: false }); // guarantees an index
  }).then(function () {
    if (!resume) return sendToBackground({ type: 'LL_PLAN_CLEAR', mode: 'keywords', origin: origin });
  }).then(function () {
    return sendToBackground({
      type: 'LL_PLAN_START', mode: 'keywords', origin: origin, fresh: !resume,
      keywords: keywords, targetUrl: targetUrl, limit: 2000,
      delayMs: parseInt($('crawl-speed').value, 10) || 1000
    });
  }).then(function (res) {
    if (!res || !res.ok) {
      $('btn-kw').disabled = false;
      hide($('btn-kw-cancel'));
      fail($('kw-error'), (res && res.error) || 'Could not start.');
      return;
    }
    refreshRun('keywords');
  }).catch(function (err) {
    $('btn-kw').disabled = false;
    hide($('btn-kw-cancel'));
    fail($('kw-error'), friendlyError(err));
  });
}

function showVariants() {
  hide($('kw-error'));
  var keywords = keywordList();
  if (keywords.length === 0) { fail($('kw-error'), 'Enter a keyword first.'); return; }
  $('btn-kw-variants').disabled = true;
  ensureInjected().then(function () {
    return sendToTab({ type: 'LL_KEYWORD_VARIANTS', keywords: keywords,
      targetUrl: $('kw-target').value.trim() || null });
  }).then(function (res) {
    $('btn-kw-variants').disabled = false;
    if (!res || !res.ok) { fail($('kw-error'), (res && res.error) || 'Could not build variations.'); return; }
    var box = $('kw-variants');
    box.innerHTML = '';
    res.keywords.forEach(function (k) {
      var head = document.createElement('div');
      head.className = 'chips-head';
      head.textContent = k.keyword + (k.targetUrl ? ' → ' + k.targetUrl.replace(origin, '') : ' (no target found)');
      box.appendChild(head);
      if (!k.variants.length) return;
      k.variants.forEach(function (v) {
        var chip = document.createElement('span');
        chip.className = 'chip ' + v.source;
        chip.title = v.source === 'template' ? 'suggested phrasing (not yet used on the site)'
          : v.source === 'anchor' ? 'anchor already used for this page ' + v.count + '×'
          : v.source === 'title' ? 'from a page title on this site'
          : 'related page title on this site';
        chip.textContent = v.text;
        if (v.count > 1) { var n = document.createElement('small'); n.textContent = '×' + v.count; chip.appendChild(n); }
        chip.addEventListener('click', function () {
          var cur = keywordList();
          if (cur.indexOf(v.text) === -1) cur.push(v.text);
          $('kw-keyword').value = cur.join(', ');
        });
        box.appendChild(chip);
      });
    });
    if (!res.hasModel) {
      var note = document.createElement('div');
      note.className = 'chips-head';
      note.textContent = 'Run a site crawl (Site intel tab) to mine real phrasings from your pages — only generic suggestions are shown now.';
      box.appendChild(note);
    }
    show(box);
  }).catch(function (err) {
    $('btn-kw-variants').disabled = false;
    fail($('kw-error'), friendlyError(err));
  });
}

/** Highlight the keyword's opportunities inline on the CURRENT page. */
function keywordHere() {
  hide($('kw-error'));
  hide($('kw-here-result'));
  var keywords = keywordList();
  if (keywords.length === 0) { fail($('kw-error'), 'Enter a keyword first.'); return; }
  var targetUrl = $('kw-target').value.trim() || null;
  $('btn-kw-here').disabled = true;

  ensureInjected().then(function () {
    return sendToTab({ type: 'LL_KEYWORD_HERE', keywords: keywords, targetUrl: targetUrl });
  }).then(function (res) {
    $('btn-kw-here').disabled = false;
    if (!res || !res.ok) {
      fail($('kw-error'), (res && res.error) || 'Could not scan this page.');
      return;
    }
    if (res.alreadyLinked) {
      $('kw-here-count').textContent = '✓';
      $('kw-here-label').textContent = 'this page already links the target';
      $('kw-here-sub').textContent = res.targetUrl || '';
    } else {
      $('kw-here-count').textContent = res.found;
      $('kw-here-label').textContent = res.found === 1
        ? 'spot highlighted on this page' : 'spots highlighted on this page';
      $('kw-here-sub').textContent = (res.keywords || []).map(function (k) {
        return k.keyword + ': ' + (k.alreadyLinked ? 'already linked' : k.found + ' spot' + (k.found === 1 ? '' : 's')) +
          (k.targetUrl ? ' → ' + k.targetUrl.replace(origin, '') : ' (no target)');
      }).join(' · ');
    }
    show($('kw-here-result'));
  }).catch(function (err) {
    $('btn-kw-here').disabled = false;
    fail($('kw-error'), friendlyError(err));
  });
}

/* ------------------------------------------------------------------ *
 * Search Console
 * ------------------------------------------------------------------ */

function renderGsc(g) {
  var dot = $('gsc-dot');
  if (!g) {
    dot.className = 'dot';
    $('gsc-text').textContent = 'Search Console not connected';
    $('gsc-sub').textContent = 'Connect to map keywords to the pages that actually ' +
      'rank for them, and to rank opportunities by real demand.';
    $('btn-gsc-connect').textContent = '🔗 Connect Google Search Console';
    show($('btn-gsc-connect'));
    hide($('gsc-actions'));
    hide($('gsc-picker'));
    return;
  }
  dot.className = 'dot fresh';
  var t = g.totals || {};
  $('gsc-text').textContent = 'Search Console — ' + (t.pages || 0) + ' pages with queries';
  $('gsc-sub').textContent = (g.label || g.property) + ' · ' +
    (t.clicks || 0).toLocaleString() + ' clicks · ' +
    (t.impressions || 0).toLocaleString() + ' impressions · ' +
    g.startDate + ' → ' + g.endDate + ' · synced ' + timeAgo(g.updatedAt);
  hide($('btn-gsc-connect'));
  show($('gsc-actions'));
  // Keep the picker available so the property can be switched later
  // (e.g. from a URL-prefix property to the domain property).
  if ($('gsc-property').options.length) {
    $('gsc-property').value = g.property;
    $('btn-gsc-use').textContent = '↻ Switch to this property';
    show($('gsc-picker'));
  }
}

/** Populate the property dropdown after sign-in. */
function renderProperties(res) {
  var sel = $('gsc-property');
  sel.innerHTML = '';
  (res.properties || []).forEach(function (p) {
    var opt = document.createElement('option');
    opt.value = p.siteUrl;
    opt.textContent = p.label + (p.siteUrl === res.suggested ? '  ✓ covers this site' : '');
    sel.appendChild(opt);
  });
  if (!sel.options.length) {
    fail($('gsc-error'), 'This Google account has no verified Search Console ' +
      'properties. Add and verify the site in Search Console first.');
    return false;
  }
  sel.value = res.suggested || sel.options[0].value;
  $('gsc-picker-note').textContent = res.suggested
    ? 'Auto-matched to ' + new URL(origin).hostname + '. Pick a different property if you prefer.'
    : 'None of your properties obviously covers ' + new URL(origin).hostname +
      ' — choose the right one, or verify the site in Search Console first.';
  $('btn-gsc-use').textContent = '⬇ Fetch data for this property';
  show($('gsc-picker'));
  return true;
}

function refreshGsc() {
  sendToBackground({ type: 'LL_GSC_STATUS', origin: origin }).then(function (res) {
    renderGsc(res && res.gsc);
  });
}

function gscBusy(busy, label) {
  $('btn-gsc-connect').disabled = busy;
  $('btn-gsc-sync').disabled = busy;
  $('btn-gsc-use').disabled = busy;
  if (busy) {
    $('gsc-progress').innerHTML = '<span class="spin">◌</span> ' + label;
    show($('gsc-progress'));
  } else {
    hide($('gsc-progress'));
  }
}

function connectGsc() {
  hide($('gsc-error'));
  // Must run synchronously inside the click: chrome.permissions.request
  // needs a user gesture, and the service worker never has one. Calling
  // it when the permission is already held resolves true immediately.
  chrome.permissions.request({ origins: ['https://www.googleapis.com/*'] }, function (granted) {
    void chrome.runtime.lastError;
    if (!granted) {
      fail($('gsc-error'), 'Link Lens needs access to googleapis.com to read your ' +
        'Search Console data. Click Connect again and choose Allow.');
      return;
    }
    gscBusy(true, 'Waiting for Google sign-in…');
    listGscProperties();
  });
}

/**
 * Interactive sign-in runs HERE, in the panel, not in the service worker:
 * the worker is not a window, so Chrome has nothing to anchor the account
 * chooser to and the callback can vanish when the worker suspends — which
 * shows up as a spinner that never resolves.
 */
function gscToken(interactive) {
  return new Promise(function (resolve, reject) {
    if (!chrome.identity || !chrome.identity.getAuthToken) {
      reject(new Error('Google sign-in needs Chrome (chrome.identity is unavailable here).'));
      return;
    }
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      reject(new Error('Google did not finish signing in. Make sure Chrome itself is ' +
        'signed in to a Google account (chrome://settings/people), then try again.'));
    }, 90000);
    try {
      chrome.identity.getAuthToken({ interactive: !!interactive }, function (token) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        var err = chrome.runtime.lastError;
        if (err || !token) return reject(new Error((err && err.message) || 'not signed in'));
        resolve(typeof token === 'string' ? token : token.token);
      });
    } catch (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    }
  });
}

var gscAuthToken = null; // this session's access token, from the panel

/** Step 1: sign in and show which properties this account can read. */
function listGscProperties() {
  gscToken(true).then(function (token) {
    gscAuthToken = token;
    gscBusy(true, 'Reading your Search Console properties…');
    return sendToBackground({ type: 'LL_GSC_LIST', origin: origin, token: token });
  }).then(function (res) {
    gscBusy(false);
    if (!res || !res.ok) {
      fail($('gsc-error'), (res && res.error) || 'Could not reach Search Console.');
      return;
    }
    renderProperties(res);
  }).catch(function (err) {
    gscBusy(false);
    var m = String(err && err.message || err);
    fail($('gsc-error'), /cancel|closed|did not approve/i.test(m)
      ? 'Google sign-in was cancelled.' : m);
  });
}

/** Step 2: pull the data for whichever property the user chose. */
function useGscProperty() {
  hide($('gsc-error'));
  var property = $('gsc-property').value;
  if (!property) return;
  gscBusy(true, 'Fetching Search Console data…');
  sendToBackground({ type: 'LL_GSC_CONNECT', origin: origin, property: property,
                     token: gscAuthToken })
    .then(function (res) {
      gscBusy(false);
      if (!res || !res.ok) {
        fail($('gsc-error'), (res && res.error) || 'Could not load that property.');
        return;
      }
      renderGsc(res.gsc);
    });
}

function syncGsc() {
  hide($('gsc-error'));
  gscBusy(true, 'Fetching Search Console data…');
  // A refresh may happen an hour later, when the panel's token has expired.
  gscToken(false).catch(function () { return gscToken(true); }).then(function (token) {
    gscAuthToken = token;
    return sendToBackground({ type: 'LL_GSC_SYNC', origin: origin, token: token });
  }).then(function (res) {
    gscBusy(false);
    if (!res || !res.ok) {
      fail($('gsc-error'), (res && res.error) || 'Refresh failed.');
      return;
    }
    renderGsc(res.gsc);
  }).catch(function (err) {
    gscBusy(false);
    fail($('gsc-error'), String(err && err.message || err));
  });
}

function disconnectGsc() {
  hide($('gsc-error'));
  var token = gscAuthToken;
  gscAuthToken = null;
  sendToBackground({ type: 'LL_GSC_DISCONNECT', origin: origin, token: token })
    .then(function () {
      // Also drop the panel's own cached token so the next Connect asks again.
      if (token && chrome.identity && chrome.identity.removeCachedAuthToken) {
        chrome.identity.removeCachedAuthToken({ token: token }, function () {
          void chrome.runtime.lastError;
        });
      }
      renderGsc(null);
    });
}

/* ------------------------------------------------------------------ *
 * Site intel tab — crawl + reports
 * ------------------------------------------------------------------ */

var intelReport = null;

function renderCrawlStatus(c) {
  var dot = $('crawl-dot');
  if (c && c.status === 'error') {
    dot.className = 'dot stale';
    $('crawl-text').textContent = 'Crawl stopped';
    $('crawl-sub').textContent = '';
    fail($('crawl-error'), c.error || c.lastError || 'The crawler hit an error.');
    $('btn-crawl').disabled = false;
    hide($('btn-crawl-stop'));
    return;
  }
  if (!c) {
    dot.className = 'dot stale';
    $('crawl-text').textContent = 'No crawl yet for this site';
    $('crawl-sub').textContent = 'A crawl unlocks scoring, orphan pages and anchor audits.';
    hide($('intel-reports'));
    hide($('crawl-progress'));
    return;
  }
  var running = c.status === 'running';
  dot.className = 'dot ' + (c.status === 'done' ? 'fresh' : 'stale');
  $('crawl-text').textContent = running
    ? 'Crawling… ' + c.done + ' of ' + c.total
    : (c.status === 'done' ? 'Crawl complete — ' + c.pages + ' pages indexed'
      : 'Crawl paused — ' + c.pages + ' pages indexed');
  $('crawl-sub').textContent = c.failed
    ? c.failed + ' pages failed · ' + (c.remaining || 0) + ' remaining'
    : (c.remaining ? c.remaining + ' remaining' : 'Scans now use the intelligence model.');

  $('btn-crawl').disabled = running;
  $('btn-crawl').textContent = (!running && c.remaining > 0)
    ? '▶ Resume crawl (' + c.remaining + ' left)' : '🕷 Start site crawl';
  if (running) show($('btn-crawl-stop')); else hide($('btn-crawl-stop'));

  var pct = c.total ? Math.round((c.done + c.failed) / c.total * 100) : 0;
  $('crawl-progress').innerHTML = '<div>' + pct + '% · ' + c.done + ' crawled, ' +
    c.failed + ' failed</div><div class="bar"><i style="width:' + pct + '%"></i></div>';
  show($('crawl-progress'));

  if (c.pages > 0 && !running) loadIntelReports();
}

function refreshCrawlStatus() {
  sendToBackground({ type: 'LL_CRAWL_STATUS', origin: origin }).then(function (res) {
    renderCrawlStatus(res && res.crawl);
  });
  refreshPlanStatus();
}

function startCrawl() {
  hide($('crawl-error'));
  $('btn-crawl').disabled = true;
  var limit = parseInt($('crawl-limit').value, 10);
  var delayMs = parseInt($('crawl-speed').value, 10);

  ensureInjected().then(function () {
    return sendToTab({ type: 'LL_INDEX_URLS', force: false });
  }).then(function (res) {
    if (!res || !res.ok) throw new Error((res && res.error) || 'Could not read the site index.');
    if (res.shallow) {
      throw new Error('No sitemap found for this site, so there is no URL list to crawl.');
    }
    return sendToBackground({
      type: 'LL_CRAWL_START', origin: origin,
      urls: res.urls, limit: limit, delayMs: delayMs
    });
  }).then(function (res) {
    if (!res || !res.ok) {
      $('btn-crawl').disabled = false;
      fail($('crawl-error'), (res && res.error) || 'Could not start the crawl.');
      return;
    }
    refreshCrawlStatus();
  }).catch(function (err) {
    $('btn-crawl').disabled = false;
    fail($('crawl-error'), friendlyError(err));
  });
}

function loadIntelReports() {
  ensureInjected().then(function () {
    return sendToTab({ type: 'LL_INTEL_REPORT' });
  }).then(function (res) {
    if (!res || !res.ok) return;
    intelReport = res;
    $('orphan-count').textContent = res.orphans.length;
    $('risk-count').textContent = res.anchorRisks.length;
    $('cannibal-count').textContent = res.cannibals ? res.cannibals.length : 0;
    $('buried-count').textContent = res.buried || 0;
    $('btn-cannibal-csv').classList.toggle('hidden', !(res.cannibals && res.cannibals.length));

    // Crawl hygiene: pages we deliberately refuse to link to.
    var hyg = [];
    if (res.noindexed) hyg.push(res.noindexed + ' noindex page' + (res.noindexed === 1 ? '' : 's'));
    if (res.canonicalised) hyg.push(res.canonicalised + ' canonicalised elsewhere');
    $('hygiene-line').textContent = hyg.length
      ? 'Excluded as link targets: ' + hyg.join(' · ')
      : '';

    renderDebt(res);
    renderImplemented(res);
    renderGscReports(res);
    var box = $('intel-list');
    box.innerHTML = '';
    res.orphans.slice(0, 40).forEach(function (o) {
      var row = document.createElement('div');
      row.className = 'bl-row';
      var u = document.createElement('span');
      u.className = 'bl-url';
      u.textContent = o.title || o.url;
      var m = document.createElement('span');
      m.className = 'bl-meta';
      m.textContent = 'orphan';
      row.appendChild(u); row.appendChild(m);
      box.appendChild(row);
    });
    if (res.orphans.length === 0) {
      box.innerHTML = '<div class="bl-row"><span class="bl-url">' +
        'No orphan pages — every crawled page has at least one internal link. ✓</span></div>';
    }
    show($('intel-reports'));
  }).catch(function () { /* crawl not ready */ });
}

function downloadOrphanCsv() {
  if (!intelReport) return;
  var rows = intelReport.underLinked.map(function (r) {
    var flags = [];
    if (r.inbound === 0) flags.push('ORPHAN');
    if (r.clickDepth === '' || r.clickDepth > 3) flags.push('BURIED');
    return [r.url, r.title, r.inbound, r.authority == null ? '' : r.authority,
      r.clickDepth == null ? '' : r.clickDepth, r.words, flags.join(' ')];
  });
  ns.csv.download('link-lens-link-equity-' + new URL(origin).hostname + '.csv',
    ns.csv.build(['url', 'title', 'inbound_internal_links', 'internal_authority',
      'click_depth', 'word_count', 'flag'], rows), document);
}

function downloadAnchorCsv() {
  if (!intelReport) return;
  var rows = intelReport.anchorRisks.map(function (r) {
    return [r.url, r.anchor, r.uses, r.total, r.share + '%', r.variants];
  });
  ns.csv.download('link-lens-anchors-' + new URL(origin).hostname + '.csv',
    ns.csv.build(['target_url', 'dominant_anchor', 'uses', 'total_links',
      'share_of_anchors', 'anchor_variants'], rows), document);
}

function renderPlanStatus(p) {
  if (p && p.status === 'error') {
    fail($('plan-error'), p.error || p.lastError || 'The planner hit an error.');
    $('btn-plan').disabled = false;
    hide($('btn-plan-stop'));
    return;
  }
  if (!p) { hide($('plan-progress')); hide($('btn-plan-csv')); return; }
  var running = p.status === 'running';
  var pct = p.total ? Math.round((p.done + p.failed) / p.total * 100) : 0;
  $('plan-progress').innerHTML = '<div>' + (running ? 'Planning… ' : 'Plan ') +
    pct + '% · ' + p.done + ' pages, ' + p.links + ' links found' +
    (p.failed ? ', ' + p.failed + ' failed' : '') +
    '</div><div class="bar"><i style="width:' + pct + '%"></i></div>';
  show($('plan-progress'));
  $('btn-plan').disabled = running;
  $('btn-plan').textContent = (!running && p.remaining > 0)
    ? '▶ Resume plan (' + p.remaining + ' left)' : '🗺 Build site-wide link plan';
  $('btn-plan-stop').classList.toggle('hidden', !running);
  $('btn-plan-csv').classList.toggle('hidden', p.links === 0);
  $('btn-plan-ahrefs').classList.toggle('hidden', p.links === 0);
}

function refreshPlanStatus() {
  sendToBackground({ type: 'LL_PLAN_STATUS', mode: 'plan', origin: origin }).then(function (res) {
    renderPlanStatus(res && res.plan);
  });
}

function startPlan() {
  hide($('plan-error'));
  $('btn-plan').disabled = true;
  sendToBackground({
    type: 'LL_PLAN_START', mode: 'plan', origin: origin,
    limit: 500, delayMs: parseInt($('crawl-speed').value, 10) || 1000,
    maxPerPage: 3, maxPerTarget: 5, minScore: 45
  }).then(function (res) {
    if (!res || !res.ok) {
      $('btn-plan').disabled = false;
      fail($('plan-error'), (res && res.error) || 'Could not start the plan.');
      return;
    }
    refreshPlanStatus();
  });
}

function downloadPlanCsv() { downloadRunCsv('plan'); }

/**
 * Link debt: one number for how much internal-linking work the site
 * still owes. Lower is better, so the trend arrow points down when the
 * work is going well.
 */
function renderDebt(res) {
  var d = res.debt;
  if (!d) { hide($('debt-block')); return; }
  $('debt-score').textContent = d.score;
  $('debt-bar').style.width = Math.max(2, d.score) + '%';

  var history = res.debtHistory || [];
  var prev = null;
  for (var i = history.length - 2; i >= 0; i--) {
    if (history[i].score !== d.score) { prev = history[i]; break; }
  }
  var deltaEl = $('debt-delta');
  deltaEl.className = 'delta';
  if (prev) {
    var diff = d.score - prev.score;
    deltaEl.classList.add(diff < 0 ? 'down' : 'up');
    deltaEl.textContent = (diff < 0 ? '▼ ' : '▲ ') + Math.abs(diff) +
      ' since ' + new Date(prev.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  } else {
    deltaEl.textContent = 'First reading · ' + d.basis.pages + ' pages';
  }

  var parts = $('debt-parts');
  parts.innerHTML = '';
  d.parts.filter(function (p) { return p.points > 0; }).forEach(function (p) {
    var el = document.createElement('span');
    el.innerHTML = '<b>' + p.ratio + '%</b> ' + p.label;
    el.title = p.label + ' contributes ' + p.points + ' of ' + p.weight + ' points';
    parts.appendChild(el);
  });
  show($('debt-block'));
}

/** Did the links the user marked applied actually go live? */
function renderImplemented(res) {
  var v = res.verified;
  if (!v || (v.applied === 0 && v.rejected === 0)) { hide($('impl-block')); return; }
  var dot = $('impl-dot');
  dot.className = 'dot' + (v.missing > 0 ? ' stale' : (v.live > 0 ? ' fresh' : ''));
  $('impl-text').textContent = v.live + ' of ' + v.applied + ' confirmed live';
  $('impl-sub').textContent =
    (v.missing ? v.missing + ' not found on the page · ' : '') +
    (v.unchecked ? v.unchecked + ' on pages this crawl did not reach · ' : '') +
    v.rejected + ' rejected and suppressed';

  var box = $('impl-list');
  box.innerHTML = '';
  v.rows.slice(0, 40).forEach(function (r) {
    var row = document.createElement('div');
    row.className = 'bl-row';
    var st = document.createElement('span');
    st.className = 'bl-status ' + (r.live === true ? 'ok' : (r.live === false ? 'fail' : 'pending'));
    st.textContent = r.live === true ? '✓' : (r.live === false ? '✕' : '◌');
    var u = document.createElement('span');
    u.className = 'bl-url';
    u.textContent = (r.anchor || r.keyword || 'link') + ' → ' + String(r.target).replace(origin, '');
    var m = document.createElement('span');
    m.className = 'bl-meta';
    m.textContent = r.live === true ? 'live' : (r.live === false ? 'missing' : 'unchecked');
    row.appendChild(st); row.appendChild(u); row.appendChild(m);
    box.appendChild(row);
  });
  box.classList.toggle('hidden', v.rows.length === 0);
  show($('impl-block'));
}

/** Quick wins + real cannibalization — only meaningful with GSC connected. */
function renderGscReports(res) {
  var wins = res.quickWins || [];
  var cans = res.gscCannibals || [];
  if (!res.hasGsc || (wins.length === 0 && cans.length === 0)) {
    hide($('gsc-reports'));
    return;
  }
  $('qw-count').textContent = wins.length;
  $('gcan-count').textContent = cans.length;
  var box = $('qw-list');
  box.innerHTML = '';
  wins.slice(0, 40).forEach(function (w) {
    var row = document.createElement('div');
    row.className = 'bl-row';
    var u = document.createElement('span');
    u.className = 'bl-url';
    u.textContent = w.query + ' — ' + w.url.replace(origin, '');
    var m = document.createElement('span');
    m.className = 'bl-meta';
    m.textContent = '#' + w.position + ' · ' + w.impressions.toLocaleString() + ' impr';
    row.appendChild(u); row.appendChild(m);
    box.appendChild(row);
  });
  $('btn-qw-csv').classList.toggle('hidden', wins.length === 0);
  $('btn-gcan-csv').classList.toggle('hidden', cans.length === 0);
  show($('gsc-reports'));
}

function downloadQuickWinsCsv() {
  if (!intelReport || !intelReport.quickWins) return;
  var rows = intelReport.quickWins.map(function (w) {
    return [w.url, w.query, w.position, w.impressions, w.clicks];
  });
  ns.csv.download('link-lens-quick-wins-' + new URL(origin).hostname + '.csv',
    ns.csv.build(['url', 'query', 'current_position', 'impressions', 'page_clicks'], rows), document);
}

function downloadGscCannibalCsv() {
  if (!intelReport || !intelReport.gscCannibals) return;
  var rows = [];
  intelReport.gscCannibals.forEach(function (c) {
    c.pages.forEach(function (p, i) {
      rows.push([c.query, c.impressions, i === 0 ? 'consolidate into' : 'competing',
        p.url, p.position, p.clicks, p.impressions]);
    });
  });
  ns.csv.download('link-lens-query-cannibalization-' + new URL(origin).hostname + '.csv',
    ns.csv.build(['query', 'query_impressions', 'role', 'url', 'position', 'clicks',
      'impressions'], rows), document);
}

function downloadCannibalCsv() {
  if (!intelReport || !intelReport.cannibals) return;
  var rows = intelReport.cannibals.map(function (c) {
    return [c.urlA, c.titleA, c.inboundA, c.urlB, c.titleB, c.inboundB, c.similarity + '%'];
  });
  ns.csv.download('link-lens-cannibalization-' + new URL(origin).hostname + '.csv',
    ns.csv.build(['page_a', 'title_a', 'inbound_a', 'page_b', 'title_b', 'inbound_b',
      'topic_similarity'], rows), document);
}

/* ------------------------------------------------------------------ *
 * Compare tab — a competitor's internal link structure next to yours
 * ------------------------------------------------------------------ */

var rivals = [];
var lastCompare = null;

/** "competitor.com", "https://competitor.com/x" → "https://competitor.com" */
function normaliseRival(raw) {
  var text = String(raw || '').trim();
  if (!text) throw new Error('Enter a competitor domain.');

  // A scheme we cannot crawl is rejected outright. Prefixing https:// in
  // front of "ftp://x.com" would parse the hostname as "ftp".
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^https?:\/\//i.test(text)) {
    throw new Error('Only http and https sites can be crawled.');
  }
  if (!/^https?:\/\//i.test(text)) text = 'https://' + text;

  var u;
  try { u = new URL(text); } catch (e) { throw new Error('That is not a valid domain.'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https sites can be crawled.');

  // URL() happily accepts "not a domain!!" once a scheme is glued on, so
  // the hostname has to be checked for the shape of a real domain.
  var host = u.hostname;
  var looksLikeDomain = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(host);
  var isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host === 'localhost';
  if (!looksLikeDomain && !isIp) throw new Error('"' + raw.trim() + '" is not a valid domain.');

  if (u.origin === origin) throw new Error('That is the site you are on — use the Site intel tab.');
  return u.origin;
}

function refreshRivals() {
  sendToBackground({ type: 'LL_RIVALS_GET', origin: origin }).then(function (res) {
    rivals = (res && res.rivals) || [];
    renderRivals();
  });
}

function renderRivals() {
  var box = $('vs-list');
  box.innerHTML = '';
  if (!rivals.length) { hide(box); return; }
  rivals.forEach(function (rival) {
    var row = document.createElement('div');
    row.className = 'bl-row';

    var name = document.createElement('span');
    name.className = 'bl-url';
    name.textContent = new URL(rival).hostname;

    var view = document.createElement('button');
    view.className = 'bl-meta';
    view.style.cssText = 'background:none;border:0;cursor:pointer;color:var(--act);font:inherit';
    view.textContent = 'Compare';
    view.addEventListener('click', function () { loadCompare(rival); });

    var drop = document.createElement('button');
    drop.className = 'bl-status';
    drop.style.cssText = 'background:none;border:0;cursor:pointer;color:var(--fg3)';
    drop.textContent = '✕';
    drop.title = 'Remove and delete its crawl';
    drop.addEventListener('click', function () { removeRival(rival); });

    row.appendChild(drop); row.appendChild(name); row.appendChild(view);
    box.appendChild(row);
  });
  show(box);
}

function addRival() {
  hide($('vs-error'));
  var rival;
  try { rival = normaliseRival($('vs-domain').value); }
  catch (err) { fail($('vs-error'), err.message); return; }
  if (rivals.indexOf(rival) !== -1) { loadCompare(rival); return; }
  if (rivals.length >= 10) { fail($('vs-error'), 'Ten competitors is the limit — remove one first.'); return; }

  // Crawling someone else's site needs their host permission, and the
  // request has to happen here, inside the click.
  chrome.permissions.request({ origins: [rival + '/*'] }, function (granted) {
    void chrome.runtime.lastError;
    if (!granted) {
      fail($('vs-error'), 'Access to ' + new URL(rival).hostname +
        ' was not granted, so it cannot be crawled.');
      return;
    }
    rivals = rivals.concat([rival]);
    sendToBackground({ type: 'LL_RIVALS_SET', origin: origin, rivals: rivals }).then(function () {
      renderRivals();
      $('vs-domain').value = '';
      startRivalCrawl(rival);
    });
  });
}

function removeRival(rival) {
  rivals = rivals.filter(function (r) { return r !== rival; });
  sendToBackground({ type: 'LL_RIVALS_SET', origin: origin, rivals: rivals }).then(function () {
    return sendToBackground({ type: 'LL_RIVAL_CLEAR', rival: rival });
  }).then(function () {
    if (lastCompare && lastCompare.rival === rival) { lastCompare = null; hide($('vs-report')); }
    renderRivals();
  });
}

function startRivalCrawl(rival) {
  hide($('vs-error'));
  $('vs-progress').innerHTML = '<span class="spin">◌</span> Reading ' +
    new URL(rival).hostname + '/robots.txt…';
  show($('vs-progress'));
  sendToBackground({
    type: 'LL_CRAWL_START', origin: rival, respectRobots: true,
    limit: parseInt($('crawl-limit').value, 10) || 500,
    delayMs: parseInt($('crawl-speed').value, 10) || 1000,
    fresh: true
  }).then(function (res) {
    if (!res || !res.ok) {
      hide($('vs-progress'));
      fail($('vs-error'), (res && res.error) || 'Could not start the crawl.');
    }
  });
}

function loadCompare(rival) {
  hide($('vs-error'));
  $('vs-progress').innerHTML = '<span class="spin">◌</span> Comparing…';
  show($('vs-progress'));
  ensureInjected().then(function () {
    return sendToTab({ type: 'LL_COMPARE_REPORT', rival: rival });
  }).then(function (res) {
    hide($('vs-progress'));
    if (!res || !res.ok) {
      fail($('vs-error'), (res && res.error) || 'Could not build the comparison.');
      hide($('vs-report'));
      return;
    }
    lastCompare = res;
    renderCompare(res);
  }).catch(function (err) {
    hide($('vs-progress'));
    fail($('vs-error'), friendlyError(err));
  });
}

/* Rows of the side-by-side table: [label, key, lowerIsBetter, suffix] */
var VS_ROWS = [
  ['Pages crawled', 'pages', false, ''],
  ['Orphan pages', 'orphanRate', true, '%'],
  ['Median inbound links', 'medianInbound', false, ''],
  ['Editorial links per page', 'linksPerPage', false, ''],
  ['Median click depth', 'medianDepth', true, ''],
  ['Buried (4+ clicks)', 'buriedRate', true, '%'],
  ['Anchor variations per target', 'anchorVariety', false, ''],
  ['Targets with one dominant anchor', 'dominatedRate', true, '%']
];

function renderCompare(res) {
  var r = res.report;
  var host = new URL(res.rival).hostname;
  var table = $('vs-table');
  table.innerHTML = '<thead><tr><th></th><th>You</th><th>' + host + '</th></tr></thead>';
  var body = document.createElement('tbody');

  VS_ROWS.forEach(function (row) {
    var mine = r.mine[row[1]], theirs = r.theirs[row[1]];
    if (mine == null && theirs == null) return;
    var tr = document.createElement('tr');
    var th = document.createElement('td');
    th.textContent = row[0];
    var a = document.createElement('td');
    var b = document.createElement('td');
    a.className = 'n'; b.className = 'n';
    a.textContent = (mine == null ? '—' : mine + row[3]);
    b.textContent = (theirs == null ? '—' : theirs + row[3]);
    if (mine != null && theirs != null && mine !== theirs) {
      var iWin = row[2] ? mine < theirs : mine > theirs;
      a.classList.add(iWin ? 'win' : 'lose');
      b.classList.add(iWin ? 'lose' : 'win');
    }
    tr.appendChild(th); tr.appendChild(a); tr.appendChild(b);
    body.appendChild(tr);
  });
  table.appendChild(body);

  var loose = r.gaps.filter(function (g) { return g.kind === 'loose'; }).length;
  $('vs-gap-note').innerHTML = loose
    ? '<strong>' + loose + '</strong> topics where you already have the pages but they barely ' +
      'link to each other. Those are the ones this tool can fix.'
    : 'No loose clusters found — the gaps below are topics you do not cover yet.';

  var box = $('vs-gaps');
  box.innerHTML = '';
  if (!r.gaps.length) {
    box.innerHTML = '<div class="bl-row"><span class="bl-url">' +
      'No structural gaps found against ' + host + '. ✓</span></div>';
  }
  r.gaps.forEach(function (g) {
    var row = document.createElement('div');
    row.className = 'bl-row';
    var kind = document.createElement('span');
    kind.className = 'gap-kind ' + g.kind;
    kind.textContent = g.kind;
    var term = document.createElement('span');
    term.className = 'bl-url';
    term.textContent = g.label || g.term;
    term.title = 'topic: ' + g.term;
    var meta = document.createElement('span');
    meta.className = 'bl-meta';
    meta.innerHTML = g.myPages + ' vs ' + g.theirPages + ' pages<i>density ' +
      g.myDensity + ' vs ' + g.theirDensity + '</i>';
    row.appendChild(kind); row.appendChild(term); row.appendChild(meta);
    box.appendChild(row);
  });
  show($('vs-report'));
}

function downloadCompareCsv() {
  if (!lastCompare) return;
  var r = lastCompare.report;
  var host = new URL(lastCompare.rival).hostname;
  var rows = VS_ROWS.filter(function (row) {
    return r.mine[row[1]] != null || r.theirs[row[1]] != null;
  }).map(function (row) {
    return ['structure', row[0], r.mine[row[1]], r.theirs[row[1]], '', ''];
  });
  r.gaps.forEach(function (g) {
    rows.push(['gap: ' + g.kind, g.term, g.myPages + ' pages', g.theirPages + ' pages',
      g.myDensity, g.theirDensity]);
  });
  ns.csv.download('link-lens-vs-' + host + '.csv',
    ns.csv.build(['section', 'metric', 'you', host, 'your_density', 'their_density'], rows),
    document);
}

/* ------------------------------------------------------------------ *
 * Live messages from the tab (progress streaming)
 * ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener(function (msg) {
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'LL_PROGRESS') {
    var prog = $('scan-progress');
    prog.innerHTML = '<span class="spin">◌</span> ' + '';
    prog.appendChild(document.createTextNode(msg.message));
    show(prog);
  }

  if (msg.type === 'LL_PLAN_PROGRESS' && msg.origin === origin && msg.mode && msg.mode !== 'plan') {
    renderRun(msg.mode, {
      status: msg.status, done: msg.done, failed: msg.failed, total: msg.total,
      links: msg.links, error: msg.error, linked: msg.linked,
      keywords: (runState[msg.mode] || {}).keywords || [], // progress events omit them
      remaining: Math.max(0, (msg.total || 0) - (msg.done || 0) - (msg.failed || 0))
    });
  }

  if (msg.type === 'LL_PLAN_PROGRESS' && msg.origin === origin && (!msg.mode || msg.mode === 'plan')) {
    renderPlanStatus({
      status: msg.status, done: msg.done, failed: msg.failed, total: msg.total,
      links: msg.links, error: msg.error,
      remaining: Math.max(0, (msg.total || 0) - (msg.done || 0) - (msg.failed || 0))
    });
  }

  if (msg.type === 'LL_GSC_PROGRESS' && msg.origin === origin) {
    if (msg.status === 'running') {
      gscBusy(true, 'Fetching Search Console data… ' +
        (msg.rows || 0).toLocaleString() + ' rows');
    } else if (msg.status === 'error') {
      gscBusy(false);
      fail($('gsc-error'), msg.error || 'Search Console request failed.');
    } else {
      gscBusy(false);
    }
  }

  // A rival's crawl reports under ITS origin, not the tab's, so it has
  // its own branch and its own progress line.
  if (msg.type === 'LL_CRAWL_PROGRESS' && rivals.indexOf(msg.origin) !== -1) {
    var vsHost = new URL(msg.origin).hostname;
    if (msg.status === 'error') {
      hide($('vs-progress'));
      fail($('vs-error'), msg.error || ('Could not crawl ' + vsHost + '.'));
    } else if (msg.status === 'done') {
      $('vs-progress').textContent = 'Crawled ' + vsHost + ' — ' + (msg.pages || 0) + ' pages.';
      loadCompare(msg.origin);
    } else {
      $('vs-progress').innerHTML = '<span class="spin">◌</span> ' +
        (msg.note ? msg.note : 'Crawling ' + vsHost + ' — ' + (msg.done || 0) +
          ' of ' + (msg.total || 0) + ' pages');
      show($('vs-progress'));
    }
    return;
  }

  if (msg.type === 'LL_CRAWL_PROGRESS' && msg.origin === origin) {
    renderCrawlStatus({
      status: msg.status, done: msg.done, failed: msg.failed,
      total: msg.total, pages: msg.pages,
      remaining: Math.max(0, (msg.total || 0) - (msg.done || 0) - (msg.failed || 0))
    });
  }
});

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

function switchTab(name) {
  if (name === 'intel') refreshCrawlStatus();
  if (name === 'vs') refreshRivals();
  ['scan', 'bulk', 'kw', 'intel', 'vs'].forEach(function (t) {
    var on = t === name;
    $('tab-' + t).classList.toggle('active', on);
    $('tab-' + t).setAttribute('aria-selected', String(on));
    $('view-' + t).classList.toggle('active', on);
  });
}

/**
 * (Re)bind the panel to the current active tab. The side panel outlives
 * tab switches and navigations, so this runs on load AND whenever the
 * active tab changes.
 */
var initRetried = false;

function initPanel() {
  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    tab = tabs && tabs[0];
    var usable = tab && tab.url && /^https?:/.test(tab.url);
    var buttons = ['btn-scan', 'btn-rebuild', 'btn-bulk', 'btn-kw', 'btn-kw-here',
                   'btn-crawl', 'btn-vs-add'];
    if (!usable) {
      // The URL can lag the panel's first paint by a beat — retry once
      // before declaring the tab unusable.
      if (tab && !tab.url && !initRetried) {
        initRetried = true;
        setTimeout(initPanel, 500);
        return;
      }
      $('cache-dot').className = 'dot';
      $('cache-text').textContent = 'Link Lens works on http(s) pages.';
      $('cache-sub').textContent = tab && !tab.url
        ? 'Click the Link Lens toolbar icon once on this tab to activate it.'
        : 'Open a page of your site, then click the Link Lens toolbar icon.';
      buttons.forEach(function (id) { $(id).disabled = true; });
      return;
    }
    initRetried = false;
    var newOrigin = new URL(tab.url).origin;
    if (newOrigin !== origin) {
      // switched sites: stale results would be misleading
      hide($('scan-result'));
      hide($('bulk-done'));
      hide($('kw-done'));
      hide($('kw-here-result'));
    }
    origin = newOrigin;
    buttons.forEach(function (id) { $(id).disabled = false; });
    $('bulk-domain').textContent = new URL(origin).hostname;
    refreshCacheStatus();
    restoreBulkState();
    refreshGsc();
  });
}

document.addEventListener('DOMContentLoaded', function () {
  initPanel();
  // Follow the user across tabs and navigations (side panel persists).
  if (chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener(function () { initPanel(); });
    chrome.tabs.onUpdated.addListener(function (tabId, info) {
      if (info.status === 'complete') initPanel();
    });
  }

  $('tab-scan').addEventListener('click', function () { switchTab('scan'); });
  $('tab-bulk').addEventListener('click', function () { switchTab('bulk'); });
  $('tab-kw').addEventListener('click', function () { switchTab('kw'); });
  $('btn-kw').addEventListener('click', startKeyword);
  $('btn-kw-here').addEventListener('click', keywordHere);
  $('btn-kw-cancel').addEventListener('click', function () {
    sendToBackground({ type: 'LL_PLAN_STOP' }).then(function () { refreshRun('keywords'); });
  });
  $('btn-kw-csv').addEventListener('click', function () { downloadRunCsv('keywords'); });
  $('btn-kw-variants').addEventListener('click', showVariants);
  $('tab-intel').addEventListener('click', function () { switchTab('intel'); });
  $('tab-vs').addEventListener('click', function () { switchTab('vs'); });
  $('btn-vs-add').addEventListener('click', addRival);
  $('btn-vs-csv').addEventListener('click', downloadCompareCsv);
  $('vs-domain').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') addRival();
  });
  $('btn-crawl').addEventListener('click', startCrawl);
  $('btn-gsc-connect').addEventListener('click', connectGsc);
  $('btn-gsc-use').addEventListener('click', useGscProperty);
  $('btn-gsc-sync').addEventListener('click', syncGsc);
  $('btn-gsc-disconnect').addEventListener('click', disconnectGsc);
  $('btn-crawl-stop').addEventListener('click', function () {
    sendToBackground({ type: 'LL_CRAWL_STOP' }).then(refreshCrawlStatus);
  });
  $('btn-orphan-csv').addEventListener('click', downloadOrphanCsv);
  $('btn-anchor-csv').addEventListener('click', downloadAnchorCsv);
  $('btn-cannibal-csv').addEventListener('click', downloadCannibalCsv);
  $('btn-qw-csv').addEventListener('click', downloadQuickWinsCsv);
  $('btn-gcan-csv').addEventListener('click', downloadGscCannibalCsv);
  $('btn-plan').addEventListener('click', startPlan);
  $('btn-plan-stop').addEventListener('click', function () {
    sendToBackground({ type: 'LL_PLAN_STOP' }).then(refreshPlanStatus);
  });
  $('btn-plan-csv').addEventListener('click', downloadPlanCsv);
  $('btn-crawl-clear').addEventListener('click', function () {
    sendToBackground({ type: 'LL_CRAWL_CLEAR', origin: origin }).then(function () {
      intelReport = null;
      hide($('intel-reports'));
      refreshCrawlStatus();
    });
  });

  $('btn-scan').addEventListener('click', function () { runScan('LL_SCAN'); });
  $('btn-debug').addEventListener('click', function () {
    var info = {
      extension: 'Link Lens ' + chrome.runtime.getManifest().version,
      page: tab && tab.url,
      summary: lastSummary
    };
    navigator.clipboard.writeText(JSON.stringify(info, null, 2)).then(function () {
      $('btn-debug').textContent = '✓ Copied — paste it when reporting';
      setTimeout(function () { $('btn-debug').textContent = 'Copy debug info'; }, 2000);
    });
  });
  $('btn-rebuild').addEventListener('click', function () { runScan('LL_REBUILD'); });
  $('btn-clear').addEventListener('click', function () {
    sendToTab({ type: 'LL_CLEAR' }).catch(function () { /* not injected: nothing to clear */ });
    hide($('scan-result'));
  });

  $('btn-bulk').addEventListener('click', startBulk);
  $('btn-bulk-cancel').addEventListener('click', function () {
    sendToBackground({ type: 'LL_PLAN_STOP' }).then(function () { refreshRun('audit'); });
  });
  $('btn-bulk-csv').addEventListener('click', downloadBulkCsv);
  $('btn-bulk-ahrefs').addEventListener('click', function () { downloadAhrefs('audit'); });
  $('btn-plan-ahrefs').addEventListener('click', function () { downloadAhrefs('plan'); });
  $('btn-bulk-reset').addEventListener('click', function () {
    sendToBackground({ type: 'LL_PLAN_CLEAR', mode: 'audit', origin: origin });
    hide($('bulk-done'));
    hide($('bulk-progress'));
  });
});
