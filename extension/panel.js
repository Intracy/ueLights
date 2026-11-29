/* ueLights Twitch-Panel
 * Katalog kommt aus ueLights (Konfigurations-Segment + PubSub), Bits-Käufe laufen über Twitch,
 * ueLights holt sie ab und löst den passenden Alert aus. Kein eigener Server nötig.
 */
(function () {
  'use strict';

  var ext = window.Twitch && window.Twitch.ext;
  var $ = function (id) { return document.getElementById(id); };
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var ICON_BITS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 10l8 12 8-12-8-8zm0 3.2L17.3 10 12 18.1 6.7 10 12 5.2z"/></svg>';
  var ICON_POINTS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9zm0 3a6 6 0 0 1 6 6h-2a4 4 0 0 0-4-4z"/></svg>';
  var ICON_BOLT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 21h-1l1-7H7.5c-.88 0-.33-.75-.31-.78C8.48 10.94 10.42 7.54 13.01 3h1l-1 7h3.51c.4 0 .62.19.4.66C12.97 17.55 11 21 11 21z"/></svg>';

  var state = {
    catalog: null, // { h, t, items: [...] }
    products: {}, // sku -> Produkt von Twitch
    bitsEnabled: false,
    lights: 'unknown', // unknown | live | paused | quiet | offline
    busy: false,
    lastBeat: 0,
    tab: 'bits',
    open: null, // geöffneter Effekt
    buying: false,
  };

  // ------------------------------------------------------------------ LED-Vorschau

  function hexToRgb(h) {
    var m = /^#?([0-9a-f]{6})$/i.exec(h || '');
    if (!m) return [183, 148, 255];
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function scale(c, k) { return [c[0] * k, c[1] * k, c[2] * k]; }
  function hsv(h) {
    var i = Math.floor(h * 6), f = h * 6 - i, q = 1 - f;
    var r = [[1, f, 0], [q, 1, 0], [0, 1, f], [0, q, 1], [f, 0, 1], [1, 0, q]][i % 6];
    return [r[0] * 255, r[1] * 255, r[2] * 255];
  }
  function css(c) { return 'rgb(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ')'; }

  /** Farbe einer LED (i von n) zum Zeitpunkt t (s) – angelehnt an die Effekte in ueLights */
  function led(look, colors, i, n, t) {
    var cs = colors.length ? colors.map(hexToRgb) : [[183, 148, 255]];
    var a = cs[0], b = cs[1] || cs[0];
    var cyc = function (p) { var k = (p % 1 + 1) % 1 * cs.length, j = Math.floor(k); return mix(cs[j], cs[(j + 1) % cs.length], k - j); };
    switch (look) {
      case 'pulse': return scale(a, 0.2 + 0.8 * (0.5 + 0.5 * Math.sin(t * Math.PI * 2 * 0.8)));
      case 'strobe': return (t * 2) % 1 < 0.18 ? a : scale(b === a ? a : b, b === a ? 0.06 : 0.35); // max. 2 Blitze/s
      case 'colorCycle': return cyc(t * 0.35);
      case 'rainbow': return hsv(((i / n) + t * 0.25) % 1);
      case 'chase': {
        var pos = (t * 8) % n, d = Math.min(Math.abs(i - pos), n - Math.abs(i - pos));
        return d < 1.6 ? mix(a, [255, 255, 255], Math.max(0, 0.4 - d * 0.25)) : scale(b, b === a ? 0.07 : 0.3);
      }
      case 'fill': {
        var level = (t * 0.5) % 1.25;
        return i / n < level ? cyc(i / n) : [8, 6, 12];
      }
      case 'fade': return mix(a, b, 0.5 + 0.5 * Math.sin(t * Math.PI * 2 * 0.3));
      default: return a; // static
    }
  }

  var strips = [];
  function makeStrip(el, item) {
    el.className = (el.className ? el.className + ' ' : '') + 'strip';
    el.innerHTML = '';
    var dots = [];
    for (var i = 0; i < 12; i++) dots.push(el.appendChild(document.createElement('i')));
    strips.push({ el: el, dots: dots, item: item });
  }
  function frame(now) {
    var t = reduced ? 1.3 : now / 1000;
    strips = strips.filter(function (s) { return s.el.isConnected; });
    strips.forEach(function (s) {
      for (var i = 0; i < s.dots.length; i++) {
        var c = led(s.item.k, s.item.c || [], i, s.dots.length, t + i * 0.0001);
        var col = css(c);
        s.dots[i].style.background = col;
        s.dots[i].style.boxShadow = '0 0 6px ' + col;
      }
    });
    if (!reduced) requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------------ Darstellung

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function fmt(n) { return Number(n).toLocaleString('de-DE'); }

  function bitsItems() { return (state.catalog ? state.catalog.items : []).filter(function (x) { return x.s; }); }
  function pointItems() { return (state.catalog ? state.catalog.items : []).filter(function (x) { return x.r; }); }

  function lightsUsable() { return state.lights === 'live'; }

  function bitsBlocker(item) {
    if (!lightsUsable()) {
      return state.lights === 'paused' ? 'Die Lichter sind gerade pausiert.'
        : state.lights === 'quiet' ? 'Gerade ist Ruhezeit – die Lichter bleiben aus.'
        : state.lights === 'unknown' ? 'Warte auf die Lichter …'
        : 'Die Lichter sind gerade offline.';
    }
    if (!state.bitsEnabled) return 'Bits sind für dich hier nicht verfügbar.';
    if (item && !state.products[item.s]) return 'Dieser Effekt ist gerade nicht kaufbar.';
    return '';
  }

  function renderStatus() {
    var el = $('status'), txt = $('status-text');
    var map = {
      live: ['ok', state.busy ? 'läuft' : 'live'],
      paused: ['warn', 'Pause'],
      quiet: ['warn', 'Ruhe'],
      offline: ['off', 'offline'],
      unknown: ['wait', '…'],
    };
    var m = map[state.lights] || map.unknown;
    el.className = 'status ' + m[0];
    txt.textContent = m[1];

    var notice = $('notice');
    var msg = '';
    if (state.lights === 'offline') msg = 'Die Lichter sind gerade nicht erreichbar. Bits-Effekte sind gesperrt, bis sie wieder online sind.';
    else if (state.lights === 'paused') msg = 'Der Streamer hat die Lichter kurz pausiert.';
    else if (state.lights === 'quiet') msg = 'Ruhezeit – Effekte sind gerade aus.';
    if (state.catalog && state.catalog.t) msg = (msg ? msg + ' ' : '') + 'Testmodus: Käufe kosten keine echten Bits.';
    notice.hidden = !msg;
    notice.className = 'notice' + (state.lights === 'offline' || state.lights === 'paused' ? ' warn' : '');
    notice.textContent = msg;
  }

  function render() {
    renderStatus();
    var cat = state.catalog;
    $('title').textContent = (cat && cat.h) || 'Steuere meine Lichter';

    var bits = bitsItems(), points = pointItems();
    var both = bits.length && points.length;
    $('tabs').hidden = !both;
    if (!both) state.tab = points.length && !bits.length ? 'points' : 'bits';
    ['bits', 'points'].forEach(function (t) {
      var b = $('tab-' + t);
      b.classList.toggle('on', state.tab === t);
      b.setAttribute('aria-selected', String(state.tab === t));
    });

    var list = state.tab === 'bits' ? bits : points;
    var grid = $('grid');
    grid.innerHTML = '';
    $('empty').hidden = list.length > 0;
    $('empty-text').textContent = cat ? 'Noch keine Effekte freigeschaltet.' : 'Lade Effekte …';
    grid.hidden = !list.length;

    list.forEach(function (item) {
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'card';
      var priceHtml;
      if (state.tab === 'bits') {
        var p = state.products[item.s];
        var cost = p ? p.cost.amount : item.b;
        priceHtml = '<span class="price">' + ICON_BITS + fmt(cost) + '</span>';
        if (bitsBlocker(item)) card.setAttribute('aria-disabled', 'true');
      } else {
        priceHtml = item.p ? '<span class="price points">' + ICON_POINTS + fmt(item.p) + '</span>' : '<span class="price points">' + ICON_POINTS + '</span>';
      }
      card.innerHTML = '<div></div><span class="name">' + esc(item.n) + '</span><div class="row">' + priceHtml + '</div>';
      card.setAttribute('aria-label', item.n + (state.tab === 'bits' ? ', ' + fmt(item.b) + ' Bits' : item.p ? ', ' + fmt(item.p) + ' Kanalpunkte' : ''));
      makeStrip(card.firstChild, item);
      card.addEventListener('click', function () { openSheet(item); });
      grid.appendChild(card);
    });
    if (reduced) frame(0);
    if (state.open) renderSheet();
  }

  // ------------------------------------------------------------------ Bottom Sheet

  function openSheet(item) {
    state.open = { item: item, mode: state.tab };
    $('sheet').hidden = false;
    var s = $('sheet-strip');
    s.className = 'sheet-strip';
    makeStrip(s, item);
    if (reduced) frame(0);
    renderSheet();
    setTimeout(function () { $('sheet-buy').focus(); }, 30);
  }
  function closeSheet() {
    state.open = null;
    state.buying = false;
    $('sheet').hidden = true;
  }

  function renderSheet() {
    var o = state.open, item = o.item, isBits = o.mode === 'bits';
    $('sheet-title').textContent = item.n;
    $('sheet-desc').textContent = item.d || '';
    $('sheet-desc').hidden = !item.d;
    var price = $('sheet-price');
    if (isBits) {
      var p = state.products[item.s];
      price.className = 'price';
      price.innerHTML = ICON_BITS + fmt(p ? p.cost.amount : item.b) + ' Bits';
    } else {
      price.className = 'price points';
      price.innerHTML = ICON_POINTS + (item.p ? fmt(item.p) : '');
    }
    $('sheet-points').hidden = isBits;
    $('sheet-reward').textContent = '„' + (item.r || item.n) + '“';
    var buy = $('sheet-buy'), hint = $('sheet-hint');
    if (isBits) {
      var block = bitsBlocker(item);
      buy.hidden = false;
      buy.disabled = !!block || state.buying;
      buy.textContent = state.buying ? 'Warte auf Twitch …' : 'Mit Bits auslösen';
      hint.hidden = !block;
      hint.textContent = block;
      $('sheet-cancel').textContent = 'Abbrechen';
    } else {
      buy.hidden = true;
      hint.hidden = state.lights === 'live';
      hint.textContent = state.lights === 'live' ? '' : bitsBlocker(null).replace('Warte auf die Lichter …', 'Die Lichter melden sich gleich.');
      $('sheet-cancel').textContent = 'Verstanden';
    }
  }

  function buy() {
    var o = state.open;
    if (!o || o.mode !== 'bits' || bitsBlocker(o.item) || state.buying) return;
    state.buying = true;
    renderSheet();
    try {
      ext.bits.useBits(o.item.s);
    } catch (e) {
      state.buying = false;
      renderSheet();
    }
  }

  // ------------------------------------------------------------------ Ticker

  var tickerTimer = null;
  function ticker(html) {
    var el = $('ticker');
    el.hidden = false;
    el.innerHTML = ICON_BOLT + '<span>' + html + '</span>';
    el.style.animation = 'none';
    void el.offsetWidth;
    el.style.animation = '';
    clearTimeout(tickerTimer);
    tickerTimer = setTimeout(function () { el.hidden = true; }, 7000);
  }

  // ------------------------------------------------------------------ Twitch

  function setCatalog(c) {
    if (!c || c.v !== 1 || !Array.isArray(c.items)) return;
    state.catalog = c;
    render();
  }

  function loadConfig() {
    var seg = ext.configuration.broadcaster;
    if (!seg || !seg.content) return render();
    try { setCatalog(JSON.parse(seg.content)); } catch (e) { render(); }
  }

  function loadProducts() {
    if (!ext.bits || !ext.bits.getProducts) return;
    ext.bits.getProducts().then(function (list) {
      state.products = {};
      (list || []).forEach(function (p) { state.products[p.sku] = p; });
      render();
    }).catch(function () { render(); });
  }

  function onMessage(_target, _type, raw) {
    var m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 's') {
      state.lights = m.st || 'live';
      state.busy = !!m.busy;
      state.lastBeat = Date.now();
      render();
    } else if (m.t === 'c') {
      setCatalog(m.c);
      loadProducts();
    } else if (m.t === 'p') {
      ticker('<b>' + esc(m.u) + '</b> hat <b>' + esc(m.n) + '</b> ausgelöst' + (m.m === 'p' ? ' (Kanalpunkte)' : ''));
    }
  }

  // Ohne Lebenszeichen von ueLights gilt: offline (ueLights sendet alle 15 s)
  setInterval(function () {
    if (state.lights !== 'offline' && state.lastBeat && Date.now() - state.lastBeat > 40000) {
      state.lights = 'offline';
      render();
    } else if (state.lights === 'unknown' && !state.lastBeat && performance.now() > 20000) {
      state.lights = 'offline';
      render();
    }
  }, 5000);

  // ------------------------------------------------------------------ Start

  $('tabs').addEventListener('click', function (e) {
    var b = e.target.closest('[data-tab]');
    if (!b) return;
    state.tab = b.getAttribute('data-tab');
    render();
  });
  $('sheet-cancel').addEventListener('click', closeSheet);
  $('sheet-buy').addEventListener('click', buy);
  $('sheet').addEventListener('click', function (e) { if (e.target === e.currentTarget) closeSheet(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.open) closeSheet(); });

  render();
  if (!reduced) requestAnimationFrame(frame);

  if (!ext) {
    $('empty-text').textContent = 'Dieses Panel läuft nur auf Twitch.';
    return;
  }

  ext.onAuthorized(function () {
    loadProducts();
  });
  ext.configuration.onChanged(loadConfig);
  ext.listen('broadcast', onMessage);

  if (ext.features) {
    state.bitsEnabled = !!ext.features.isBitsEnabled;
    ext.features.onChanged(function (changed) {
      if (changed.indexOf('isBitsEnabled') >= 0) {
        state.bitsEnabled = !!ext.features.isBitsEnabled;
        render();
      }
    });
  }

  if (ext.bits) {
    ext.bits.onTransactionComplete(function (tx) {
      var name = (tx && tx.product && tx.product.displayName) || 'Effekt';
      closeSheet();
      ticker('Danke! <b>' + esc(name) + '</b> startet gleich.');
    });
    ext.bits.onTransactionCancelled(function () {
      state.buying = false;
      if (state.open) renderSheet();
    });
  }
})();
