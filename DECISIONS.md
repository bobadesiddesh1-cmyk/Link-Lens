# DECISIONS.md — Link Lens

Choices that were genuinely unspecified in the brief, and how they were resolved.
Everything else follows the brief verbatim.

## Design language

- **Brand palette: "Deep Ocean + Sunset" — teal/cyan primary (`#0D9488` → `#06B6D4`
  gradient) with a warm coral/amber accent (`#F97316` / `#FBBF24`).** Deliberately NOT
  purple. High-energy, high-contrast, and distinct from both Claude-purple and the sea
  of blue SEO tools. Highlight color for matched text stays the spec-mandated green
  `#22C55E` @ 20% background with a solid underline.
- Dark mode is detected with `prefers-color-scheme` inside every Shadow DOM stylesheet
  (panel, card) and in the popup CSS. Colors were checked for ≥ 4.5:1 contrast on both
  themes.

## Architecture

- **Content scripts are injected programmatically** (`chrome.scripting.executeScript`
  with `activeTab`), not declared in the manifest. Nothing runs on any page until the
  user clicks the extension and presses Scan. This is why the extension needs zero host
  permissions.
- **Script format: classic scripts sharing a `window.__linkLens` namespace**, injected
  in dependency order (shared → content modules → main). ES modules can't be injected
  as a plain file list with `executeScript`, and a build step is forbidden by the brief.
  A `window.__linkLensInjected` guard makes injection idempotent.
- **Bulk mode runs entirely in the active tab's content-script context** (same-origin
  fetch + `DOMParser`, off-DOM matching). `background.js` only orchestrates: it relays
  start/cancel, buffers progress + results in `chrome.storage.local` so the popup can
  close and reopen mid-batch without losing the run.
- **Popup ↔ tab ↔ background message contract** (single source of truth, used
  everywhere):
  - popup → tab: `LL_PING`, `LL_SCAN {force}`, `LL_REBUILD`, `LL_CLEAR`, `LL_STATUS`,
    `LL_BULK_START {urls}`, `LL_BULK_CANCEL`
  - tab → runtime: `LL_PROGRESS {stage, message}`, `LL_SCAN_DONE {summary}`,
    `LL_BULK_PROGRESS {done, total, url, ok, error, found}`, `LL_BULK_DONE {rows, failures}`
  - background persists the latest bulk state under `ll_bulk:{origin}`.

## Sitemap / indexing

