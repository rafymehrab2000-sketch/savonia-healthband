/* Savonia AI HealthBand: real readings from commercial smartwatches over Bluetooth LE.
 *
 * Uses the standard Bluetooth SIG GATT profiles that commercial wearables expose, so no
 * vendor SDK, account or server is needed and the readings never leave the browser:
 *   Heart Rate Service      0x180D  (Heart Rate Measurement 0x2A37: bpm, sensor contact, RR intervals)
 *   Pulse Oximeter Service  0x1822  (PLX Continuous 0x2A5F / Spot-check 0x2A5E: SpO2 + pulse rate)
 *   Health Thermometer      0x1809  (Temperature Measurement 0x2A1C)
 *   Battery Service         0x180F  (Battery Level 0x2A19)
 * Watches that broadcast heart rate this way include Garmin ("Broadcast Heart Rate"), Polar,
 * Coros, Suunto, Amazfit/Zepp ("Heart rate sharing") and Huawei ("HR data broadcasts").
 * Web Bluetooth runs in Chrome and Edge on desktop and Android, over HTTPS.
 */
(function (root) {
  'use strict';

  // ---------- pure parsers (unit-tested in tests/api/wearable-ble.test.js) ----------

  /** IEEE-11073 16-bit SFLOAT -> number (NaN for reserved values). */
  function sfloat(raw) {
    let mantissa = raw & 0x0fff;
    let exponent = raw >> 12;
    if (mantissa === 0x07ff || mantissa === 0x0800 || mantissa === 0x0801 || mantissa === 0x0802 || mantissa === 0x07fe) return NaN;
    if (mantissa >= 0x0800) mantissa -= 0x1000;
    if (exponent >= 0x8) exponent -= 0x10;
    return mantissa * Math.pow(10, exponent);
  }

  /** IEEE-11073 32-bit FLOAT -> number. */
  function float32(raw) {
    let mantissa = raw & 0x00ffffff;
    let exponent = (raw >> 24) & 0xff;
    if (mantissa === 0x007fffff || mantissa === 0x00800000 || mantissa === 0x007ffffe || mantissa === 0x00800001 || mantissa === 0x00800002) return NaN;
    if (mantissa >= 0x800000) mantissa -= 0x1000000;
    if (exponent >= 0x80) exponent -= 0x100;
    return mantissa * Math.pow(10, exponent);
  }

  /** Heart Rate Measurement (0x2A37). */
  function parseHeartRate(dv) {
    const flags = dv.getUint8(0);
    let i = 1;
    const wide = flags & 0x01;
    const hr = wide ? dv.getUint16(i, true) : dv.getUint8(i);
    i += wide ? 2 : 1;
    const contactSupported = !!(flags & 0x04);
    const contact = contactSupported ? !!(flags & 0x02) : null;
    let energy = null;
    if (flags & 0x08) { energy = dv.getUint16(i, true); i += 2; }
    const rr = [];
    if (flags & 0x10) {
      for (; i + 1 < dv.byteLength; i += 2) rr.push(Math.round(dv.getUint16(i, true) / 1024 * 1000));
    }
    return { hr, contact, energy, rr };
  }

  /** PLX Spot-check (0x2A5E) or Continuous (0x2A5F) measurement: first two SFLOATs are SpO2 and pulse rate. */
  function parsePlx(dv) {
    const spo2 = sfloat(dv.getUint16(1, true));
    const pr = sfloat(dv.getUint16(3, true));
    return { spo2: Number.isFinite(spo2) ? Math.round(spo2) : null, pr: Number.isFinite(pr) ? Math.round(pr) : null };
  }

  /** Temperature Measurement (0x2A1C), always returned in degrees Celsius. */
  function parseTemperature(dv) {
    const flags = dv.getUint8(0);
    let t = float32(dv.getUint32(1, true));
    if (!Number.isFinite(t)) return { temp: null };
    if (flags & 0x01) t = (t - 32) * 5 / 9;
    return { temp: Math.round(t * 10) / 10 };
  }

  /** RMSSD heart-rate variability (ms) from consecutive RR intervals; null until there are enough. */
  function rmssd(rr) {
    const clean = rr.filter(v => v >= 300 && v <= 2000);
    if (clean.length < 5) return null;
    let sum = 0;
    for (let k = 1; k < clean.length; k++) sum += (clean[k] - clean[k - 1]) ** 2;
    return Math.round(Math.sqrt(sum / (clean.length - 1)));
  }

  /** Plausibility filter: drop readings no human produces (dropouts, packet noise). */
  function plausible(key, v) {
    if (v == null || !Number.isFinite(v)) return false;
    if (key === 'hr') return v >= 25 && v <= 240;
    if (key === 'spo2') return v >= 50 && v <= 100;
    if (key === 'temp') return v >= 25 && v <= 45;
    return true;
  }

  const parsers = { sfloat, float32, parseHeartRate, parsePlx, parseTemperature, rmssd, plausible };
  if (typeof module !== 'undefined' && module.exports) { module.exports = parsers; return; }

  // ---------- browser connection ----------
  const doc = root.document;
  const SVC = { hr: 'heart_rate', plx: 0x1822, temp: 'health_thermometer', battery: 'battery_service' };
  const CHR = { hr: 'heart_rate_measurement', plxSpot: 0x2a5e, plxCont: 0x2a5f, temp: 'temperature_measurement', battery: 'battery_level' };

  const state = {
    device: null, connected: false, name: '', battery: null,
    hr: null, spo2: null, temp: null, contact: null, rr: [], lastRR: [], hrv: null,
    metrics: new Set(), samples: [], lastPush: 0, lastRecord: 0, reconnects: 0, userClosed: false,
  };
  const MAX_SAMPLES = 20000; // about 5.5 h of 1 Hz data

  const $ = id => doc.getElementById(id);
  const t = (en, fi) => (typeof root.tl === 'function' ? root.tl(en, fi) : en);
  const log = (msg, cls) => { if (typeof root.appendLog === 'function') root.appendLog(msg, cls || 'log-ok'); };

  function supported() { return !!(root.navigator && root.navigator.bluetooth); }

  function setStatus(kind, en, fi) {
    const pill = $('watchPill');
    if (!pill) return;
    pill.className = 'mqtt-conn-pill ' + ({ on: 'mqtt-pill-on', wait: 'mqtt-pill-connecting', off: 'mqtt-pill-off' }[kind]);
    pill.setAttribute('data-en', en); pill.setAttribute('data-fi', fi);
    pill.textContent = t(en, fi);
  }


  /** Wristband status pill and top-bar pill follow the watch connection. */
  function setDeviceChrome(on) {
    const pill = $('devStatusPill');
    if (pill) pill.className = 'dev-status-pill ' + (on ? 'dev-pill-on' : 'dev-pill-off');
    const txt = $('devStatusText');
    if (txt) {
      const en = on ? '● Smartwatch streaming (real data)' : 'Device stopped';
      const fi = on ? '● Älykello lähettää (oikea data)' : 'Laite pysäytetty';
      txt.setAttribute('data-en', en); txt.setAttribute('data-fi', fi); txt.textContent = t(en, fi);
    }
    const top = $('topbarDevicePill'), topTxt = $('topbarDeviceText');
    if (top) top.classList.toggle('connected', on);
    if (topTxt) topTxt.textContent = on ? t('Watch live', 'Kello livenä') : 'Offline';
  }

  function render() {
    const show = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    show('watchName', state.name || '—');
    show('watchHR', state.hr != null ? state.hr : '—');
    show('watchSpO2', state.spo2 != null ? state.spo2 : '—');
    show('watchTemp', state.temp != null ? state.temp.toFixed(1) : '—');
    show('watchHRV', state.hrv != null ? state.hrv : '—');
    show('watchBattery', state.battery != null ? state.battery + '%' : '—');
    show('watchContact', state.contact === null ? t('not reported', 'ei ilmoitettu') : state.contact ? t('on skin', 'iholla') : t('no skin contact', 'ei ihokontaktia'));
    show('watchSamples', String(state.samples.length));
    const metrics = [...state.metrics].map(m => ({ hr: t('heart rate', 'syke'), rr: t('beat intervals', 'lyöntivälit'), spo2: 'SpO₂', temp: t('temperature', 'lämpötila'), battery: t('battery', 'akku') }[m]));
    show('watchMetrics', metrics.length ? metrics.join(' · ') : '—');
    const on = state.connected;
    if ($('watchBtnConnect')) $('watchBtnConnect').style.display = on ? 'none' : 'inline-flex';
    if ($('watchBtnDisconnect')) $('watchBtnDisconnect').style.display = on ? 'inline-flex' : 'none';
    if ($('watchBtnExport')) $('watchBtnExport').disabled = state.samples.length === 0;
  }

  function record(now) {
    const sample = { ts: new Date(now).toISOString(), hr: state.hr, rr: state.lastRR.join(' '), rrList: state.lastRR.slice(), hrv: state.hrv, spo2: state.spo2, temp: state.temp, contact: state.contact };
    state.samples.push(sample);
    if (root.HBAccount && root.HBAccount.signedIn && state.contact !== false) root.HBAccount.queueReading(sample, state.name);
    if (state.samples.length > MAX_SAMPLES) state.samples.shift();
  }

  /** Forward the newest real reading to the dashboard, at most once per second. */
  function push(force) {
    const now = Date.now();
    if (!force && now - state.lastPush < 1000) return;
    state.lastPush = now;
    if (now - state.lastRecord >= 950) { state.lastRecord = now; record(now); }
    render();
    if (state.contact === false) return; // the watch says it is not on the wrist: do not show a heart rate
    if (typeof root.updateLiveDials === 'function') {
      root.updateLiveDials({ hr: state.hr || 0, spo2: state.spo2 || 0, temp: state.temp || 0, acc: null }, 'Smartwatch', null);
    }
  }

  function onHeartRate(e) {
    const m = parseHeartRate(e.target.value);
    state.contact = m.contact;
    state.lastRR = m.rr;
    if (m.rr.length) {
      state.metrics.add('rr');
      state.rr.push(...m.rr);
      if (state.rr.length > 60) state.rr.splice(0, state.rr.length - 60);
      state.hrv = rmssd(state.rr);
    }
    if (plausible('hr', m.hr)) state.hr = m.hr;
    push(false);
  }
  function onPlx(e) {
    const m = parsePlx(e.target.value);
    if (plausible('spo2', m.spo2)) { state.spo2 = m.spo2; push(true); }
  }
  function onTemp(e) {
    const m = parseTemperature(e.target.value);
    if (plausible('temp', m.temp)) { state.temp = m.temp; push(true); }
  }

  async function subscribe(server, svc, chr, handler, metric) {
    try {
      const service = await server.getPrimaryService(svc);
      const c = await service.getCharacteristic(chr);
      c.addEventListener('characteristicvaluechanged', handler);
      await c.startNotifications();
      state.metrics.add(metric);
      return true;
    } catch (_) { return false; }
  }

  async function setup() {
    const server = await state.device.gatt.connect();
    state.metrics.clear();
    state.lastRR = [];
    const results = await Promise.all([
      subscribe(server, SVC.hr, CHR.hr, onHeartRate, 'hr'),
      subscribe(server, SVC.plx, CHR.plxCont, onPlx, 'spo2'),
      subscribe(server, SVC.plx, CHR.plxSpot, onPlx, 'spo2'),
      subscribe(server, SVC.temp, CHR.temp, onTemp, 'temp'),
    ]);
    try {
      const b = await (await server.getPrimaryService(SVC.battery)).getCharacteristic(CHR.battery);
      state.battery = (await b.readValue()).getUint8(0);
      state.metrics.add('battery');
      b.addEventListener('characteristicvaluechanged', ev => { state.battery = ev.target.value.getUint8(0); render(); });
      b.startNotifications().catch(() => {});
    } catch (_) { /* battery is optional */ }
    if (!results.some(Boolean)) throw new Error('no-health-service');
    state.connected = true;
    state.reconnects = 0;
    setStatus('on', '● Watch connected', '● Kello yhdistetty');
    setDeviceChrome(true);
    const l1 = $('archL1Status'); if (l1) l1.textContent = '● ' + t('Smartwatch', 'Älykello');
    log(`⌚ ${t('Connected to', 'Yhdistetty')} ${state.name}: ${[...state.metrics].join(', ')}`);
    render();
  }

  function onDisconnected() {
    state.connected = false;
    setDeviceChrome(false);
    render();
    if (state.userClosed) return;
    if (state.reconnects < 3) {
      state.reconnects++;
      setStatus('wait', '⟳ Reconnecting…', '⟳ Yhdistetään uudelleen…');
      log(`⌚ ${t('Watch connection lost, retrying', 'Kellon yhteys katkesi, yritetään uudelleen')} (${state.reconnects}/3)`, 'log-warn');
      setTimeout(() => setup().catch(onDisconnected), 1500 * state.reconnects);
    } else {
      setStatus('off', '⬤ Watch disconnected', '⬤ Kello ei yhteydessä');
      log(t('⌚ Watch disconnected. Check that heart-rate broadcast is still on.', '⌚ Kello irti. Tarkista, että sykkeen lähetys on päällä.'), 'log-warn');
    }
  }

  async function connect() {
    const help = $('watchHelp');
    if (!supported()) {
      setStatus('off', '⬤ Bluetooth unavailable', '⬤ Bluetooth ei käytettävissä');
      if (help) help.open = true;
      log(t('⌚ This browser has no Web Bluetooth. Use Chrome or Edge on a computer or Android phone.', '⌚ Selaimessa ei ole Web Bluetoothia. Käytä Chromea tai Edgeä tietokoneella tai Android-puhelimella.'), 'log-warn');
      return;
    }
    try {
      setStatus('wait', '⟳ Choose your watch…', '⟳ Valitse kellosi…');
      const device = await root.navigator.bluetooth.requestDevice({
        filters: [{ services: [SVC.hr] }, { services: [SVC.plx] }, { services: [SVC.temp] }],
        optionalServices: [SVC.hr, SVC.plx, SVC.temp, SVC.battery],
      });
      if (state.device && state.device !== device) state.device.removeEventListener('gattserverdisconnected', onDisconnected);
      state.device = device;
      state.name = device.name || t('Unnamed watch', 'Nimetön kello');
      state.userClosed = false;
      device.addEventListener('gattserverdisconnected', onDisconnected);
      // Real data replaces simulated data: stop the simulator and clear its last values.
      if (typeof root.stopSimulator === 'function') root.stopSimulator();
      if (typeof root.resetLiveVitals === 'function') root.resetLiveVitals();
      state.hr = state.spo2 = state.temp = state.hrv = null; state.rr = [];
      setStatus('wait', '⟳ Connecting…', '⟳ Yhdistetään…');
      await setup();
    } catch (err) {
      const cancelled = err && err.name === 'NotFoundError';
      setStatus('off', '⬤ Watch disconnected', '⬤ Kello ei yhteydessä');
      if (cancelled) return;
      const noSvc = err && err.message === 'no-health-service';
      log(noSvc
        ? t('⌚ That device shares no heart-rate, SpO₂ or temperature data over Bluetooth.', '⌚ Laite ei jaa syke-, SpO₂- tai lämpötiladataa Bluetoothilla.')
        : '⌚ ' + t('Bluetooth error: ', 'Bluetooth-virhe: ') + (err && err.message ? err.message : String(err)), 'log-danger');
      if (state.device && state.device.gatt.connected) state.device.gatt.disconnect();
    }
  }

  function disconnect() {
    state.userClosed = true;
    if (state.device && state.device.gatt.connected) state.device.gatt.disconnect();
    state.connected = false;
    setDeviceChrome(false);
    setStatus('off', '⬤ Watch disconnected', '⬤ Kello ei yhteydessä');
    const l1 = $('archL1Status'); if (l1) l1.textContent = t('Simulated', 'Simuloitu');
    log(t('⌚ Watch disconnected.', '⌚ Kello irrotettu.'), 'log-warn');
    render();
  }

  function exportCsv() {
    if (!state.samples.length) return;
    const head = 'timestamp,heart_rate_bpm,rr_intervals_ms,hrv_rmssd_ms,spo2_pct,temp_c,skin_contact';
    const esc = v => (v == null ? '' : String(v));
    const rows = state.samples.map(s => [s.ts, s.hr, s.rr, s.hrv, s.spo2, s.temp, s.contact].map(esc).join(','));
    const blob = new Blob([head + '\n' + rows.join('\n') + '\n'], { type: 'text/csv' });
    const a = doc.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `healthband-${(state.name || 'watch').replace(/[^\w-]+/g, '_')}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
    doc.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  root.hbWatch = { connect, disconnect, exportCsv, supported, get connected() { return state.connected; }, _state: state, parsers };
  doc.addEventListener('DOMContentLoaded', () => {
    render();
    if (!supported()) {
      const note = $('watchSupport');
      if (note) { note.hidden = false; }
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
