/**
 * Link Lens — content/card.js
 * Click-a-highlight card: a Shadow-DOM popover with the suggested
 * anchor, the target, why it was suggested, a copy-ready snippet, and
 * the two decisions that close the loop — applied, or rejected.
 *
 * Styling comes from shared/theme.js so this surface, the in-page
 * panel and the side panel cannot drift apart.
 */
(function (ns) {
  'use strict';
  if (ns.card) return; // idempotent re-injection guard

  var host = null;
  var shadow = null;
  var onDecide = null; // set by main.js; receives (decision, suggestion)

  var CSS = ns.theme.tokens(':host') + [
    '',
    ':host { all: initial; }',
    '* { box-sizing: border-box; margin: 0; padding: 0; }',
    '.card {',
    '  position: absolute; z-index: 2147483646;',
    '  width: 344px; max-width: calc(100vw - 24px);',
    '  font-family: var(--ll-f-body); font-size: 13px; line-height: 1.45;',
    '  color: var(--ll-fg); background: var(--ll-bg);',
    '  border: 1px solid var(--ll-hair); border-radius: var(--ll-r-xl);',
    '  box-shadow: var(--ll-sh); overflow: hidden;',
    '}',
    '.head {',
    '  display: flex; align-items: center; justify-content: space-between;',
    '  padding: 10px 12px; background: var(--ll-mesh);',
    '  border-bottom: 1px solid var(--ll-hair);',
    '}',
    '.head .title { display: inline-flex; align-items: center; gap: 7px;',
    '  font-family: var(--ll-f-display); font-weight: 700; font-size: 12.5px; }',
    '.score { font-family: var(--ll-f-mono); font-size: 10.5px; font-weight: 600;',
    '  padding: 2px 6px; border-radius: var(--ll-r-md); font-variant-numeric: tabular-nums;',
    '  background: var(--ll-tint); color: var(--ll-act); border: 1px solid var(--ll-ln2); }',
    '.score.mid { background: color-mix(in srgb, var(--ll-warn) 14%, transparent);',
    '  color: var(--ll-warn); border-color: color-mix(in srgb, var(--ll-warn) 34%, transparent); }',
    '.score.lo { background: var(--ll-sf2); color: var(--ll-fg3); border-color: var(--ll-line); }',
    '.badge { font-family: var(--ll-f-mono); font-size: 9px; letter-spacing: .08em;',
    '  text-transform: uppercase; padding: 2px 7px; border-radius: 999px;',
    '  border: 1px solid var(--ll-ln2); color: var(--ll-fg3); }',
    '.badge.exact { color: var(--ll-ok); border-color: color-mix(in srgb, var(--ll-ok) 38%, transparent); }',
    '.badge.loose { color: var(--ll-warn); border-color: color-mix(in srgb, var(--ll-warn) 38%, transparent); }',
    '.badge.partial { color: var(--ll-info); border-color: color-mix(in srgb, var(--ll-info) 38%, transparent); }',
    '.badge.heading { color: var(--ll-fg3); }',
    '.close { background: transparent; border: 1px solid var(--ll-ln2); color: var(--ll-fg2);',
    '  cursor: pointer; width: 22px; height: 22px; border-radius: var(--ll-r-md);',
    '  font-size: 12px; line-height: 1; flex: 0 0 auto; }',
    '.close:hover { border-color: var(--ll-act); color: var(--ll-fg); }',
    '.body { padding: 12px; }',
    '.row { margin-bottom: 10px; }',
    '.label { font-family: var(--ll-f-mono); font-size: 9.5px; letter-spacing: .12em;',
    '  text-transform: uppercase; color: var(--ll-fg3); margin-bottom: 4px; }',
    '.anchor { font-weight: 700; font-size: 14px; }',
    '.target { font-family: var(--ll-f-mono); font-size: 11px; color: var(--ll-fg3);',
    '  word-break: break-all; }',
    '.why { font-size: 11.5px; color: var(--ll-fg2); line-height: 1.5; }',
    '.snippet {',
    '  display: block; width: 100%; font-family: var(--ll-f-mono); font-size: 10.5px;',
    '  background: var(--ll-code); color: var(--ll-info);',
    '  border: 1px solid var(--ll-hair); border-radius: var(--ll-r-md); padding: 8px;',
    '  white-space: pre-wrap; word-break: break-all; line-height: 1.5;',
    '}',
    '.acts { display: flex; gap: 6px; margin-top: 10px; }',
    '.acts button {',
    '  flex: 1; font-family: var(--ll-f-body); font-size: 11px; font-weight: 700;',
    '  padding: 7px 6px; border-radius: var(--ll-r-md); border: 0; cursor: pointer;',
    '  background: var(--ll-act); color: var(--ll-acink);',
    '  transition: filter .15s var(--ll-ease);',
    '}',
    '.acts button:hover { filter: brightness(1.07); }',
    '.acts button.g { background: transparent; color: var(--ll-fg2);',
    '  border: 1px solid var(--ll-ln2); font-weight: 500; }',
    '.acts button.g:hover { border-color: var(--ll-act); color: var(--ll-fg); }',
    '.acts button.on { background: var(--ll-ok); color: var(--ll-bg); border: 0; font-weight: 700; }',
    '.acts button.off { background: color-mix(in srgb, var(--ll-bad) 22%, transparent);',
    '  color: var(--ll-bad); border: 1px solid color-mix(in srgb, var(--ll-bad) 42%, transparent); }',
    '.note { font-size: 11px; color: var(--ll-warn); margin-top: 3px; }',
    '@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }'
  ].join('\n');

  function ensureHost(doc) {
    if (host && host.isConnected) return;
    ns.theme.ensureFonts(doc);
    host = doc.createElement('div');
    host.setAttribute('data-link-lens', 'card-host');
    host.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;z-index:2147483646;';
    shadow = host.attachShadow({ mode: 'open' });
    var style = doc.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);
    doc.documentElement.appendChild(host);
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  }

  function hide() {
    if (!shadow) return;
    var existing = shadow.querySelector('.card');
    if (existing) existing.remove();
  }

  function scoreClass(score) {
    if (score == null) return '';
    return score >= 70 ? '' : (score >= 45 ? ' mid' : ' lo');
  }

  /** Called by main.js so the card can persist what the user decides. */
  function setDecisionHandler(fn) { onDecide = fn; }

  /**
   * Show the card for one suggestion, anchored near the clicked span.
   * `decision` is the stored record for this pair, if any, so the
   * buttons open in the state the user last left them.
   */
  function show(suggestion, span, decision) {
    var doc = span.ownerDocument;
    ensureHost(doc);
    hide();

    var snippetHtml = '<a href="' + escapeAttr(suggestion.url) + '">' +
      escapeHtml(suggestion.anchorText) + '</a>';

    var why = (suggestion.reasons && suggestion.reasons.length)
      ? suggestion.reasons.join(' · ') : '';

    var card = doc.createElement('div');
    card.className = 'card';
    card.innerHTML =
      '<div class="head">' +
      '  <span class="title">' +
      (suggestion.score != null
        ? '<span class="score' + scoreClass(suggestion.score) + '">' + suggestion.score + '</span>'
        : '') +
      '    Link Lens' +
      '    <span class="badge ' + suggestion.matchType + '">' + suggestion.matchType + '</span>' +
      (suggestion.inHeading ? '<span class="badge heading">heading</span>' : '') +
      '  </span>' +
      '  <button class="close" type="button" aria-label="Close">✕</button>' +
      '</div>' +
      '<div class="body">' +
      '  <div class="row"><div class="label">Suggested anchor</div>' +
      '    <div class="anchor">' + escapeHtml(suggestion.anchorText) + '</div>' +
      (suggestion.inHeading ? '<div class="note">In a heading — prefer a body occurrence.</div>' : '') +
      '  </div>' +
      '  <div class="row"><div class="label">Target</div>' +
      '    <div class="target">' + escapeHtml(suggestion.url) + '</div>' +
      (suggestion.keyword && suggestion.keyword.toLowerCase() !== String(suggestion.anchorText).toLowerCase()
        ? '<div class="target" style="margin-top:3px">keyword: ' + escapeHtml(suggestion.keyword) + '</div>' : '') +
      '  </div>' +
      (why ? '  <div class="row"><div class="label">Why</div><div class="why">' + escapeHtml(why) + '</div></div>' : '') +
      '  <div class="row"><div class="label">HTML snippet</div>' +
      '    <code class="snippet">' + escapeHtml(snippetHtml) + '</code>' +
      '    <div class="acts">' +
      '      <button class="copy" type="button">Copy</button>' +
      '      <button class="g applied" type="button">Applied</button>' +
      '      <button class="g reject" type="button">Reject</button>' +
      '    </div>' +
      '  </div>' +
      '</div>';

    // Position near the highlight (viewport-aware).
    var rect = span.getBoundingClientRect();
    var top = rect.bottom + (doc.defaultView.scrollY || 0) + 8;
    var left = rect.left + (doc.defaultView.scrollX || 0);
    var maxLeft = (doc.defaultView.scrollX || 0) + doc.defaultView.innerWidth - 364;
    card.style.top = top + 'px';
    card.style.left = Math.max(8, Math.min(left, maxLeft)) + 'px';

    var appliedBtn = card.querySelector('.applied');
    var rejectBtn = card.querySelector('.reject');

    function paint(state) {
      appliedBtn.classList.toggle('on', state === 'applied');
      rejectBtn.classList.toggle('off', state === 'rejected');
      appliedBtn.textContent = state === 'applied' ? '✓ Applied' : 'Applied';
      rejectBtn.textContent = state === 'rejected' ? '✕ Rejected' : 'Reject';
    }
    paint(decision && decision.d);

    function decide(next) {
      // Clicking the active state again clears it, so a mis-tap is undoable.
      var current = (appliedBtn.classList.contains('on') && 'applied') ||
                    (rejectBtn.classList.contains('off') && 'rejected') || null;
      var value = current === next ? 'clear' : next;
      paint(value === 'clear' ? null : value);
      if (onDecide) onDecide(value, suggestion);
      if (value === 'rejected') setTimeout(hide, 450);
    }

    appliedBtn.addEventListener('click', function () { decide('applied'); });
    rejectBtn.addEventListener('click', function () { decide('rejected'); });
    card.querySelector('.close').addEventListener('click', hide);

    var copyBtn = card.querySelector('.copy');
    copyBtn.addEventListener('click', function () {
      navigator.clipboard.writeText(snippetHtml).then(function () {
        copyBtn.textContent = '✓ Copied';
        setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1600);
      }).catch(function () {
        // Clipboard API can be blocked; fall back to a selectable prompt.
        doc.defaultView.prompt('Copy the snippet below:', snippetHtml);
      });
    });

    shadow.appendChild(card);
  }

  function destroy() {
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
    shadow = null;
  }

  ns.card = { show: show, hide: hide, destroy: destroy, setDecisionHandler: setDecisionHandler };
})(self.__linkLens = self.__linkLens || {});
