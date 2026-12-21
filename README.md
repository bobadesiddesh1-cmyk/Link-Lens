# 🔍 Link Lens — Internal Linking Opportunity Finder

Open any page of a site you manage and Link Lens highlights, **inline**, the exact
sentences that should link to other pages of that site — with suggested anchor text
and target URL. Works on **any CMS** (unlike WordPress-only plugins). 100% local
analysis; the only thing it ever fetches is **your own site's sitemap and pages**.

Built with Manifest V3, vanilla JS, no frameworks, no build step.

---

## Install (load unpacked)

1. Download / clone this folder.
2. Open `chrome://extensions` in Chrome (or any Chromium browser).
3. Toggle **Developer mode** (top right).
4. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
5. Pin **Link Lens** to the toolbar. Open any page of your site and click the icon —
   Link Lens opens in **Chrome's side panel**, staying open while you browse. It
   follows you across tabs; if Chrome asks for a fresh grant after a tab switch,
   just click the toolbar icon once on that tab.

No account, no configuration, no remote services.

---

## How it works

### 1. Site index (first scan of a domain)

On the first scan, Link Lens builds an index of your site's URLs, fetched **from the
page's own context** so every request is same-origin:

**Sitemap fallback chain** (first hit wins):

1. `https://{origin}/sitemap.xml`
2. `https://{origin}/sitemap_index.xml`
3. `https://{origin}/wp-sitemap.xml`
4. `https://{origin}/sitemap-index.xml`
5. `Sitemap:` lines inside `https://{origin}/robots.txt`

**Sitemap index files** are recursed one level: up to **8 child sitemaps** are
fetched (most recent by `<lastmod>` first). The total URL cap is **2,000**, keeping
the most recent by `<lastmod>` when present. `.xml.gz` entries are skipped and the
count is reported in the panel ("N compressed sitemaps skipped") — regular gzip
`Content-Encoding` is fine because the browser decompresses it transparently.

**No sitemap at all?** Link Lens drops into **shallow mode**: the index becomes all
same-origin `<a href>` URLs found on the current page, and the panel/popup label the
results as shallow.

For each indexed URL, the **target phrase** is derived from the slug (last path
segment): split on `-`/`_`, drop stopwords (60+ entry list), drop tokens shorter
than 3 chars, drop pure numbers, keep a 1–4 token phrase.
`/blog/keyword-research-guide-2024/` → phrase **"keyword research guide"**.

The index is cached in `chrome.storage.local` **per origin for 24 hours**; the popup
has a **Rebuild index** button to refresh it on demand.

### 2. Opportunity matching

- Main content is extracted (`<article>` / `<main>` / largest text block), excluding
  nav, footer, sidebar, and the text of existing links.
- Words and slug tokens are **stemmed**, so "researching keywords" matches a
  `keyword-research` page, and site identity is **www/scheme tolerant**, so a
  sitemap listing `www.example.com` still works while you browse `example.com`.
- Every indexed target (except the current page and its canonical) is scanned for:
  - **exact match** — the whole phrase, consecutive stems, case-insensitive; else
  - **loose match** — all phrase tokens within a **12-word window**, any order; else
  - **partial match** — for 3+ token slugs, all but one token in the window,
    and the slug's head keyword must be among them.
- Phrases may cross inline tags (`keyword <em>research</em>`) but never cross a
  block boundary. Matches inside existing `<a>` tags are skipped. A first
  occurrence inside a heading is allowed but flagged **"in heading — prefer body"**.
- If the page **already links** to a target anywhere (any locale/URL variant of
  it), that target is excluded and listed under **"already linked ✓"**.
- Locale-duplicate sitemap entries (`/zh-cn/post` next to `/post`) collapse into
  the original; generic single-word pages (`/about/`, `/contact/`) are never
  suggested; one suggestion per anchor phrase and per text span.
- **Precision rules** (2.3.0): single-word targets need a specific 4+ letter word
  that fewer than 30% of the site's pages contain; loose matches must sit within
  5 words and partials within 4; anchors never start or end on a stopword; once
  20+ pages are crawled, a non-exact match between two pages that share no topical
  vocabulary is dropped as coincidence.
