(function () {
  'use strict';
  var ext = window.Twitch && window.Twitch.ext;
  var el = document.getElementById('state');
  if (!ext) return;
  ext.configuration.onChanged(function () {
    var seg = ext.configuration.broadcaster;
    if (!seg || !seg.content) return;
    try {
      var c = JSON.parse(seg.content);
      var n = (c.items || []).length;
      el.textContent = 'Katalog von ueLights empfangen: ' + n + ' Effekt' + (n === 1 ? '' : 'e') + (c.t ? ' · Testmodus' : '');
      el.className = 'state ok';
    } catch (e) {
      el.textContent = 'Katalog nicht lesbar – in ueLights erneut „An Twitch senden“.';
    }
  });
})();
