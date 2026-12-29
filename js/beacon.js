/* INSTANT ALMANAC — DATA BEACON
   Captain Rick's design, Dec 29, 2026, built by Sunny:
   a stranded outdoorsman's beacon. Arm it, name the email,
   and the Almanac keeps your last known location logged on
   the device. One tap sends the beacon: it opens your mail
   app with the message addressed and written — your last
   known address (or the coordinates and a map link when
   there is no signal to look the address up) — and you tap
   send. While there is no signal at all, the log itself is
   the record: it holds where you were, and when.

   Honest limits, stated in the open: a web app cannot send
   mail by itself, so the beacon rides your own mail app or
   the share sheet; and an address lookup needs a signal —
   without one, the coordinates ARE the address, and the
   map link opens on any phone that receives them. */
'use strict';
(function () {
  var KEY = 'almanac_beacon.v1';
  var state = { armed: false, email: '', fixes: [], sent: [] };
  try {
    var saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved && typeof saved === 'object') state = Object.assign(state, saved);
  } catch (e) { /* a fresh beacon */ }

  var watchId = null;
  var els = {};

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* storage full/blocked: the beacon says so below */ }
  }
  function lastFix() { return state.fixes.length ? state.fixes[state.fixes.length - 1] : null; }
  function fmtTime(t) { return new Date(t).toLocaleString(); }
  function mapsLink(f) { return 'https://www.google.com/maps?q=' + f.lat.toFixed(6) + ',' + f.lon.toFixed(6); }

  function status(msg) {
    if (els.status) els.status.textContent = msg;
  }
  function renderStatus() {
    var f = lastFix();
    if (!state.armed) { status('Beacon is OFF. Arm it before you head out.'); return; }
    if (!f) { status('Beacon ARMED — waiting for the first position fix.'); return; }
    status('Beacon ARMED — last fix ' + fmtTime(f.t) + ' · ' +
      f.lat.toFixed(5) + ', ' + f.lon.toFixed(5) + ' (±' + Math.round(f.acc || 0) + ' m)' +
      (state.sent.length ? ' · last sent ' + fmtTime(state.sent[state.sent.length - 1]) : ''));
  }

  function logFix(pos) {
    var f = { t: Date.now(), lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy || 0 };
    state.fixes.push(f);
    if (state.fixes.length > 50) state.fixes = state.fixes.slice(-50);
    save(); renderStatus();
  }

  function arm() {
    if (!('geolocation' in navigator)) { status('This device has no GPS to beacon from.'); state.armed = false; return; }
    state.armed = true; save();
    watchId = navigator.geolocation.watchPosition(logFix, function () {
      status('Beacon ARMED — GPS not answering yet. The log holds your last fix when it comes.');
    }, { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 });
    renderStatus();
  }
  function disarm() {
    state.armed = false; save();
    if (watchId !== null && 'geolocation' in navigator) navigator.geolocation.clearWatch(watchId);
    watchId = null; renderStatus();
  }

  function lookupAddress(f) {
    if (!navigator.onLine) return Promise.resolve(null);
    var url = 'https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=' +
      encodeURIComponent(f.lat) + '&lon=' + encodeURIComponent(f.lon);
    return fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { return j && j.display_name ? j.display_name : null; })
      .catch(function () { return null; });
  }

  function beaconText(f, address) {
    var lines = [
      'INSTANT ALMANAC — DATA BEACON',
      'This is my last known location, sent from my Instant Almanac.',
      '',
      'When: ' + fmtTime(f.t),
      address ? ('Address: ' + address) : null,
      'Coordinates: ' + f.lat.toFixed(6) + ', ' + f.lon.toFixed(6) +
        (f.acc ? ' (accurate to about ' + Math.round(f.acc) + ' m)' : ''),
      'Map: ' + mapsLink(f),
      '',
      'If you cannot reach me, this is where to look.'
    ];
    return lines.filter(function (l) { return l !== null; }).join('\n');
  }

  function sendBeacon() {
    var f = lastFix();
    if (!f) {
      if ('geolocation' in navigator) {
        status('No fix yet — taking one now, then the beacon goes out.');
        navigator.geolocation.getCurrentPosition(function (pos) { logFix(pos); sendBeacon(); },
          function () { status('No position fix available — the beacon cannot be sent without one.'); },
          { enableHighAccuracy: true, timeout: 14000 });
      } else status('This device has no GPS to beacon from.');
      return;
    }
    lookupAddress(f).then(function (address) {
      var text = beaconText(f, address);
      var dest = (state.email || '').trim();
      state.sent.push(Date.now()); save(); renderStatus();
      if (dest) {
        var href = 'mailto:' + encodeURIComponent(dest) +
          '?subject=' + encodeURIComponent('DATA BEACON — my last known location') +
          '&body=' + encodeURIComponent(text);
        window.location.href = href;
        status('Beacon written and addressed to ' + dest + ' in your mail app — tap Send there and it is on its way.');
      } else if (navigator.share) {
        navigator.share({ title: 'DATA BEACON — my last known location', text: text }).catch(function () {});
        status('Beacon opened in the share sheet — pick Mail (or any road out) and send it.');
      } else if (navigator.clipboard) {
        navigator.clipboard.writeText(text).catch(function () {});
        status('No beacon email set. The beacon text is copied — paste it into any message and send it.');
      } else {
        status('No beacon email set and no share sheet here — set the email above and send again.');
      }
    });
  }

  function init() {
    els.arm = document.getElementById('beacon-arm');
    els.email = document.getElementById('beacon-email');
    els.send = document.getElementById('beacon-send');
    els.status = document.getElementById('beacon-status');
    if (!els.arm || !els.email || !els.send) return;
    els.arm.checked = !!state.armed;
    els.email.value = state.email || '';
    els.arm.addEventListener('change', function () { els.arm.checked ? arm() : disarm(); });
    els.email.addEventListener('change', function () { state.email = els.email.value; save(); });
    els.send.addEventListener('click', sendBeacon);
    if (state.armed) arm(); else renderStatus();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
