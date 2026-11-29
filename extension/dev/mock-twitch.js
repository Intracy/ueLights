/* Nachgebautes Twitch.ext für die lokale Vorschau (npm run extension:preview).
 * Szenario per URL: ?scenario=live | offline | points | test
 * Wird NICHT ins Upload-Zip gepackt.
 */
(function () {
  'use strict';
  var scenario = new URLSearchParams(location.search).get('scenario') || 'live';
  var listeners = [];
  var cfgCb = null;
  var txDone = [];
  var txCancel = [];
  var catalog = {
    v: 1,
    h: 'Steuere meine Lichter',
    t: scenario === 'test',
    items: [
      { i: 'a1', n: 'Regenbogen', d: 'Alle LEDs laufen 10 Sekunden im Regenbogen.', k: 'rainbow', c: ['#b794ff'], s: 'uel_a1', b: 100, r: 'Licht: Regenbogen', p: 2500 },
      { i: 'a2', n: 'Lila Puls', d: 'Sanftes Atmen in Lila und Cyan.', k: 'pulse', c: ['#b794ff', '#3de0e8'], s: 'uel_a2', b: 50 },
      { i: 'a3', n: 'Lauflicht', d: 'Ein Lichtpunkt jagt über die Twinkly.', k: 'chase', c: ['#3de0e8', '#22004f'], s: 'uel_a3', b: 200, r: 'Licht: Lauflicht', p: 5000 },
      { i: 'a4', n: 'Party', d: 'Farbwechsel auf allen Lampen.', k: 'colorCycle', c: ['#ff3d9a', '#ffd37a', '#3de0e8'], s: 'uel_a4', b: 500 },
      { i: 'a5', n: 'Füllstand', d: 'Die Lichterkette füllt sich langsam.', k: 'fill', c: ['#7cf29c', '#3de0e8'], s: 'uel_a5', b: 300 },
      { i: 'a6', n: 'Blitz', d: 'Kurzer, sanfter Blitz (max. 2/s).', k: 'strobe', c: ['#ffffff', '#3d1a78'], s: 'uel_a6', b: 1000, r: 'Licht: Blitz', p: 10000 },
      { i: 'a7', n: 'Kaminfeuer', d: 'Warmes Flackern auf Hue.', k: 'fade', c: ['#ff7a1a', '#ffd37a'], r: 'Licht: Kaminfeuer', p: 1500 },
    ],
  };
  var products = catalog.items.filter(function (x) { return x.s; }).map(function (x) {
    return { sku: x.s, displayName: x.n, cost: { amount: x.b, type: 'bits' }, inDevelopment: catalog.t };
  });
  function send(m) { listeners.forEach(function (cb) { cb('broadcast', 'application/json', JSON.stringify(m)); }); }

  window.Twitch = {
    ext: {
      onAuthorized: function (cb) { setTimeout(function () { cb({ channelId: '42', clientId: 'mock', token: 'x', userId: 'U1' }); }, 50); },
      onContext: function () {},
      listen: function (_t, cb) { listeners.push(cb); },
      configuration: {
        broadcaster: { version: '1', content: JSON.stringify(catalog) },
        onChanged: function (cb) { cfgCb = cb; setTimeout(cb, 80); },
      },
      features: { isBitsEnabled: true, onChanged: function () {} },
      bits: {
        getProducts: function () { return Promise.resolve(products); },
        useBits: function (sku) {
          var p = products.find(function (x) { return x.sku === sku; });
          setTimeout(function () {
            txDone.forEach(function (cb) { cb({ transactionID: 't' + Date.now(), product: p, displayName: 'Du' }); });
            setTimeout(function () { send({ t: 'p', u: 'Du', n: p.displayName, m: 'b' }); }, 2500);
          }, 700);
        },
        onTransactionComplete: function (cb) { txDone.push(cb); },
        onTransactionCancelled: function (cb) { txCancel.push(cb); },
        showBitsBalance: function () {},
      },
    },
  };

  if (scenario !== 'offline') {
    var beat = function () { send({ t: 's', st: 'live', busy: false, q: 0 }); };
    setTimeout(beat, 400);
    setInterval(beat, 15000);
    setTimeout(function () { send({ t: 'p', u: 'Huebi', n: 'Regenbogen', m: 'b' }); }, 1200);
  }
  if (scenario === 'points') {
    setTimeout(function () { var b = document.getElementById('tab-points'); if (b) b.click(); }, 300);
  }
  void cfgCb;
})();