- **Keyword map:** every target URL has one **primary keyword** — its slug phrase,
  replaced by its H1/title once crawled — shown on each suggestion ("target
  keyword: …") and exported as `target_keyword`, so anchors say (or closely vary)
  what the URL is actually optimized for.
- Capped at **30 suggestions**, ranked by score (with a crawl) or exact > loose >
  partial, then shallower target depth first.

**Performance:** target token sets are precompiled into an inverted index
(first token → candidate targets), so a 2,000-target × 5,000-word page is a single
sweep over the words — well under 400 ms.

### 3. Inline highlights, card, panel

- Candidate anchors are highlighted (green `#22C55E` @ 20% background, solid
  underline) with **non-destructive** span wrapping. A restore registry keeps every
  original text node, so **Clear restores the DOM exactly**.
- Click a highlight → a Shadow-DOM card with the suggested anchor text, target URL,
  match type, and a copy-ready `<a href="URL">anchor</a>` snippet with a Copy button.
- The Shadow-DOM side panel shows the summary count, all suggestions (click →
  scroll + pulse), the "already linked" list, and **Export CSV**:
  `source_url, anchor_text, target_url, target_keyword, target_title, score,
  match_type, position, target_inbound_links, target_gsc_position,
  target_gsc_clicks, why, context_sentence`
  — your client-deliverable (`position` = early / body / deep in the copy).

### 4. Site intelligence (crawl)

Popup → **Site intel** tab: crawl every URL in the sitemap (100 / 500 / all, at
1–4 pages per second) to build a local model of the site. The crawl runs in an
**offscreen document**, so it survives tab switches, navigation and even a
service-worker restart (a watchdog alarm resumes it), and it can be paused and
resumed. Per page it stores a compact profile — title, H1, meta description, word
count and top TF-IDF terms — plus the **editorial** internal link graph (nav and
footer boilerplate links are deliberately excluded) and anchor-text usage.

That model upgrades everything downstream:

- **Content-derived match phrases** — a target whose slug is useless
  (`/p/1234/`) is matched by its title and distinctive topic phrases instead.
- **Opportunity score (0–100)** on every suggestion = match quality + topical
  relevance (TF-IDF cosine between the two pages) + how badly the target needs
  links + placement − anchor over-use penalty. Suggestions are ranked by it and
  each one explains itself ("orphan page — no internal links", "strong topical
  overlap", "anchor X already used on 80% of links here — vary it").
- **Orphan pages** — sitemap pages with zero editorial inbound links.
- **Link equity report** — every page ranked by inbound internal links.
- **Anchor diversity audit** — targets whose inbound anchors are over-optimized.
- **Internal authority (PageRank)** — computed over editorial links only and
  normalized so the average page scores 1.00; a page at 0.20 receives a fifth of
  an average page's internal authority. Included in the link-equity CSV.
- **Keyword cannibalization** — pairs of pages whose topic vectors are near
  identical (≥ 72% similarity), i.e. two of your pages competing for the same
  query, with each one's inbound link count so you know which to consolidate into.

- **Click depth** — breadth-first distance from the homepage over editorial
  links; pages 4+ clicks deep (or unreachable) are flagged BURIED.
- **Crawl hygiene** (2.5.0) — `noindex` pages and pages that canonicalise
  elsewhere are never suggested as link targets and never counted as orphans;
  `rel="nofollow"` internal links do not count as inbound. The panel shows how
  many pages were excluded.

**Site-wide link plan.** The same tab can build the full deliverable: it re-reads
every crawled page and writes a complete *"add this link, on this page, with this
anchor"* plan for the entire site, as one CSV. Editorial guardrails are built in —
at most 3 new links per page and never more than 1 per ~200 words, at most 5 new
links pointing at any single target (so equity spreads instead of piling up), a
minimum score floor, and targets a page already links are excluded. It runs in the
background, is pausable and resumable, and survives a service-worker restart.
Re-fetching is required because placing an anchor needs each page's real
sentences, which the crawl deliberately does not store.

Extra CSVs ship from this tab: link equity (with an ORPHAN flag) and anchor
diversity. Bulk audits and the site plan can also be exported in the **Ahrefs
Site Audit "Link opportunities" format** — the same 15 columns, order, quoting
and UTF-16 TAB encoding — so they drop straight into existing workbooks. Columns
Link Lens cannot know (URL Rating, search volume, keyword difficulty) are left
blank; `PR` is the internal PageRank and traffic columns are Search Console clicks. The whole model lives in `chrome.storage.local` — a 2,000-page crawl
is roughly 2–4 MB — and nothing leaves the browser.

### 4b. Google Search Console (optional)

Site intel tab → **Connect Google Search Console**. Sign in with Google (read-only
access, `webmasters.readonly`) and Link Lens lists every property that account can
read, pre-selecting the one that covers the site you're on (URL-prefix or
`sc-domain:`). **You choose which property to use** — the dropdown stays available
afterwards so you can switch, e.g. from a blog sub-path property to the domain
property. Picking one pulls the last 90 days of **query × page** data, and
everything downstream stops guessing:

- **Keyword map from evidence.** A URL's primary keyword becomes the query it
  actually earns clicks for, not its slug or H1. A page titled "Zero Balance
  Account" that ranks for *savings account* is mapped to *savings account*.
- **Targets resolved by ranking.** "apply for savings account" links to whichever
  page Google already ranks for it. When two pages compete for one query,
  the one with more clicks wins — cannibalization is resolved rather than deepened.
- **Anchor variations from real searches.** The variation chips lead with actual
  queries ("savings account interest rate", 9,000 impressions) before falling back
  to on-site phrasings and templates.
- **Scoring by opportunity, not just structure.** Pages in *striking distance*
  (ranking #4–#20) are ranked highest, because that's where an internal link
  moves the needle: *"ranks #11.3 for 'savings account interest rate' (9,000
  impressions) — a link can push it up"*.
- **Ranking columns in every CSV**, plus a `#position` badge in the panel.
- **Quick wins** — pages ranking #4–#20, sorted by the impressions at stake:
  the list you lead a client meeting with.
- **Real cannibalization** — queries where two of your URLs compete, with
  position/clicks for each and the one to consolidate into. This is what Google
  is actually doing, not a topic-similarity inference.

There is no Link Lens server, so your Search Console data goes straight from Google
to your browser and stays there. **Disconnect** deletes it and revokes the token.
Everything works without it — the ranking columns are simply blank.

### 5. Keyword mode

Panel → **Keyword** tab: enter one or **more keywords, comma-separated** (and
optionally the URL they should link to — otherwise the best-matching page is
auto-picked **per keyword** from the site index, using each page's primary
keyword). Three things you can do with them:

- **💡 Suggest keyword variations** — an intelligence layer that proposes anchor
  variations for each keyword, mined from your own site: anchors already used for
  the target, page titles containing the keyword ("Apply for Savings Account
  Online"), related titles sharing a stem ("current account"), and clearly
  labelled intent templates ("apply for savings account", "savings account
  online", "savings account eligibility"). Click a chip to add it to the list.
- **🔦 Highlight on the current page** — every spot on this page that mentions
  any of the keywords and doesn't link its target yet, colour-highlighted inline.
- **Check the whole site** — runs in the background over **every crawled page**
  (falls back to the index; up to 2,000 pages, resumable) and lists every page
  that **mentions a keyword but doesn't link the target yet** — with suggested
  anchor, placement, relevance and context, as one CSV. This is the "where should
  I add links to my money pages?" workflow.

### 6. Bulk mode

Panel → **Bulk audit** tab: paste up to **500 URLs of the same domain**. The batch
runs in the background worker (same engine as the site-wide plan), fetching
same-origin at the speed set on the Site intel tab, parsing off-DOM with
`DOMParser` and running the full scorer. Every opportunity on every page is
reported — no per-page or per-target caps, because an audit is not a plan. You can
close the panel and come back; the run is persisted and resumable. Per-URL failures
(404s, timeouts) are counted without aborting the batch, and the result is **one
combined 11-column CSV**.

---

## Why Link Lens needs (almost) no permissions

Declared permissions: `storage`, `activeTab`, `scripting`, `sidePanel`, `tabs`,
`offscreen`, `alarms`, `identity`. **Mandatory host permissions: none.**

This is a deliberate design, and it's why the extension sails through review:

- Nothing is injected into any page until **you** click the extension and press
  Scan (`activeTab` grants access to that one tab, at that one moment).
- The sitemap fetch and all bulk-mode page fetches are performed **from the content
  script running in the page**, so they are **same-origin requests to the site
  you're already on** — no CORS exemptions, no `<all_urls>`, no broad host access.
- There are **no analytics, no telemetry, no CDN, and no server of ours** — the
  only network traffic is your own site's sitemap and pages, plus Google's
  Search Console API if you explicitly connect it (read-only, revocable, and
  `googleapis.com` is an optional permission requested at that moment).

---

## File structure

```
link-lens/
├── manifest.json           # MV3; per-site host access granted on first use
├── background.js           # side panel, offscreen worker, run routing, GSC OAuth
├── crawler/
│   ├── offscreen.html      # offscreen document (DOMParser lives here)
│   ├── crawler.js          # sitemap crawl → page profiles + editorial link graph
│   └── planner.js          # background engine: plan / audit / keywords modes
├── content/
│   ├── sitemap.js          # fallback chain, index recursion, caps
│   ├── indexer.js          # slug → phrase targets, shallow mode
│   ├── matcher.js          # content extraction + inverted-index matching
│   ├── highlighter.js      # non-destructive wrap + exact-restore registry
│   ├── card.js             # Shadow DOM suggestion card + copy snippet
│   ├── panel.js            # Shadow DOM side panel + CSV export
│   └── main.js             # in-tab orchestrator (scan, keyword-here, reports)
├── popup/
│   ├── popup.html          # side panel: scan / bulk / keyword / site intel
│   ├── popup.css
│   └── popup.js
├── shared/
│   ├── tokenizer.js        # slug tokenization, stopwords, URL normalization
│   ├── textstats.js        # TF-IDF, cosine, heading phrases
│   ├── gsc.js              # Search Console: property match, query→page model
│   ├── intel.js            # keyword map, scoring, variants, PageRank, reports
│   ├── storage.js          # per-origin cache, 24 h TTL
│   └── csv.js              # RFC 4180 escaping + download
├── icons/                  # generated by make_icons.py (committed)
├── DECISIONS.md            # every unspecified choice, logged
└── README.md
```

---

## Acceptance tests (verified walkthrough)

1. **Load unpacked → zero console errors.** The manifest declares only the popup,
   background worker, and icons; nothing runs until you scan. Check the service
   worker console and the page console after a scan: clean.
2. **Scan a blog post on a site with a sitemap** → the popup streams index-build
   progress, green highlights appear in the article body, clicking one opens the
   card with anchor + target + copyable HTML, the side panel lists every
   suggestion, and Export CSV downloads the five-column report.
3. **"Already linked" exclusion** → any target the page already links to (anywhere
   in the document, any URL form — relative, trailing slash, `#fragment`) appears
   under "already linked ✓" and is never suggested or highlighted.
4. **Sitemap INDEX file** → child sitemaps are fetched newest-first, max 8, and the
   2,000-URL cap keeps the most recent by `<lastmod>`; the panel notes when the cap
   was applied and how many `.xml.gz` children were skipped.
5. **Site with no sitemap** → all four sitemap paths and robots.txt fail → shallow
   mode builds the index from same-origin links on the page; the panel and popup
   both label it "shallow mode".
6. **Clear highlights** → the restore registry re-inserts every original text node
   and removes every wrapper — the DOM (including text-node boundaries) is
   byte-identical to the original. Verify with a `MutationObserver` or by diffing
   `document.body.innerHTML` before scan and after Clear.
7. **Bulk: 5 URLs pasted** → the background run reports progress in the panel; if
   one URL 404s it is counted as failed and the batch continues; the combined CSV
   contains per-URL rows for the other four. Close and reopen the panel mid-run:
   progress is restored.
8. **Keyword: "savings account, apply for savings account"** → variations chips
   appear (site-mined first, templates last); "Check the whole site" walks every
   crawled page and the CSV lists one row per keyword per placement, each with its
   own target URL.
9. **Connect Search Console** → Chrome asks for googleapis.com access, then Google
   sign-in; the card shows the matched property and 90-day totals. Re-scan a page:
   suggestions now carry a `#position` badge, ranking reasons, and targets chosen
   by what actually ranks. **Disconnect** clears the data and revokes the token.

---

## Web Store listing draft

**Name:** Link Lens — Internal Linking Opportunity Finder

**Summary (132 chars):**
See exactly which sentences on your page should link to your other pages — inline
highlights, anchor text, and a CSV export.

**Description:**

Internal links are the cheapest SEO win there is — and the most tedious to find.
Link Lens does the finding for you, on any CMS.

Open a page of your site, click Scan, and Link Lens:

🔍 builds an index of your site from its sitemap (WordPress, Shopify, Webflow,
Hugo, custom — anything with a sitemap; shallow fallback if there isn't one)

🟢 highlights the exact sentences that should link to your other pages

✍️ suggests the anchor text and gives you a copy-ready HTML snippet

📊 exports a client-ready CSV: source URL, anchor text, target URL, match type,
and the full context sentence

📦 bulk mode: paste up to 500 URLs and get one combined report

🔗 optional: connect Google Search Console (read-only) to map keywords to the
pages that already rank for them and prioritise links by real search demand

💡 keyword mode: comma-separated keywords, site-mined anchor variations, and a
site-wide check of every page that should link your money pages

Privacy: 100% local analysis. Link Lens fetches only your own site's sitemap and
pages, requires no host permissions, and sends nothing anywhere. No account. No
analytics. No nonsense.

**Category:** Developer Tools / SEO
**Language:** English

---

## Link debt and proof of work (2.6.0)

**Link debt score.** One number per site for how much internal-linking work is
still owed — 0 is clean, 100 is untouched — from orphans, starved earners,
buried pages, anchor repetition and split queries. It falls as the work gets
done, and the panel shows the direction since the last reading.

**Applied / Reject.** Every suggestion card carries both. Rejecting silences
that source→target pairing for good, so the same wrong idea never comes back.
Marking one applied is verified against the next crawl: the Site intel tab
reports how many of the links you said you added are actually live, which turns
the plan into an implementation tracker. Pages the crawl did not reach are
reported as unchecked rather than missing.

## Compare (2.7.0)

Panel → **Compare** tab: add a competitor's domain and Link Lens crawls their
site the same way it crawls yours, then puts the two structures side by side —
orphan rate, median inbound links, editorial links per page, click depth, and
anchor variety. Below that it lists the topics where they out-link you, split
into two kinds:

- **loose** — you already have the pages but they barely link to each other.
  This is the gap the tool can fix, so these sort first.
- **missing** — they have a cluster you do not cover at all.

**Their rules are obeyed.** `robots.txt` is read before anything is fetched:
disallowed paths are skipped and a published `Crawl-delay` becomes a floor on
the request spacing. Access to each competitor domain is a separate permission
you grant when you add them, and removing a competitor deletes their crawl.

This compares **structure only**. Search Console data belongs to the site that
owns it, so nothing here says anything about how a competitor's pages rank.

## Palette

Matches buildwithsiddesh.com. Deep navy `#0a2566` canvas with electric blue
`#1c4fd6` (light) and cyan `#4fe3f2` (dark) as the single action colour; Archivo
for display, DM Sans for body, IBM Plex Mono for anything numeric. Dark is the
default, light follows the viewer's OS. Every value lives in `shared/theme.js`,
so all three surfaces — side panel, in-page panel, suggestion card — cannot
drift apart. Fonts are bundled locally, so no request ever leaves the browser.
The inline highlight is cyan by default with green available for busy pages.
