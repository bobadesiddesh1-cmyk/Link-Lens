/**
 * Link Lens — shared/theme.js
 *
 * ONE source of truth for the visual language, taken from
 * buildwithsiddesh.com. Before this, colours were hard-coded in four
 * files (popup.css, panel.js, card.js, highlighter.js), which is why a
 * rebrand touched every surface and drifted between them.
 *
 * Two consumers, two shapes:
 *   - the side panel (an extension page) links popup.css, which imports
 *     the same values as plain CSS;
 *   - the in-page panel and card live in Shadow DOM on the USER'S site,
 *     so they take their tokens from here as a string.
 *
 * Every token is prefixed `--ll-`. Custom properties are NOT reset by
 * `all: initial`, so they inherit through the shadow boundary: an
 * unprefixed `--bg` on the host page would silently repaint our UI.
 *
 * Dark is the default, as on the site; light follows the viewer's OS.
 */
(function (ns) {
  'use strict';
  if (ns.theme) return; // idempotent re-injection guard

  /* Values copied verbatim from the site's stylesheet. */
  var DARK = {
    bg: '#0a2566', sf: '#ffffff0f', sf2: '#ffffff1a',
    hair: '#dfe9ff29', line: '#dfe9ff24', ln2: '#dfe9ff59',
    fg: '#ffffff', fg2: '#d5e0fa', fg3: '#adc0eb',
    act: '#4fe3f2', acink: '#0a2566', tint: '#4fe3f21f',
    ok: '#5ee6a8', warn: '#ffd166', bad: '#ffa8a8', info: '#a8c4ff',
    code: '#081d52',
    mesh: 'radial-gradient(60% 45% at 15% 0%,#4fe3f229,transparent 60%),' +
          'radial-gradient(45% 40% at 90% 5%,#dfe9ff1f,transparent 60%)',
    sh: '0 1px 0 #ffffff14 inset,0 14px 40px #00000059'
  };

  var LIGHT = {
    bg: '#f3f6fb', sf: '#ffffffb8', sf2: '#fffffff5',
    hair: '#1c4fd624', line: '#1c4fd621', ln2: '#1c4fd647',
    fg: '#0f2a6b', fg2: '#2f4a8e', fg3: '#4a64a6',
    act: '#1c4fd6', acink: '#ffffff', tint: '#1c4fd612',
    ok: '#0b7a53', warn: '#8f5b00', bad: '#c23b3b', info: '#0a7181',
    code: '#f6f8fd',
    mesh: 'radial-gradient(60% 45% at 15% 0%,#1c4fd62e,transparent 60%),' +
          'radial-gradient(45% 40% at 90% 5%,#00b3c61f,transparent 60%)',
    sh: '0 1px 0 #ffffffe6 inset,0 14px 40px #0f2a6b1a'
  };

  /* Constant across themes. */
  var STATIC = {
    'f-display': '"LL Archivo", "Archivo", system-ui, sans-serif',
    'f-body': '"LL DM Sans", "DM Sans", system-ui, -apple-system, sans-serif',
    'f-mono': '"LL Plex Mono", "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    'r-md': '6px', 'r-lg': '8px', 'r-xl': '12px', 'r-2xl': '16px',
    ease: 'cubic-bezier(.2,.8,.2,1)'
  };

  /**
   * The inline highlight sits on the user's page, not on our surface.
   * Cyan is the brand accent; green survives busier backgrounds. The
   * user picks, so both are first-class rather than one being a hack.
   */
  var HIGHLIGHT = {
    cyan: { fill: 'rgba(79, 227, 242, 0.24)', rule: '#1c4fd6', focus: 'rgba(79, 227, 242, 0.46)' },
    green: { fill: 'rgba(94, 230, 168, 0.24)', rule: '#0b7a53', focus: 'rgba(94, 230, 168, 0.46)' }
  };

  function block(vars) {
    var out = [];
    for (var k in vars) {
      if (Object.prototype.hasOwnProperty.call(vars, k)) out.push('--ll-' + k + ':' + vars[k] + ';');
    }
    return out.join('');
  }

  /**
   * Token CSS for a given selector. Dark values sit on the bare
   * selector so the default matches the site; light is layered on top
   * for viewers whose OS asks for it.
   */
  function tokens(selector) {
    selector = selector || ':host';
    return selector + '{' + block(DARK) + block(STATIC) + 'color-scheme:dark;}' +
      '@media (prefers-color-scheme: light){' + selector + '{' + block(LIGHT) + 'color-scheme:light;}}';
  }

  /* The five faces we ship, resolved to extension URLs at runtime. */
  var FACES = [
    { family: 'LL Archivo', file: 'fonts/archivo-700.woff2', weight: '700' },
    { family: 'LL DM Sans', file: 'fonts/dmsans-400.woff2', weight: '400' },
    { family: 'LL DM Sans', file: 'fonts/dmsans-700.woff2', weight: '700' },
    { family: 'LL Plex Mono', file: 'fonts/plexmono-400.woff2', weight: '400' },
    { family: 'LL Plex Mono', file: 'fonts/plexmono-600.woff2', weight: '600' }
  ];

  /**
   * Register the brand faces on the HOST document.
   *
   * @font-face inside a shadow root is ignored by Chrome, so the panel
   * and card cannot carry their own fonts — the document has to own
   * them. The FontFace API does that without injecting a <style> tag
   * into someone else's page. Every fallback stack still reads well if
   * this fails, so a refusal is not worth reporting.
   */
  function ensureFonts(doc) {
    doc = doc || document;
    try {
      if (!doc.fonts || typeof FontFace === 'undefined') return false;
      if (doc.__llFonts) return true;
      doc.__llFonts = true;
      if (!chrome || !chrome.runtime || !chrome.runtime.getURL) return false;
      FACES.forEach(function (f) {
        try {
          var face = new FontFace(f.family, 'url(' + chrome.runtime.getURL(f.file) + ')',
            { weight: f.weight, style: 'normal', display: 'swap' });
          face.load().then(function (loaded) { doc.fonts.add(loaded); }, function () { /* fallback stack */ });
        } catch (e) { /* one face failing must not take the rest down */ }
      });
      return true;
    } catch (e) { return false; }
  }

  ns.theme = {
    DARK: DARK,
    LIGHT: LIGHT,
    HIGHLIGHT: HIGHLIGHT,
    tokens: tokens,
    ensureFonts: ensureFonts
  };
})(self.__linkLens = self.__linkLens || {});
