/**
 * Link Lens — content/panel.js
 * Side panel (Shadow DOM): summary, suggestion list (click → scroll +
 * pulse), "already linked ✓" list, index-status notes, Export CSV.
 * Palette: Deep Ocean teal/cyan + Sunset coral. Dark-mode aware.
 */
(function (ns) {
  'use strict';
  if (ns.panel) return; // idempotent re-injection guard

  var host = null;
  var shadow = null;

  // Inline brand mark (interlocked links) — matches icons/make_icons.py.
  var LOGO_SVG =
    '<svg class="mark" viewBox="0 0 48 48" width="20" height="20" aria-hidden="true">' +
    '<defs>' +
    '<linearGradient id="llg1" x1="0" y1="48" x2="48" y2="0" gradientUnits="userSpaceOnUse">' +
    '<stop offset="0" stop-color="#0A7A70"/><stop offset="1" stop-color="#22D3EE"/></linearGradient>' +
    '<linearGradient id="llg2" x1="0" y1="48" x2="48" y2="0" gradientUnits="userSpaceOnUse">' +
    '<stop offset="0" stop-color="#EA580C"/><stop offset="1" stop-color="#FBBF24"/></linearGradient>' +
    '<mask id="llcut"><rect width="48" height="48" fill="#fff"/>' +
    '<rect x="19.92" y="16.08" width="23.04" height="15.84" rx="7.92" fill="none" stroke="#000" ' +
    'stroke-width="8.88" transform="rotate(-45 24 24)"/></mask>' +
    '</defs>' +
    '<g fill="none" stroke-width="5.52">' +
    '<rect x="5.04" y="16.08" width="23.04" height="15.84" rx="7.92" stroke="url(#llg1)" ' +
    'mask="url(#llcut)" transform="rotate(-45 24 24)"/>' +
    '<rect x="19.92" y="16.08" width="23.04" height="15.84" rx="7.92" stroke="url(#llg2)" ' +
    'transform="rotate(-45 24 24)"/>' +
    '</g></svg>';

  var CSS = ns.theme.tokens(':host') + [
    '',
    ':host { all: initial; }',
    '* { box-sizing: border-box; margin: 0; padding: 0; }',
    '.panel {',
    '  position: fixed; top: 12px; right: 12px; bottom: 12px;',
    '  width: 338px; max-width: calc(100vw - 24px);',
    '  z-index: 2147483645;',
    '  display: flex; flex-direction: column;',
    '  font-family: var(--ll-f-body);',
    '  font-size: 13px; line-height: 1.45; color: var(--ll-fg);',
    '  background: var(--ll-bg);',
    '  border: 1px solid var(--ll-hair); border-radius: var(--ll-r-2xl);',
    '  box-shadow: var(--ll-sh);',
    '  overflow: hidden;',
    '}',
    '.head {',
    '  padding: 14px 16px; background: var(--ll-mesh);',
    '  border-bottom: 1px solid var(--ll-hair); flex: 0 0 auto;',
    '}',
    '.head .brand { display: flex; align-items: center; justify-content: space-between; }',
    '.head .name { font-family: var(--ll-f-display); font-weight: 700; font-size: 15px;',
    '  letter-spacing: -.01em; display: inline-flex; align-items: center; gap: 8px; }',
    '.head .mark { background: var(--ll-tint); border: 1px solid var(--ll-ln2);',
    '  border-radius: var(--ll-r-md); padding: 3px; display: inline-flex; }',
    '.head .count { font-family: var(--ll-f-display); font-size: 28px; font-weight: 700;',
    '  letter-spacing: -.02em; margin-top: 6px; color: var(--ll-act);',
    '  font-variant-numeric: tabular-nums; }',
    '.head .sub { font-family: var(--ll-f-mono); font-size: 9.5px; letter-spacing: .1em;',
    '  text-transform: uppercase; color: var(--ll-fg3); margin-top: 3px; }',
    '.iconbtn {',
    '  background: transparent; border: 1px solid var(--ll-ln2); color: var(--ll-fg2);',
    '  cursor: pointer; width: 24px; height: 24px; border-radius: var(--ll-r-md);',
    '  font-size: 13px; line-height: 1;',
    '}',
    '.iconbtn:hover { border-color: var(--ll-act); color: var(--ll-fg); }',
    '.notes { padding: 8px 16px; background: color-mix(in srgb, var(--ll-warn) 12%, transparent);',
    '  color: var(--ll-warn); font-size: 11px; flex: 0 0 auto; line-height: 1.5; }',
    '.notes:empty { display: none; }',
    '.list { flex: 1 1 auto; overflow-y: auto; padding: 6px 10px 10px; }',
    '.sect { font-family: var(--ll-f-mono); font-size: 9.5px; letter-spacing: .14em;',
    '  text-transform: uppercase; color: var(--ll-fg3); padding: 12px 2px 6px; }',
    '.item {',
    '  padding: 10px 10px; border-radius: var(--ll-r-lg); cursor: pointer; margin-bottom: 3px;',
    '  border: 1px solid transparent;',
    '}',
    '.item:hover { background: var(--ll-sf); border-color: var(--ll-hair); }',
    '.item .anchor { font-weight: 700; }',
    '.score { display: inline-block; min-width: 26px; text-align: center;',
    '  font-family: var(--ll-f-mono); font-size: 10px; font-weight: 600;',
    '  padding: 2px 5px; border-radius: var(--ll-r-md); margin-right: 6px;',
    '  font-variant-numeric: tabular-nums;',
    '  background: var(--ll-tint); color: var(--ll-act); border: 1px solid var(--ll-ln2); }',
    '.score.hi { background: var(--ll-tint); color: var(--ll-act); }',
    '.score.mid { background: color-mix(in srgb, var(--ll-warn) 14%, transparent);',
    '  color: var(--ll-warn); border-color: color-mix(in srgb, var(--ll-warn) 34%, transparent); }',
    '.score.lo { background: var(--ll-sf2); color: var(--ll-fg3); border-color: var(--ll-line); }',
    '.why { font-size: 11px; color: var(--ll-fg2); margin-top: 4px; line-height: 1.45; }',
    '.item .url { font-family: var(--ll-f-mono); font-size: 10.5px; color: var(--ll-fg3);',
    '  word-break: break-all; margin-top: 4px; }',
    '.tag { display: inline-block; font-family: var(--ll-f-mono); font-size: 9px;',
    '  letter-spacing: .08em; text-transform: uppercase; padding: 2px 7px;',
    '  border-radius: 999px; margin-left: 6px; vertical-align: 1px;',
    '  border: 1px solid var(--ll-ln2); color: var(--ll-fg3); }',
    '.tag.exact { color: var(--ll-ok); border-color: color-mix(in srgb, var(--ll-ok) 38%, transparent); }',
    '.tag.loose { color: var(--ll-warn); border-color: color-mix(in srgb, var(--ll-warn) 38%, transparent); }',
    '.tag.partial { color: var(--ll-info); border-color: color-mix(in srgb, var(--ll-info) 38%, transparent); }',
    '.tag.early { color: var(--ll-act); border-color: color-mix(in srgb, var(--ll-act) 38%, transparent); }',
    '.tag.gsc { color: var(--ll-info); border-color: color-mix(in srgb, var(--ll-info) 38%, transparent); }',
    '.tag.heading { color: var(--ll-fg3); }',
    '.linked { padding: 8px 10px; font-size: 12px; color: var(--ll-fg2); }',
    '.linked .url { font-family: var(--ll-f-mono); font-size: 10.5px; color: var(--ll-fg3); word-break: break-all; }',
    '.linked .check { color: var(--ll-ok); font-weight: 700; margin-right: 4px; }',
    '.empty { padding: 26px 16px; text-align: center; color: var(--ll-fg3); font-size: 12px; line-height: 1.6; }',
    '.foot { flex: 0 0 auto; display: flex; gap: 8px; padding: 12px; border-top: 1px solid var(--ll-hair); }',
    '.btn {',
    '  flex: 1; padding: 10px 12px; font-family: var(--ll-f-body); font-size: 12px;',
    '  font-weight: 700; border-radius: var(--ll-r-lg); border: 0; cursor: pointer;',
    '  transition: filter .15s var(--ll-ease), transform .15s var(--ll-ease);',
    '}',
    '.btn.export { background: var(--ll-act); color: var(--ll-acink); }',
    '.btn.export:hover { filter: brightness(1.07); transform: translateY(-1px); }',
    '.btn.clear { background: transparent; color: var(--ll-fg2); border: 1px solid var(--ll-ln2); font-weight: 500; }',
    '.btn.clear:hover { border-color: var(--ll-act); color: var(--ll-fg); }',
    '@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }'
  ].join('\n');

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function ensureHost(doc) {
    if (host && host.isConnected) return;
    host = doc.createElement('div');
    host.setAttribute('data-link-lens', 'panel-host');
    shadow = host.attachShadow({ mode: 'open' });
    var style = doc.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);
    doc.documentElement.appendChild(host);
  }

  /**
   * Render the panel.
   * data: { suggestions, alreadyLinked, capped, indexInfo, pageUrl }
   * handlers: { onFocus(id), onClear(), onExport() }
   */
  function render(doc, data, handlers) {
    ensureHost(doc);
    var old = shadow.querySelector('.panel');
    if (old) old.remove();

    var notes = [];
    if (data.indexInfo) {
      if (data.indexInfo.shallow) {
        notes.push('Shallow mode: no sitemap found — index built from same-origin links on this page.');
      }
      if (data.indexInfo.skippedGz > 0) {
        notes.push(data.indexInfo.skippedGz + ' compressed sitemap' +
          (data.indexInfo.skippedGz === 1 ? '' : 's') + ' skipped (.xml.gz not supported).');
      }
      if (data.indexInfo.capped) {
        notes.push('Site index capped at 2,000 URLs (most recent by lastmod kept).');
      }
    }
    if (data.capped) {
      notes.push('Showing the top 30 suggestions (more matches exist).');
    }

    var panel = doc.createElement('div');
    panel.className = 'panel';

    var sHtml = '';
    if (data.suggestions.length === 0) {
      sHtml = '<div class="empty">' +
        escapeHtml(data.diagnosis || 'No internal link opportunities found on this page.') +
        '<br><br>Try Rebuild Index in the popup if the site changed recently.</div>';
    } else {
      sHtml += '<div class="sect">Opportunities (' + data.suggestions.length + ')</div>';
      data.suggestions.forEach(function (s, id) {
        sHtml +=
          '<div class="item" data-id="' + id + '">' +
          (s.score != null
            ? '<span class="score ' + (s.score >= 70 ? 'hi' : (s.score >= 45 ? 'mid' : 'lo')) +
              '" title="opportunity score">' + s.score + '</span>'
            : '') +
          '  <span class="anchor">' + escapeHtml(s.anchorText) + '</span>' +
          '  <span class="tag ' + s.matchType + '">' + s.matchType + '</span>' +
          (s.inHeading ? '<span class="tag heading">heading</span>' : '') +
          (s.position === 'early' ? '<span class="tag early">early</span>' : '') +
          (s.gscPosition != null
            ? '<span class="tag gsc" title="current Search Console position">#' +
              escapeHtml(String(s.gscPosition)) + '</span>' : '') +
          '  <div class="url">→ ' + escapeHtml(s.url) + '</div>' +
          ((s.keyword && s.keyword.toLowerCase() !== String(s.anchorText).toLowerCase())
            ? '<div class="why">target keyword: ' + escapeHtml(s.keyword) + '</div>' : '') +
          ((s.reasons && s.reasons.length)
            ? '<div class="why">' + escapeHtml(s.reasons.join(' · ')) + '</div>' : '') +
          '</div>';
      });
    }

    var lHtml = '';
    if (data.alreadyLinked.length > 0) {
      lHtml += '<div class="sect">Already linked ✓ (' + data.alreadyLinked.length + ')</div>';
      data.alreadyLinked.forEach(function (t) {
        lHtml +=
          '<div class="linked"><span class="check">✓</span>' + escapeHtml(t.phrase) +
          '  <div class="url">' + escapeHtml(t.url) + '</div>' +
          '</div>';
      });
    }

    panel.innerHTML =
      '<div class="head">' +
      '  <div class="brand"><span class="name">' + LOGO_SVG + 'Link Lens</span>' +
      '    <button class="iconbtn" type="button" aria-label="Close panel">✕</button></div>' +
      '  <div class="count">' + data.suggestions.length + '</div>' +
      '  <div class="sub">internal link opportunit' + (data.suggestions.length === 1 ? 'y' : 'ies') +
      '    · ' + data.alreadyLinked.length + ' already linked</div>' +
      '</div>' +
      '<div class="notes">' + notes.map(escapeHtml).join(' · ') + '</div>' +
      '<div class="list">' + sHtml + lHtml + '</div>' +
      '<div class="foot">' +
      '  <button class="btn export" type="button">Export CSV</button>' +
      '  <button class="btn clear" type="button">Clear highlights</button>' +
      '</div>';

    panel.querySelectorAll('.item').forEach(function (el) {
      el.addEventListener('click', function () {
        handlers.onFocus(parseInt(el.getAttribute('data-id'), 10));
      });
    });
    panel.querySelector('.iconbtn').addEventListener('click', function () {
      panel.remove();
    });
    panel.querySelector('.btn.export').addEventListener('click', handlers.onExport);
    panel.querySelector('.btn.clear').addEventListener('click', handlers.onClear);

    shadow.appendChild(panel);
  }

  function destroy() {
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
    shadow = null;
  }

  ns.panel = { render: render, destroy: destroy };
})(self.__linkLens = self.__linkLens || {});