- **`<lastmod>` missing:** URLs without `lastmod` sort *after* URLs that have one when
  the 2,000-URL cap forces trimming (spec says "keep most recent by lastmod when
  present"; absent = unknown = lowest priority). Among themselves they keep document
  order.
- **Child-sitemap selection when an index has > 8 children:** children are sorted by
  their own `<lastmod>` (descending, missing last) and the first 8 are fetched.
- **robots.txt `Sitemap:` lines** are only honored if same-origin (cross-origin
  sitemap URLs are skipped and logged) — the "no external requests" rule wins.
- **Homepage / empty slugs:** an indexed URL whose last path segment produces zero
  usable tokens (e.g. `/`, `/2024/`, `/x/`) is dropped from the target set — there is
  no phrase to match.
- **Slug phrase length:** slugs yielding more than 4 tokens keep the **first 4**
  (slugs normally lead with the head keyword; trailing tokens are usually ids/dates).
- **Depth** = number of non-empty path segments of the target URL.
- **Sitemap fetch timeout:** 10 s per request via `AbortController`, so a hanging
  sitemap can't wedge a scan.

## Intelligence layer (2.0.0)

- **Crawler runs in an offscreen document**, not the service worker (no DOMParser
  there) and not a content script (dies on navigation). A 1-minute watchdog alarm
  resumes an interrupted crawl; state persists every 8 pages so nothing is lost.
- **The site root is always crawled**, even when absent from the sitemap — hub
  pages carry the most editorial links and would otherwise be missing from the graph.
- **Only editorial links count** toward inbound/orphan/anchor stats: links inside
  `nav`, `footer`, `aside`, `header` or `role=navigation|banner|contentinfo` are
  boilerplate and would make every page look well-linked.
- **Targets with unusable slugs are kept** in the index (previously dropped) so a
  later crawl can give them title/topic match phrases.
- **Document-frequency table prunes singleton terms** past 40k entries — they carry
  no comparative signal (idf treats unknown terms as rare anyway) and would
  otherwise dominate storage on large sites.
- **Score weights** (match 40 / relevance 25 / link need 20 / placement 10 /
  phrase source 5, minus a 10-point anchor over-use penalty) are heuristics tuned
  so an orphan page with strong topical overlap outranks a well-linked page with a
  coincidental keyword hit.
- Crawl fetches use `credentials: 'include'` so staging and auth-gated sites work.
- **Out-edges are stored as interned integer ids** (crawl schema v2), not URL
  strings — 40k edges cost ~200 KB instead of ~1.4 MB. `authority()` returns null
  on a v1 crawl rather than guessing, so old crawls degrade instead of lying.
- **PageRank**: damping 0.85, 25 iterations, dangling mass redistributed evenly,
  normalized to mean 1.0 so the number is readable without a reference point.
- **The site-wide plan re-fetches** rather than reusing crawl data: anchor
  placement needs real sentences, and storing full text for 2,000 pages would blow
  the storage budget many times over. It is therefore opt-in and rate-limited.
- **Plan guardrails**: ≤3 links per page AND ≤1 per ~200 words (a 400-word page
  gets 2, a tiny page gets 1), ≤5 new links per target, score floor 45. Per-target
  counts are rebuilt from existing rows on resume so caps survive a pause.
- **Click depth** is BFS from the homepage over editorial links only; unreachable
  crawled pages report Infinity (rendered as BURIED) rather than a fake number.
- **Cannibalization uses candidate generation, not O(N²)**: pages are indexed by
  their 8 most distinctive terms and only pages sharing one are compared. Terms
  held by more than 5% of the site are treated as themes, not duplicate signals.

## Google Search Console (2.4.0)

Until now a URL's keyword was *inferred* (slug, then H1). Search Console
replaces inference with evidence: what the page actually ranks for.

- **chrome.identity, no server.** OAuth runs through Chrome's own token store
  with a Chrome-Extension OAuth client, so there is no client secret to ship and
  no backend to route data through. The token never reaches our code beyond the
  `Authorization` header of the calls it authorises.
- **Read-only scope only** (`webmasters.readonly`). Nothing is ever written back.
- **googleapis.com is an OPTIONAL host permission**, requested at Connect time.
  Adding it to `host_permissions` would have shown every existing user a new
  permission warning and disabled the extension until they re-approved it — a
  hard cost for a feature most users may never turn on.
- **Both the permission request AND the interactive sign-in must happen in the
  side panel, not the service worker.** `chrome.permissions.request` needs a user
  gesture, and `getAuthToken({interactive:true})` needs a window to anchor the
  account chooser to — a worker is neither. Called from the worker, the first
  hangs and the second can lose its callback when the worker suspends mid-prompt;
  either way the panel spins forever with nothing to show. The panel now obtains
  the token and passes it to the worker, which only ever refreshes silently.
  Every auth path also carries an explicit timeout, so a stall becomes a message
  rather than an indefinite spinner.
- **`key` is pinned in the manifest** so a locally loaded build keeps the store
  extension ID. `getAuthToken` refuses to run when the running ID differs from
  the OAuth client's Item ID, which makes local testing impossible otherwise.
- **The user picks the property, we only suggest one.** Auto-matching alone is
  wrong often enough to matter: a site can sit under a domain property, a
  URL-prefix property, a www variant, or a sub-path property, and only the owner
  knows which one they actually maintain. `LL_GSC_LIST` signs in and returns the
  readable properties with the auto-match flagged; nothing is fetched until the
  user confirms. The picker stays visible after connecting so the choice is
  reversible.
- **90 days, page × query, up to 4 pages of 25k rows.** Rows come back sorted by
  clicks, so the head is what matters; the tail below a page's top ten queries
  never decides an anchor and would cost storage for nothing.
- **Only an aggregate is stored** (`ll_gsc:{origin}`): per page, its top 10
  queries with clicks/impressions/position. Never raw row dumps.
- **Cannibalization is resolved in favour of Google.** When two pages rank for
  one query, `targetForQuery` links to the one with more clicks rather than
  reinforcing the split.
- **Scoring**: Search Console evidence contributes up to 18 points and the
  inbound-link heuristic drops to 60% weight when it is present — both measure
  "does this page need help", and one of them is a proxy while the other is
  measurement. Striking distance (position 3.5-20.5) is the strongest signal: a
  page on page 1-2 is where an internal link actually moves the needle.
- **Degrades cleanly.** Every GSC parameter is optional throughout; with no
  connection the tool behaves exactly as 2.3.0 did, and the new CSV columns are
  simply blank.

## Competitor teardown (2.7.0)

Everything the crawler builds is site-agnostic, so the same machinery
works on a site the user does not own. What changes is the duty of care.

- **Their robots.txt decides what we fetch.** Crawling your own site is
  your business; pointing a crawler at a competitor is someone else's
  bandwidth. The parser follows RFC 9309 closely enough to be a good
  citizen: most specific User-agent group wins, longest Allow/Disallow
  match wins with Allow taking ties, `*` and `$` honoured, an empty
  Disallow means allow-all. Crawl-delay is not in the RFC but is cheap to
  respect, so it becomes a floor on our spacing — never a reason to speed up.
- **robots.txt must not be fetched with the page fetcher.** `fetchPage`
  rejects anything whose content-type is not HTML, so a `text/plain`
  robots.txt threw every time and the crawl fell back to permissive. The
  rules looked implemented while being entirely ignored — the worst
  possible failure for this particular file, and invisible without a test
  that asserts a blocked path is never fetched.
- **The worker discovers the competitor's sitemap itself.** For the
  user's own site a content script does that from the page; on a site we
  are not on, there is no content script, so `sitemap.js` now also loads
  in the offscreen document.
- **Structure only, and it says so.** There is no Search Console data for
  someone else's site, so the comparison covers orphan rate, link
  density, click depth and anchor variety, and never implies anything
  about how their pages rank.
- **Topics are compared as clusters, not keywords.** A gap is `loose`
  when you have the pages but they barely link to each other, and
  `missing` when you do not have them. Loose gaps sort first because they
  are the ones this tool can actually fix.
- **Clusters are labelled with a page title, not the term.** The crawler
  stores stemmed terms, so "savings account rates" is held as
  "account rat". Showing that reads as a bug, so a cluster takes the
  title of its best-linked page.
- **Boilerplate is filtered by share, not idf.** An absolute idf
  threshold behaves very differently on a 20-page site and a 2,000-page
  one — it discarded a real 3-page cluster on a small site as "site-wide".
  A phrase on more than half the pages is boilerplate, and only once the
  site is big enough for that to mean anything.
- **Host permission is per competitor**, requested inside the click that
  adds them, and their crawl is deleted when they are removed.

## Brand, link debt, proof of work (2.6.0)

- **One token source.** Colour was hard-coded in four files, so a rebrand
  touched every surface and they drifted. `shared/theme.js` now owns the
  palette, type and geometry; the side panel imports the same values as plain
  CSS. Tokens are prefixed `--ll-` because `all: initial` does NOT reset custom
  properties: an unprefixed `--bg` on the host page would repaint our UI
  through the shadow boundary.
- **Fonts ship with the extension.** Archivo, DM Sans and IBM Plex Mono are
  bundled as latin woff2 subsets (76 KB total) rather than linked from Google.
  Linking them would make "nothing leaves your browser" untrue on every scan.
  `@font-face` inside a shadow root is ignored by Chrome, so the in-page panel
  and card register their faces on the host document through the FontFace API
  instead; every fallback stack still reads if that is refused.
- **Dark is the default, the OS still wins.** The site is dark-first, so bare
  `:root` carries the dark palette, but a viewer whose OS asks for light gets
  light. An extension that ignored the OS preference would be the only dark
  panel in a light browser.
- **The highlight colour is the user's call.** It is the one piece of colour
  that lands on someone else's page, where cyan can lose against a busy
  background. Both cyan and green are first-class in `theme.HIGHLIGHT` rather
  than one being a fallback hack.
- **`unlimitedStorage` was missing.** `chrome.storage.local` caps at 10 MB
  without it. A full crawl, Search Console data and a site plan for one large
  site plausibly exceed that, and the keys are per origin, so an agency hits it
  sooner. Two of five writes also had no error handling, so it would have
  failed quietly.
- **Link debt is one number, and it falls.** Orphans (30), starved earners
  (25), buried pages (20), anchor repeats (15) and split queries (10). The
  weights say what costs traffic: an orphan earns nothing, so it leads; a page
  that already ranks but is starved of links is the cheapest win. Lower is
  better so the number drops as the work gets done, which is the only direction
  that motivates anyone. History is kept per origin and a point is only added
  when the score moves or a day passes, so reopening the tab does not bury the
  trend in duplicates.
- **Decisions close the loop.** Rejecting a suggestion suppresses that
  source→target pair forever; applying one is checked against the next crawl's
  link graph. A page the crawl did not reach reports `null`, not "missing" —
  claiming a link vanished when we simply did not look is worse than saying
  nothing. Pair identity runs through `siteKey`, so www, scheme, query and
  trailing-slash variants are the same pair.
- **Rejecting unwraps one highlight, it does not rebuild the text node.** A
  registry entry covers one text node that may hold several suggestions, so
  restoring the whole node would wipe its neighbours. The span is replaced by
  its own text and the registry entry is repointed, which keeps Clear
  byte-exact.

## Crawl hygiene, Ahrefs export, Search Console reports (2.5.0)

- **A noindex page is never a link target.** The crawler now reads
  `<meta name="robots">` / `googlebot` (`noindex`, `none`) and the target is
  excluded from suggestions, plans, keyword targeting and the orphan report —
  linking to it would pass equity to a URL Google will not rank, and it reads as
  an error in a client deliverable. Same for a page whose `<link rel=canonical>`
  points elsewhere: the canonical URL is the target, not the duplicate.
- **`rel="nofollow"` (and `ugc`/`sponsored`) internal links do not count as
  inbound.** They pass no equity, so treating them as editorial links would hide
  real orphans. A page-level `nofollow` robots directive drops every link on it.
- The crawl schema stays at v2: the new per-page fields (`x` noindex flag, `c`
  canonical key) are additive, so an existing crawl keeps working and simply
  lacks the hygiene until it is re-run. The panel reports how many pages were
  excluded so the user can see the rule acting.
- **Ahrefs "Link opportunities" export is byte-compatible**: same 15 columns in
  the same order, TAB-separated, every field quoted, CRLF, UTF-16 LE with BOM.
  The team's saved skill defines that file as the house standard, so an export
  that matches it drops into existing workbooks without reshaping. Columns we
  cannot know honestly — URL Rating, search volume, keyword difficulty — are left
  blank rather than filled with a lookalike number; Ahrefs itself ships blanks.
  `PR` is Link Lens's own internal PageRank, `Source total traffic` and `Target
  traffic` are Search Console clicks. The mapping runs in the content script
  because only that context holds the crawl and GSC models.
- **Real cannibalization from Search Console** (two URLs on one query) is
  reported alongside the older TF-IDF inference, not instead of it: the
  inference still works without GSC. Queries under 50 impressions are ignored —
  a stray impression on a second URL is noise, not a competing page. The higher-
  click URL is marked "consolidate into".
- **Quick wins** are pages in striking distance (3.5–20.5) ranked by impressions
  at stake, floor 100, because position 8 on 40,000 impressions matters more
  than position 5 on 300.
- `crawler.js` had a literal NUL byte as a string separator, which made tools
  classify it as binary. It is now the `\u0000` escape.

## Service-worker resilience (2.4.3)

- **No optional chrome API is touched at the worker's top level without a
  guard.** An MV3 service worker that throws while evaluating fails to register
  entirely (Chrome reports "registration failed, status code: 15"), and that
  takes down the side panel, scanning, everything. `chrome.alarms.create` ran
  unguarded at load; where the API is unavailable — enterprise policy, a
  restricted profile, a permission not applied — the whole extension died with a
  one-line TypeError.
- **Degrade, don't disappear.** Missing `alarms` costs only the crawl-resume
  watchdog. Missing `offscreen` costs background crawling, and `toOffscreen`
  now returns an explaining error instead of retrying into a hang. Page scanning
  and Search Console keep working in both cases. Covered by a degraded-mode test
  that strips both permissions and asserts the worker still registers and
  answers.

## Keyword mapping, precision and site-wide keywords (2.3.0)

Feedback after real use: bulk audits stopped at 20 URLs, the keyword check
only looked at 20 pages, and anchor → URL mapping was too loose.

- **Every target carries one primary keyword** (`target.primary`): the slug
  phrase by default, replaced by the page's H1/title once crawled (minus the site
  name and edge stopwords, ≤6 words). That is the keyword the URL is optimized
  for, so it is what anchors should say or closely vary. It is shown on every
  suggestion ("target keyword: …") and exported as `target_keyword`.
- **Precision rules in the matcher**: single-word targets need a 4+ letter word
  that fewer than 30% of crawled pages contain (kills "account" → random URL on a
  bank site); loose matches must sit within 5 words (`spread ≤ 4`), partials
  within 4 and require the head keyword; anchors never start or end on a
  stopword; with ≥20 crawled pages, a non-exact match whose two pages share no
  topical vocabulary (cosine < 0.02) is dropped as coincidence.
- **Keyword → target picking** (`intel.pickTarget`) scores every target's
  phrases *and* its primary keyword by stem overlap (hits + coverage of the
  keyword + coverage of the phrase), so "apply for savings account" resolves to
  `/savings-account/apply` while "savings account" resolves to the parent page.
  Nothing is guessed when the best score is below 1.
- **Keyword variations** (`intel.keywordVariants`) are mined from the site,
  not invented: anchors already used for the target (minus "read more"-style
  junk), titles/H1s containing the keyword, related titles sharing a stem, and
  finally intent templates ("apply for {kw}", "{kw} online", "{kw} eligibility"
  …) that are labelled as unproven suggestions. Proven sources sort first;
  anchors longer than 6 words are dropped.
- **Bulk audit moved to the background worker** (planner mode `audit`): up to
  500 URLs, persisted and resumable, every opportunity per page reported (no
  per-page/per-target caps — an audit is not a plan). The old 20-URL cap was a
  politeness limit of the in-tab implementation, which died when the tab
  navigated; it was never a product decision.
- **Site-wide keyword check moved to the same worker** (mode `keywords`): checks
  every crawled page (falls back to the index; up to 2,000) for one or more
  comma-separated keywords, each with its own auto-picked or user-given target.
  Rows: `page_url, suggested_anchor, keyword, target_url, position, relevance,
  context_sentence`.
- The three modes keep separate storage keys (`ll_plan:`, `ll_audit:`,
  `ll_kwsite:`) so a bulk audit never overwrites a site plan. `maxPerTarget` for
  audits is a large finite number — `Infinity` becomes `null` in storage and
  would have blocked every link after a resume.
- Legacy in-tab bulk/keyword handlers (`LL_BULK_START`, `LL_KEYWORD_START`)
  remain in `content/main.js` for programmatic use; the panel no longer calls them.

## Matching engine v2 (1.1.0)

v1 matched exact word forms only, required every slug token, keyed the inverted
index on the first token only, and treated `www.example.com` sitemap URLs as
cross-origin — which produced zero results on most real sites. v2 (validated
against live blog.cloudflare.com and css-tricks.com articles):

- **Light stemming** (plurals, -ies/-y, -ing, -ed, trailing -e, y→i) applied to
  both slug tokens and page words.
- **www/scheme-tolerant site identity** (`siteKey`) everywhere: sitemap
  discovery, target filtering, self-exclusion, already-linked detection.
- **Inverted index keyed by every token**, not just the first.
- **Match types**: exact (consecutive stems) > loose (all tokens in a 12-word
  window) > partial (n-1 of n tokens for n ≥ 3, head keyword required).
- **Phrases may cross inline tags** (em/strong/span) but never block boundaries;
  the highlighter wraps one segment per text node.
- **Noise controls**: generic single-word targets dropped (/about/ etc.);
  multi-word slugs that degrade to one token dropped ("ai-platform" → "platform");
  locale-prefixed duplicates collapse to the original (before the 2,000 cap, and
  lastmod ties break toward shorter URLs); one suggestion per anchor phrase; one
  suggestion per text span.
- Index cache carries a version number; older caches rebuild automatically.

## Matching

- **Matches are constrained to a single DOM text node.** Slug phrases are 1–4 words;
  a phrase split across element boundaries (e.g. `<em>`) is a rare edge case, and
  single-node matches let Clear restore the DOM byte-for-byte via the node registry.
  Loose (windowed) matches are likewise evaluated within one text node.
- **Word boundaries:** tokens match on Unicode-letter/digit boundaries
  (`[\p{L}\p{N}]+` word extraction), case-insensitive via `toLowerCase()`.
- **"Best match" tie-break beyond the spec** (exact > loose, earliest): a body match
  beats a heading match of the same type, since headings are flagged "prefer body"
  anyway.
- **URL normalization for "already linked" / self-exclusion:** strip hash, strip
  query, lowercase host, collapse trailing slash, resolve relative hrefs against the
  page URL. `<link rel="canonical">` of the current page is excluded like the page URL
  itself.
- **Loose-match anchor text** = the span of page text from the first to the last
  matched token inside the 10-word window (what an editor would actually anchor).

## Bulk mode

- Max 500 URLs enforced in the popup (was 20 when the batch ran inside the tab —
  see 2.3.0 above); off-domain URLs are rejected before the run starts with a
  visible error rather than silently dropped.
- Per-URL failures (404, network, timeout, non-HTML content-type) are recorded as a
  `failures` list and shown in the popup + appended to the CSV as comment-free extra
  columns? **No** — failures are NOT written into the CSV (it's a client deliverable);
  they are listed in the popup UI only.
- Rate limit: 1 fetch/second (1,000 ms gap between request *starts*).
- The current page can be included in the pasted list; it is fetched fresh like any
  other URL for consistency.

## CSV

- `context_sentence` = the sentence containing the match, extracted by splitting on
  `.!?` followed by whitespace/EOL; trimmed to ≤ 300 chars around the match if the
  "sentence" is a wall of text.
- RFC 4180 escaping: any field containing `"`, `,`, `\n`, or `\r` is quoted, inner
  quotes doubled. A UTF-8 BOM is prepended so Excel opens it correctly.

## Icons

- Generated at build-author time by `icons/make_icons.py` (pure-stdlib PNG writer,
  committed for reproducibility) — **two interlocked chain links** on a transparent
  background: back link in the teal→cyan gradient, front link in coral→amber, with a
  cut-gap weave. Deliberately NOT the generic "glyph in a rounded square" template.
  The same mark is inlined as SVG in the side panel and shown via `icon48.png` in the
  popup header. The PNGs are committed; the script is not needed at runtime and is
  not referenced by the manifest.

## Misc

- Index cache TTL: 24 h from build time, per origin (`ll_index:{origin}` in
  `chrome.storage.local`). "Rebuild index" bypasses and overwrites the cache.
- Suggestions cap (30) applies after ranking; the panel states when the cap was hit.
- Shallow mode (no sitemap found) derives targets from same-origin `<a href>` URLs on
  the current page, deduped, capped at 2,000, and is labeled in the panel and popup.
