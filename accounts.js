/* Savonia AI HealthBand: user accounts and per-user saved data.
 *
 * Talks directly to Supabase Auth (/auth/v1) and the Supabase REST API (/rest/v1) with fetch, so
 * the app keeps its no-build, no-dependency design. Passwords are hashed and checked by Supabase
 * Auth; every table is protected by Row Level Security (supabase/schema.sql), so each signed-in
 * user can only read and change their own rows. Without configuration, or without an account,
 * the app keeps working in guest mode with data saved only in this browser.
 */
(function (root) {
  'use strict';

  // ---------- pure helpers (unit-tested in tests/api/accounts.test.js) ----------

  /** Parse the URL fragment Supabase Auth appends after email links. */
  function parseAuthHash(hash) {
    const h = String(hash || '').replace(/^#/, '');
    if (!h) return null;
    const p = new URLSearchParams(h);
    if (p.get('error') || p.get('error_description')) {
      return { error: (p.get('error_description') || p.get('error') || '').replace(/\+/g, ' '), code: p.get('error_code') || '' };
    }
    if (!p.get('access_token') || !p.get('refresh_token')) return null;
    const expiresIn = parseInt(p.get('expires_in') || '3600', 10);
    return {
      access_token: p.get('access_token'),
      refresh_token: p.get('refresh_token'),
      expires_at: parseInt(p.get('expires_at') || '0', 10) || Math.floor(Date.now() / 1000) + expiresIn,
      type: p.get('type') || '',
    };
  }

  function validateEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
  }

  /** Returns null when acceptable, otherwise a short reason code. */
  function checkPassword(pw, email) {
    pw = String(pw || '');
    if (pw.length < 8) return 'short';
    if (pw.length > 72) return 'long'; // bcrypt limit used by Supabase Auth
    if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'mix';
    if (email && pw.toLowerCase() === String(email).toLowerCase()) return 'email';
    return null;
  }

  /** Map Supabase Auth error text to a stable code the UI can translate. */
  function authErrorCode(status, body) {
    const text = String((body && (body.error_code || body.code || body.msg || body.message || body.error_description || body.error)) || '').toLowerCase();
    if (status === 429 || text.includes('rate limit') || text.includes('over_email_send_rate_limit')) return 'rate';
    if (text.includes('invalid login') || text.includes('invalid_credentials') || text.includes('invalid grant')) return 'credentials';
    if (text.includes('not confirmed') || text.includes('email_not_confirmed')) return 'unconfirmed';
    if (text.includes('already registered') || text.includes('user_already_exists') || text.includes('already been registered')) return 'exists';
    if (text.includes('weak') || text.includes('password should')) return 'weak';
    if (text.includes('same_password') || text.includes('different from the old')) return 'same';
    if (text.includes('database error saving new user')) return 'consent';
    if (status === 0) return 'network';
    return 'unknown';
  }

  /** Turn wearable-ble.js samples into watch_readings rows. */
  function readingRows(samples, device) {
    return samples
      .filter(s => s && s.ts && (s.hr != null || s.spo2 != null || s.temp != null))
      .map(s => ({
        recorded_at: s.ts,
        device: device ? String(device).slice(0, 80) : null,
        heart_rate: s.hr != null ? Math.round(s.hr) : null,
        hrv_rmssd: s.hrv != null ? Math.round(s.hrv) : null,
        spo2: s.spo2 != null ? Math.round(s.spo2) : null,
        temp_c: s.temp != null ? Math.round(s.temp * 10) / 10 : null,
        rr_ms: Array.isArray(s.rrList) && s.rrList.length ? s.rrList.slice(0, 20).map(v => Math.max(0, Math.min(32767, Math.round(v)))) : null,
        skin_contact: typeof s.contact === 'boolean' ? s.contact : null,
      }));
  }

  /** Merge guest history into account history: newest first, no duplicates, capped. */
  function mergeHistory(cloud, local, cap) {
    const seen = new Set();
    const out = [];
    for (const item of [...(local || []), ...(cloud || [])]) {
      const k = JSON.stringify([item && item.time, item && item.symptoms, item && item.condition]);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
    return out.slice(0, cap || 100);
  }

  const helpers = { parseAuthHash, validateEmail, checkPassword, authErrorCode, readingRows, mergeHistory };
  if (typeof module !== 'undefined' && module.exports) { module.exports = helpers; return; }

  // ---------- browser module ----------
  const doc = root.document;
  const cfg = root.HB_CONFIG || {};
  const BASE = String(cfg.supabaseUrl || '').replace(/\/+$/, '');
  const KEY = String(cfg.supabaseKey || '');
  const configured = /^https:\/\/[\w.-]+$/.test(BASE) || /^http:\/\/127\.0\.0\.1:\d+$/.test(BASE);
  const enabled = configured && KEY.length > 20;
  const googleEnabled = enabled && cfg.google === true;
  const PRIVACY_URL = 'privacy.html', TERMS_URL = 'terms.html';
  const SESSION_KEY = 'hbSession';
  const OWNER_KEY = 'hbCacheOwner';

  // The app's language lives in a global `let lang` (not a window property).
  const curLang = () => { try { return typeof lang === 'string' ? lang : 'en'; } catch (_) { return 'en'; } }; // eslint-disable-line no-undef
  const locale = () => (curLang() === 'fi' ? 'fi-FI' : 'en-GB');
  const t = (en, fi) => (typeof root.tl === 'function' ? root.tl(en, fi) : en);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} },
    del(k) { try { localStorage.removeItem(k); } catch (_) {} },
  };

  let session = null;           // { access_token, refresh_token, expires_at, user }
  let profile = null;
  let refreshing = null;
  let refreshTimer = null;
  const pending = {};           // key -> value waiting to be saved
  const saveTimers = {};
  let readingQueue = [];
  let readingTimer = null;
  let syncState = 'idle';       // idle | saving | saved | offline
  let view = 'signin';
  let flash = null;             // { kind: 'ok'|'err', text }

  const ERR = {
    credentials: ['Wrong email or password.', 'Väärä sähköposti tai salasana.'],
    unconfirmed: ['Confirm your email first: open the link we sent you.', 'Vahvista ensin sähköpostisi avaamalla lähettämämme linkki.'],
    exists: ['An account with this email already exists. Sign in instead.', 'Tällä sähköpostilla on jo tili. Kirjaudu sisään.'],
    weak: ['Choose a stronger password.', 'Valitse vahvempi salasana.'],
    same: ['The new password must be different from the old one.', 'Uuden salasanan on oltava eri kuin vanha.'],
    rate: ['Too many attempts. Wait a minute and try again.', 'Liian monta yritystä. Odota hetki ja yritä uudelleen.'],
    consent: ['The account could not be created. Accept the health-data consent and try again.', 'Tiliä ei voitu luoda. Hyväksy terveystietojen suostumus ja yritä uudelleen.'],
    consentBox: ['Tick the box to agree, or choose not to and delete the account.', 'Hyväksy rastittamalla ruutu tai valitse, ettet hyväksy, ja poista tili.'],
    network: ['No connection to the account service. Check your internet connection.', 'Ei yhteyttä tilipalveluun. Tarkista internetyhteys.'],
    unknown: ['Something went wrong. Try again.', 'Jokin meni vikaan. Yritä uudelleen.'],
    short: ['Use at least 8 characters.', 'Käytä vähintään 8 merkkiä.'],
    long: ['Use at most 72 characters.', 'Käytä enintään 72 merkkiä.'],
    mix: ['Use both letters and numbers.', 'Käytä sekä kirjaimia että numeroita.'],
    email: ["Don't use your email address as the password.", 'Älä käytä sähköpostiosoitetta salasanana.'],
  };
  const errText = code => t(...(ERR[code] || ERR.unknown));

  class ApiError extends Error {
    constructor(status, body) { super(authErrorCode(status, body)); this.status = status; this.body = body; }
  }

  // ---------- session ----------
  function saveSession(s) {
    session = s;
    if (s) store.set(SESSION_KEY, JSON.stringify(s)); else store.del(SESSION_KEY);
    scheduleRefresh();
  }
  function loadSession() {
    try { session = JSON.parse(store.get(SESSION_KEY) || 'null'); } catch (_) { session = null; }
    if (session && (!session.access_token || !session.refresh_token || !session.user)) session = null;
  }
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    if (!session) return;
    const ms = Math.max(5000, session.expires_at * 1000 - Date.now() - 60000);
    refreshTimer = setTimeout(() => refresh().catch(() => {}), Math.min(ms, 2 ** 31 - 1));
  }
  function fromTokenResponse(j) {
    return {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
      user: j.user ? { id: j.user.id, email: j.user.email, user_metadata: j.user.user_metadata || {}, app_metadata: j.user.app_metadata || {} } : (session && session.user),
    };
  }
  async function refresh() {
    if (!session) throw new ApiError(401, { msg: 'no session' });
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const j = await raw('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: session.refresh_token }, auth: false });
        saveSession(fromTokenResponse(j));
      } catch (e) {
        if (e.status === 400 || e.status === 401 || e.status === 403) localSignOut(t('Your session ended. Sign in again.', 'Istunto päättyi. Kirjaudu uudelleen.'));
        throw e;
      } finally { refreshing = null; }
    })();
    return refreshing;
  }

  // ---------- HTTP ----------
  async function raw(path, { method = 'GET', body, auth = true, headers = {}, keepalive = false } = {}) {
    const h = { apikey: KEY, Accept: 'application/json', ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (auth && session) h.Authorization = 'Bearer ' + session.access_token;
    let res;
    try {
      res = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), keepalive, credentials: 'omit' });
    } catch (_) { throw new ApiError(0, { msg: 'network' }); }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = { msg: text }; }
    if (!res.ok) throw new ApiError(res.status, json);
    if (headers.Prefer && headers.Prefer.includes('count=exact')) return { json, range: res.headers.get('Content-Range') };
    return json;
  }
  /** Authenticated request with automatic token refresh and one retry on 401. */
  async function api(path, opts = {}) {
    if (!session) throw new ApiError(401, { msg: 'not signed in' });
    if (session.expires_at * 1000 - Date.now() < 60000) await refresh();
    try { return await raw(path, opts); } catch (e) {
      if (e.status !== 401) throw e;
      await refresh();
      return raw(path, opts);
    }
  }

  // ---------- auth actions ----------
  const redirectTo = () => root.location.origin + root.location.pathname;

  async function signUp(email, password, name, consent) {
    const body = { email: email.trim(), password, data: { display_name: (name || '').trim().slice(0, 80), health_data_consent: consent ? 'true' : 'false', locale: curLang() } };
    const j = await raw('/auth/v1/signup?redirect_to=' + encodeURIComponent(redirectTo()), { method: 'POST', body, auth: false });
    if (j && j.access_token) { saveSession(fromTokenResponse(j)); await afterSignIn(true); return 'signed-in'; }
    // Supabase answers a repeated sign-up of an existing address with a user that has no identities.
    if (j && j.identities && j.identities.length === 0) throw new ApiError(400, { msg: 'User already registered' });
    return 'confirm-email';
  }

  async function signIn(email, password) {
    const j = await raw('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: email.trim(), password }, auth: false });
    saveSession(fromTokenResponse(j));
    await afterSignIn(true);
  }

  /** Google sign-in: Supabase Auth sends the user to Google and back with tokens in the URL fragment. */
  function signInWithGoogle() {
    store.set('hbAuthPending', 'google');
    root.location.assign(BASE + '/auth/v1/authorize?provider=google&redirect_to=' + encodeURIComponent(redirectTo()));
  }

  async function sendReset(email) {
    await raw('/auth/v1/recover?redirect_to=' + encodeURIComponent(redirectTo()), { method: 'POST', body: { email: email.trim() }, auth: false });
  }

  async function setPassword(password) {
    await api('/auth/v1/user', { method: 'PUT', body: { password } });
  }

  async function resendConfirmation(email) {
    await raw('/auth/v1/resend', { method: 'POST', body: { type: 'signup', email: email.trim(), options: { email_redirect_to: redirectTo() } }, auth: false });
  }

  function clearDeviceCopy() {
    if (root.hbAppData) root.hbAppData.clear();
    store.del(OWNER_KEY);
  }

  function localSignOut(message) {
    Object.keys(saveTimers).forEach(k => clearTimeout(saveTimers[k]));
    Object.keys(pending).forEach(k => delete pending[k]);
    clearTimeout(readingTimer); readingQueue = [];
    saveSession(null);
    profile = null;
    clearDeviceCopy();
    view = 'signin';
    flash = message ? { kind: 'err', text: message } : null;
    updateButton();
    renderDialog();
  }

  async function signOut() {
    await flushAll().catch(() => {});
    try { await raw('/auth/v1/logout?scope=local', { method: 'POST', auth: true }); } catch (_) { /* token may already be invalid */ }
    localSignOut(null);
    toast(t('Signed out. Health data was removed from this device.', 'Kirjauduttu ulos. Terveystiedot poistettiin tältä laitteelta.'));
  }

  async function deleteAccount() {
    await api('/rest/v1/rpc/delete_my_account', { method: 'POST', body: {} });
    localSignOut(null);
    toast(t('Your account and all its data were deleted.', 'Tilisi ja kaikki sen tiedot poistettiin.'));
  }

  // ---------- data sync ----------
  async function pull() {
    const [rows, prof] = await Promise.all([
      api('/rest/v1/user_data?select=key,value,updated_at'),
      api('/rest/v1/profiles?select=display_name,health_data_consent_at,created_at'),
    ]);
    profile = (prof && prof[0]) || null;
    const out = {};
    (rows || []).forEach(r => { out[r.key] = r.value; });
    return out;
  }

  /** Called after any sign-in. On the first sign-in on a device with guest data, ask before importing it. */
  const consented = () => !!(profile && profile.health_data_consent_at);
  let pendingInteractive = false;

  async function giveConsent() {
    await api('/rest/v1/rpc/give_health_data_consent', { method: 'POST', body: {} });
    await afterSignIn(pendingInteractive);
  }

  async function afterSignIn(interactive) {
    const owner = store.get(OWNER_KEY);
    const local = root.hbAppData ? root.hbAppData.get() : { history: [], reminders: [], prefs: {} };
    const cloud = await pull();
    const guestData = !owner && ((local.history || []).length || (local.reminders || []).length);
    if (owner && owner !== session.user.id) clearDeviceCopy(); // another account's cache: never mix
    if (!consented()) {             // Google sign-up: ask before anything is stored
      pendingInteractive = interactive;
      view = 'consent';
      updateButton(); renderDialog();
      return;
    }
    if (guestData && interactive) {
      importOffer = { local, cloud };
      view = 'import';
    } else {
      applyCloud(cloud, local, false);
      view = 'account';
    }
    store.set(OWNER_KEY, session.user.id);
    updateButton();
    renderDialog();
  }
  let importOffer = null;

  function applyCloud(cloud, local, merge) {
    const data = {
      history: merge ? mergeHistory(cloud.history, local.history, 100) : (cloud.history || []),
      reminders: merge ? [...(cloud.reminders || []), ...(local.reminders || [])] : (cloud.reminders || []),
      prefs: cloud.prefs || local.prefs || {},
    };
    if (root.hbAppData) root.hbAppData.apply(data);
    if (merge) { save('history', data.history, true); save('reminders', data.reminders, true); }
    if (!cloud.prefs && local.prefs) save('prefs', local.prefs, true);
  }

  function setSync(state) {
    syncState = state;
    const el = doc.getElementById('acctSync');
    if (el) el.textContent = syncLabel();
    const dot = doc.getElementById('acctBtn');
    if (dot) dot.dataset.sync = state;
  }
  function syncLabel() {
    return { idle: '', saving: t('Saving…', 'Tallennetaan…'), saved: t('All changes saved to your account', 'Kaikki muutokset tallennettu tiliisi'), offline: t('Offline: changes will be saved when the connection returns', 'Ei yhteyttä: muutokset tallennetaan, kun yhteys palaa') }[syncState] || '';
  }

  /** Queue a value for saving; writes are debounced and retried. */
  function save(key, value, immediate) {
    if (!session || !consented() || !['history', 'reminders', 'prefs'].includes(key)) return;
    pending[key] = value;
    clearTimeout(saveTimers[key]);
    saveTimers[key] = setTimeout(() => flush(key), immediate ? 0 : 1200);
    setSync('saving');
  }
  async function flush(key, keepalive) {
    if (!(key in pending) || !session) return;
    const value = pending[key];
    try {
      await api('/rest/v1/user_data?on_conflict=user_id,key', {
        method: 'POST', keepalive,
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: [{ user_id: session.user.id, key, value }],
      });
      if (pending[key] === value) delete pending[key];
      setSync(Object.keys(pending).length ? 'saving' : 'saved');
    } catch (e) {
      if (e.status === 401 || !session) return;
      setSync('offline');
      clearTimeout(saveTimers[key]);
      saveTimers[key] = setTimeout(() => flush(key), 15000);
    }
  }
  async function flushAll(keepalive) {
    await Promise.all(Object.keys(pending).map(k => flush(k, keepalive)));
    await flushReadings(keepalive);
  }

  /** Smartwatch samples (from wearable-ble.js) are uploaded in small batches. */
  function queueReading(sample, device) {
    if (!session || !consented()) return;
    readingQueue.push(...readingRows([sample], device));
    if (readingQueue.length > 20000) readingQueue.splice(0, readingQueue.length - 20000);
    if (readingQueue.length >= 30) flushReadings();
    else if (!readingTimer) readingTimer = setTimeout(() => flushReadings(), 15000);
  }
  async function flushReadings(keepalive) {
    clearTimeout(readingTimer); readingTimer = null;
    if (!session || !readingQueue.length) return;
    const batch = readingQueue.splice(0, 500);
    try {
      await api('/rest/v1/watch_readings?on_conflict=user_id,recorded_at', {
        method: 'POST', keepalive,
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: batch.map(r => ({ ...r, user_id: session.user.id })),
      });
      setSync(Object.keys(pending).length ? 'saving' : 'saved');
      if (readingQueue.length) flushReadings();
    } catch (e) {
      readingQueue.unshift(...batch);
      if (e.status === 401 || !session) return;
      setSync('offline');
      readingTimer = setTimeout(() => flushReadings(), 30000);
    }
  }

  async function readingStats() {
    const r = await api('/rest/v1/watch_readings?select=recorded_at,device&order=recorded_at.desc&limit=1', { headers: { Prefer: 'count=exact' } });
    const total = r.range ? parseInt(r.range.split('/')[1], 10) || 0 : (r.json || []).length;
    return { total, last: r.json && r.json[0] };
  }

  async function allReadings() {
    const out = [];
    for (let from = 0; ; from += 1000) {
      const page = await api(`/rest/v1/watch_readings?select=recorded_at,device,heart_rate,hrv_rmssd,spo2,temp_c,rr_ms,skin_contact&order=recorded_at.asc&offset=${from}&limit=1000`);
      out.push(...page);
      if (page.length < 1000 || out.length >= 500000) break;
    }
    return out;
  }

  function download(name, type, text) {
    const a = doc.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    doc.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** GDPR Art. 15/20: everything stored for this account in one JSON file. */
  async function exportAll() {
    await flushAll();
    const [cloud, readings] = await Promise.all([pull(), allReadings()]);
    const payload = {
      export_info: { generated_at: new Date().toISOString(), app: 'Savonia AI HealthBand', data_location: 'Your HealthBand account (Supabase, EU region)', your_rights: 'Access (Art. 15), erasure (Art. 17), portability (Art. 20)' },
      account: { email: session.user.email, display_name: profile && profile.display_name, created_at: profile && profile.created_at, health_data_consent_at: profile && profile.health_data_consent_at },
      health_history: cloud.history || [], reminders: cloud.reminders || [], preferences: cloud.prefs || {},
      smartwatch_readings: readings,
    };
    download(`healthband-account-${new Date().toISOString().slice(0, 10)}.json`, 'application/json', JSON.stringify(payload, null, 2));
  }

  async function exportReadingsCsv() {
    await flushReadings();
    const rows = await allReadings();
    const head = 'timestamp,device,heart_rate_bpm,hrv_rmssd_ms,spo2_pct,temp_c,rr_intervals_ms,skin_contact';
    const csvCell = v => { const s = v == null ? '' : Array.isArray(v) ? v.join(' ') : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = rows.map(r => [r.recorded_at, r.device, r.heart_rate, r.hrv_rmssd, r.spo2, r.temp_c, r.rr_ms, r.skin_contact].map(csvCell).join(','));
    download(`healthband-watch-readings-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv', head + '\n' + lines.join('\n') + '\n');
  }

  async function updateName(name) {
    await api('/rest/v1/profiles?id=eq.' + encodeURIComponent(session.user.id), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { display_name: name.trim().slice(0, 80) || null } });
    if (profile) profile.display_name = name.trim().slice(0, 80) || null;
    updateButton();
  }

  // ---------- UI ----------
  function displayName() {
    return (profile && profile.display_name) || (session && session.user.user_metadata && session.user.user_metadata.display_name) || (session && session.user.email) || '';
  }
  function initials() {
    const n = displayName().replace(/@.*/, '').trim();
    const parts = n.split(/[\s._-]+/).filter(Boolean);
    return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }
  function updateButton() {
    const b = doc.getElementById('acctBtn');
    if (!b) return;
    if (session) {
      b.innerHTML = `<span class="acct-avatar" aria-hidden="true">${esc(initials())}</span><span class="acct-label">${esc(displayName().replace(/@.*/, ''))}</span>`;
      b.setAttribute('aria-label', t('Your account', 'Tilisi') + ': ' + displayName());
      b.classList.add('signed-in');
    } else {
      b.innerHTML = `<span class="acct-avatar" aria-hidden="true">👤</span><span class="acct-label">${esc(t('Sign in', 'Kirjaudu'))}</span>`;
      b.setAttribute('aria-label', t('Sign in or create an account', 'Kirjaudu tai luo tili'));
      b.classList.remove('signed-in');
    }
  }

  function toast(text) {
    if (typeof root.showAlert === 'function') root.showAlert(text, 'success');
  }

  function field(id, label, type, attrs) {
    return `<label class="acct-field" for="${id}"><span>${esc(label)}</span><input id="${id}" type="${type}" ${attrs || ''}></label>`;
  }
  function flashHtml() {
    if (!flash) return '';
    return `<p class="acct-flash ${flash.kind}" role="${flash.kind === 'err' ? 'alert' : 'status'}">${esc(flash.text)}</p>`;
  }

  /** Show or replace the message at the top of the dialog without rebuilding the form (keeps typed input). */
  function showFlash(kind, text) {
    flash = { kind, text };
    const box = doc.getElementById('acctBody');
    if (!box) return;
    let el = box.querySelector('.acct-flash');
    if (!el) { el = doc.createElement('p'); box.prepend(el); }
    el.className = 'acct-flash ' + kind;
    el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    el.textContent = text;
  }

  function renderDialog() {
    const box = doc.getElementById('acctBody');
    if (!box) return;
    const title = doc.getElementById('acctTitle');
    let html = '';
    const setTitle = s => { if (title) title.textContent = s; };

    if (!enabled) {
      setTitle(t('Accounts', 'Tilit'));
      html = `<p>${esc(t('Accounts are not set up on this server yet. You can keep using HealthBand as a guest; your data stays in this browser.', 'Tilejä ei ole vielä otettu käyttöön tällä palvelimella. Voit käyttää HealthBandia vieraana; tietosi pysyvät tässä selaimessa.'))}</p>`;
    } else if (view === 'signin' && !session) {
      setTitle(t('Sign in', 'Kirjaudu sisään'));
      html = `${flashHtml()}${googleEnabled ? `<button type="button" class="acct-google" data-act="google"><svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg><span>${esc(t('Continue with Google', 'Jatka Googlella'))}</span></button>
      <div class="acct-or"><span>${esc(t('or', 'tai'))}</span></div>` : ''}<form id="acctForm" data-action="signin" novalidate>
        ${field('acctEmail', t('Email', 'Sähköposti'), 'email', 'autocomplete="email" required')}
        ${field('acctPassword', t('Password', 'Salasana'), 'password', 'autocomplete="current-password" required')}
        <button class="acct-primary" type="submit">${esc(t('Sign in', 'Kirjaudu sisään'))}</button>
      </form>
      <div class="acct-links"><button type="button" data-view="forgot">${esc(t('Forgot password?', 'Unohditko salasanan?'))}</button>
      <button type="button" data-view="signup">${esc(t('Create an account', 'Luo tili'))}</button></div>
      <p class="acct-note">${esc(t('No account? You can keep using HealthBand as a guest; guest data stays only in this browser.', 'Ei tiliä? Voit jatkaa vieraana; vierastiedot pysyvät vain tässä selaimessa.'))}</p><p class="acct-note">${esc(t('By continuing you accept the', 'Jatkamalla hyväksyt'))} <a href="${TERMS_URL}" target="_blank" rel="noopener">${esc(t('Terms of use', 'käyttöehdot'))}</a> ${esc(t('and the', 'ja'))} <a href="${PRIVACY_URL}" target="_blank" rel="noopener">${esc(t('Privacy policy', 'tietosuojaselosteen'))}</a>.</p>`;
    } else if (view === 'signup' && !session) {
      setTitle(t('Create your account', 'Luo tili'));
      html = `${flashHtml()}${googleEnabled ? `<button type="button" class="acct-google" data-act="google"><svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg><span>${esc(t('Continue with Google', 'Jatka Googlella'))}</span></button>
      <div class="acct-or"><span>${esc(t('or', 'tai'))}</span></div>` : ''}<form id="acctForm" data-action="signup" novalidate>
        ${field('acctName', t('Name (optional)', 'Nimi (valinnainen)'), 'text', 'autocomplete="name" maxlength="80"')}
        ${field('acctEmail', t('Email', 'Sähköposti'), 'email', 'autocomplete="email" required')}
        ${field('acctPassword', t('Password (8+ characters, letters and numbers)', 'Salasana (8+ merkkiä, kirjaimia ja numeroita)'), 'password', 'autocomplete="new-password" minlength="8" maxlength="72" required')}
        <label class="acct-check"><input id="acctConsent" type="checkbox" required>
          <span>${esc(t('I agree that HealthBand stores the health information I enter or record (symptom checks, reminders, smartwatch readings) in my account so I can use it on any device. I can download or delete it at any time.', 'Hyväksyn, että HealthBand tallentaa syöttämäni tai tallentamani terveystiedot (oiretarkistukset, muistutukset, älykellolukemat) tililleni, jotta voin käyttää niitä millä tahansa laitteella. Voin ladata tai poistaa ne milloin tahansa.'))} <a href="${PRIVACY_URL}" target="_blank" rel="noopener">${esc(t('Privacy policy', 'Tietosuojaseloste'))}</a> · <a href="${TERMS_URL}" target="_blank" rel="noopener">${esc(t('Terms', 'Käyttöehdot'))}</a></span></label>
        <button class="acct-primary" type="submit">${esc(t('Create account', 'Luo tili'))}</button>
      </form>
      <div class="acct-links"><button type="button" data-view="signin">${esc(t('I already have an account', 'Minulla on jo tili'))}</button></div>
      <p class="acct-note">${esc(t('Data is stored in the EU and protected so that only you can read it. HealthBand is a student project, not a medical service.', 'Tiedot säilytetään EU:ssa ja suojataan niin, että vain sinä voit lukea ne. HealthBand on opiskelijaprojekti, ei lääketieteellinen palvelu.'))}</p>`;
    } else if (view === 'checkEmail') {
      setTitle(t('Check your email', 'Tarkista sähköpostisi'));
      html = `${flashHtml()}<p>${esc(t('We sent a confirmation link to', 'Lähetimme vahvistuslinkin osoitteeseen'))} <strong>${esc(pendingEmail)}</strong>. ${esc(t('Open it on this device to finish creating your account.', 'Avaa se tällä laitteella viimeistelläksesi tilin luomisen.'))}</p>
        <div class="acct-links"><button type="button" data-act="resend">${esc(t('Send the link again', 'Lähetä linkki uudelleen'))}</button><button type="button" data-view="signin">${esc(t('Back to sign in', 'Takaisin kirjautumiseen'))}</button></div>`;
    } else if (view === 'forgot' && !session) {
      setTitle(t('Reset your password', 'Palauta salasana'));
      html = `${flashHtml()}<form id="acctForm" data-action="forgot" novalidate>
        ${field('acctEmail', t('Email', 'Sähköposti'), 'email', 'autocomplete="email" required')}
        <button class="acct-primary" type="submit">${esc(t('Send reset link', 'Lähetä palautuslinkki'))}</button></form>
        <div class="acct-links"><button type="button" data-view="signin">${esc(t('Back to sign in', 'Takaisin kirjautumiseen'))}</button></div>`;
    } else if (view === 'reset' && session) {
      setTitle(t('Choose a new password', 'Valitse uusi salasana'));
      html = `${flashHtml()}<form id="acctForm" data-action="reset" novalidate>
        ${field('acctPassword', t('New password', 'Uusi salasana'), 'password', 'autocomplete="new-password" minlength="8" maxlength="72" required')}
        <button class="acct-primary" type="submit">${esc(t('Save new password', 'Tallenna uusi salasana'))}</button></form>`;
    } else if (view === 'consent' && session) {
      setTitle(t('One more step', 'Vielä yksi vaihe'));
      html = `${flashHtml()}<p>${esc(t('Signed in as', 'Kirjautunut:'))} <strong>${esc(session.user.email)}</strong>.</p>
        <form id="acctForm" data-action="consent" novalidate>
          <label class="acct-check"><input id="acctConsent" type="checkbox" required>
          <span>${esc(t('I agree that HealthBand stores the health information I enter or record (symptom checks, reminders, smartwatch readings) in my account so I can use it on any device. I can download or delete it at any time.', 'Hyväksyn, että HealthBand tallentaa syöttämäni tai tallentamani terveystiedot (oiretarkistukset, muistutukset, älykellolukemat) tililleni, jotta voin käyttää niitä millä tahansa laitteella. Voin ladata tai poistaa ne milloin tahansa.'))} <a href="${PRIVACY_URL}" target="_blank" rel="noopener">${esc(t('Privacy policy', 'Tietosuojaseloste'))}</a> · <a href="${TERMS_URL}" target="_blank" rel="noopener">${esc(t('Terms', 'Käyttöehdot'))}</a></span></label>
          <button class="acct-primary" type="submit">${esc(t('Agree and continue', 'Hyväksy ja jatka'))}</button>
        </form>
        <div class="acct-links"><button type="button" data-act="consent-no">${esc(t("I don't agree: delete this account", 'En hyväksy: poista tämä tili'))}</button></div>
        <p class="acct-note">${esc(t('Nothing is saved to your account until you agree.', 'Tilillesi ei tallenneta mitään ennen hyväksyntää.'))}</p>`;
    } else if (view === 'import' && session && importOffer) {
      setTitle(t('Add this device\'s data?', 'Lisätäänkö laitteen tiedot?'));
      const h = (importOffer.local.history || []).length, r = (importOffer.local.reminders || []).length;
      html = `<p>${esc(t(`This browser has ${h} health check(s) and ${r} reminder(s) saved without an account.`, `Tähän selaimeen on tallennettu ilman tiliä ${h} terveystarkistusta ja ${r} muistutusta.`))}</p>
        <p>${esc(t('Add them to your account? Only do this if they are yours.', 'Lisätäänkö ne tiliisi? Tee näin vain, jos ne ovat sinun.'))}</p>
        <div class="acct-row"><button class="acct-primary" type="button" data-act="import-yes">${esc(t('Add to my account', 'Lisää tiliini'))}</button>
        <button class="acct-secondary" type="button" data-act="import-no">${esc(t('Don\'t add (remove from this browser)', 'Älä lisää (poista selaimesta)'))}</button></div>`;
    } else if (session) {
      setTitle(t('Your account', 'Tilisi'));
      const app = root.hbAppData ? root.hbAppData.get() : { history: [], reminders: [] };
      html = `${flashHtml()}<div class="acct-head"><span class="acct-avatar big">${esc(initials())}</span><div><strong>${esc(displayName())}</strong><br><span class="acct-muted">${esc(session.user.email)}</span></div></div>
        <p class="acct-sync" id="acctSync" aria-live="polite">${esc(syncLabel())}</p>
        <dl class="acct-stats">
          <div><dt>${esc(t('Health checks', 'Terveystarkistukset'))}</dt><dd>${(app.history || []).length}</dd></div>
          <div><dt>${esc(t('Reminders', 'Muistutukset'))}</dt><dd>${(app.reminders || []).length}</dd></div>
          <div><dt>${esc(t('Smartwatch readings', 'Älykellolukemat'))}</dt><dd id="acctReadings">…</dd></div>
          <div><dt>${esc(t('Member since', 'Jäsen alkaen'))}</dt><dd>${profile && profile.created_at ? esc(new Date(profile.created_at).toLocaleDateString(locale())) : '—'}</dd></div>
        </dl>
        <details class="acct-section" id="acctMyData"><summary>${esc(t('My saved data', 'Tallennetut tietoni'))}</summary>
          <h3 class="acct-h3">${esc(t('Recent health checks', 'Viimeisimmät terveystarkistukset'))}</h3>
          ${(app.history || []).length ? `<ul class="acct-list">${(app.history || []).slice(0, 8).map(h => `<li><span>${esc(h.time || '')}</span><span class="acct-sev ${esc(h.severity || '')}">${esc(h.severityLabel || h.severity || '')}</span><span class="acct-muted">${esc((h.result && h.result.conditions && h.result.conditions[0] && h.result.conditions[0].name) || h.symptoms || '')}</span></li>`).join('')}</ul>` : `<p class="acct-muted">${esc(t('No health checks yet.', 'Ei vielä terveystarkistuksia.'))}</p>`}
          <button type="button" class="acct-secondary" data-act="open-history">${esc(t('Open full history', 'Avaa koko historia'))}</button>
          <h3 class="acct-h3">${esc(t('Medication reminders', 'Lääkemuistutukset'))}</h3>
          ${(app.reminders || []).length ? `<ul class="acct-list">${(app.reminders || []).slice(0, 8).map(r => `<li><span>${esc(r.time || '')}</span><span>${esc(r.med || r.name || '')}</span><span class="acct-muted">${esc(r.dose || r.freq || '')}</span></li>`).join('')}</ul>` : `<p class="acct-muted">${esc(t('No reminders yet.', 'Ei vielä muistutuksia.'))}</p>`}
          <h3 class="acct-h3">${esc(t('Smartwatch history (last 30 days)', 'Älykellohistoria (30 päivää)'))}</h3>
          <div id="acctDaily" class="acct-muted">…</div>
        </details>
        <details class="acct-section"><summary>${esc(t('Profile and password', 'Profiili ja salasana'))}</summary>
          <form id="acctNameForm" data-action="name">${field('acctName', t('Name', 'Nimi'), 'text', `maxlength="80" value="${esc((profile && profile.display_name) || '')}"`)}<button class="acct-secondary" type="submit">${esc(t('Save name', 'Tallenna nimi'))}</button></form>
          ${isGoogleOnly() ? `<p class="acct-note">${esc(t('You sign in with Google, so your password is managed by Google.', 'Kirjaudut Googlella, joten salasanaasi hallinnoi Google.'))}</p>` : ''}<form id="acctPwForm" data-action="reset" novalidate ${isGoogleOnly() ? 'hidden' : ''}>${field('acctPassword', t('New password', 'Uusi salasana'), 'password', 'autocomplete="new-password" minlength="8" maxlength="72"')}<button class="acct-secondary" type="submit">${esc(t('Change password', 'Vaihda salasana'))}</button></form>
        </details>
        <details class="acct-section"><summary>${esc(t('Your data', 'Tietosi'))}</summary>
          <div class="acct-row"><button class="acct-secondary" type="button" data-act="export">${esc(t('Download all my data (JSON)', 'Lataa kaikki tietoni (JSON)'))}</button>
          <button class="acct-secondary" type="button" data-act="csv">${esc(t('Download smartwatch readings (CSV)', 'Lataa älykellolukemat (CSV)'))}</button></div>
          <p class="acct-note">${esc(t('Stored in your HealthBand account in the EU (Supabase). Protected by row-level security: no other user can read it.', 'Tallennettu HealthBand-tilillesi EU:ssa (Supabase). Rivitason suojaus: kukaan muu käyttäjä ei voi lukea tietoja.'))}</p>
        </details>
        <details class="acct-section" id="acctDeleteSection"><summary>${esc(t('Delete account', 'Poista tili'))}</summary>
          <p>${esc(t('This permanently deletes your account, health history, reminders and smartwatch readings. It cannot be undone.', 'Tämä poistaa pysyvästi tilisi, terveyshistoriasi, muistutuksesi ja älykellolukemasi. Toimintoa ei voi perua.'))}</p>
          <form id="acctDelForm" data-action="delete">${field('acctDelConfirm', t('Type your email to confirm', 'Vahvista kirjoittamalla sähköpostisi'), 'email', 'autocomplete="off"')}<button class="acct-danger" type="submit">${esc(t('Delete my account permanently', 'Poista tilini pysyvästi'))}</button></form>
        </details>
        <div class="acct-row end"><span class="acct-legal"><a href="${PRIVACY_URL}" target="_blank" rel="noopener">${esc(t('Privacy', 'Tietosuoja'))}</a> · <a href="${TERMS_URL}" target="_blank" rel="noopener">${esc(t('Terms', 'Ehdot'))}</a></span><button class="acct-secondary" type="button" data-act="signout">${esc(t('Sign out', 'Kirjaudu ulos'))}</button></div>`;
      setTimeout(loadDaily, 0); // after the dialog HTML is in the page
      readingStats().then(s => {
        const el = doc.getElementById('acctReadings');
        if (el) el.textContent = s.total + (s.last ? ' · ' + t('last', 'viimeisin') + ' ' + new Date(s.last.recorded_at).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '');
      }).catch(() => { const el = doc.getElementById('acctReadings'); if (el) el.textContent = '—'; });
    }
    box.innerHTML = html;
    const first = box.querySelector('input:not([type=checkbox])');
    const dlg = doc.getElementById('acctDlg');
    if (first && dlg && dlg.open && !box.contains(doc.activeElement)) first.focus();
  }
  let pendingEmail = '';

  function isGoogleOnly() {
    const a = session && session.user.app_metadata;
    return !!(a && a.provider === 'google' && !(a.providers || []).includes('email'));
  }

  async function loadDaily() {
    const el = doc.getElementById('acctDaily');
    if (!el) return;
    try {
      const tz = (Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';
      const rows = await api('/rest/v1/rpc/my_daily_readings', { method: 'POST', body: { p_days: 30, p_tz: tz } });
      if (!rows || !rows.length) { el.textContent = t('No smartwatch readings yet. Connect a watch on the Device page.', 'Ei vielä älykellolukemia. Yhdistä kello Laite-sivulla.'); return; }
      const d = s => new Date(s + 'T12:00:00').toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'numeric' });
      const v = x => (x == null ? '—' : esc(x));
      el.classList.remove('acct-muted');
      el.innerHTML = `<div class="acct-table-wrap"><table class="acct-table"><thead><tr><th>${esc(t('Day', 'Päivä'))}</th><th>${esc(t('Avg HR', 'Syke ka.'))}</th><th>${esc(t('Min–max', 'Min–max'))}</th><th>HRV</th><th>SpO₂</th><th>${esc(t('Samples', 'Näytteet'))}</th></tr></thead><tbody>${rows.map(r => `<tr><td>${esc(d(r.day))}</td><td>${v(r.avg_hr)}</td><td>${v(r.min_hr)}–${v(r.max_hr)}</td><td>${v(r.avg_hrv)}</td><td>${r.avg_spo2 == null ? '—' : esc(r.avg_spo2) + '%'}</td><td>${esc(r.readings)}</td></tr>`).join('')}</tbody></table></div>`;
    } catch (_) { el.textContent = '—'; }
  }

  function busy(form, on) {
    form.querySelectorAll('button,input').forEach(el => { el.disabled = on; });
    const b = form.querySelector('button[type=submit]');
    if (b) b.setAttribute('aria-busy', String(on));
  }

  async function onSubmit(e) {
    const form = e.target.closest('form');
    if (!form || !form.dataset.action) return;
    e.preventDefault();
    const val = id => (form.querySelector('#' + id) || {}).value || '';
    const action = form.dataset.action;
    flash = null;
    const fail = code => showFlash('err', errText(code));
    if (['signin', 'signup', 'forgot'].includes(action) && !validateEmail(val('acctEmail'))) {
      showFlash('err', t('Enter a valid email address.', 'Anna kelvollinen sähköpostiosoite.'));
      return;
    }
    if (action === 'signup') {
      const pw = checkPassword(val('acctPassword'), val('acctEmail'));
      if (pw) return fail(pw);
      if (!form.querySelector('#acctConsent').checked) return fail('consent');
    }
    if (action === 'reset') { const pw = checkPassword(val('acctPassword'), session && session.user.email); if (pw) return fail(pw); }
    if (action === 'delete' && val('acctDelConfirm').trim().toLowerCase() !== String(session.user.email).toLowerCase()) {
      showFlash('err', t('The email does not match your account.', 'Sähköposti ei vastaa tiliäsi.')); return;
    }
    busy(form, true);
    try {
      if (action === 'signin') await signIn(val('acctEmail'), val('acctPassword'));
      else if (action === 'consent') {
        if (!form.querySelector('#acctConsent').checked) { busy(form, false); return fail('consentBox'); }
        await giveConsent();
      } else if (action === 'signup') {
        pendingEmail = val('acctEmail').trim();
        const r = await signUp(pendingEmail, val('acctPassword'), val('acctName'), true);
        if (r === 'confirm-email') { view = 'checkEmail'; renderDialog(); }
      } else if (action === 'forgot') {
        await sendReset(val('acctEmail'));
        flash = { kind: 'ok', text: t('If an account exists for that address, a reset link is on its way.', 'Jos osoitteelle on tili, palautuslinkki on matkalla.') };
        view = 'signin'; renderDialog();
      } else if (action === 'reset') {
        await setPassword(val('acctPassword'));
        flash = { kind: 'ok', text: t('Password changed.', 'Salasana vaihdettu.') };
        view = 'account'; renderDialog();
      } else if (action === 'name') {
        await updateName(val('acctName'));
        busy(form, false); updateButton();
        showFlash('ok', t('Name saved.', 'Nimi tallennettu.'));
      } else if (action === 'delete') {
        await deleteAccount(); close();
      }
    } catch (err) {
      busy(form, false);
      fail(err instanceof ApiError ? err.message : 'unknown');
      const pw = form.querySelector('input[type=password]');
      if (pw && err instanceof ApiError && err.message === 'credentials') { pw.value = ''; pw.focus(); }
    }
  }

  async function onClick(e) {
    const v = e.target.closest('[data-view]');
    if (v) { view = v.dataset.view; flash = null; renderDialog(); return; }
    const a = e.target.closest('[data-act]');
    if (!a) return;
    a.disabled = true;
    try {
      if (a.dataset.act === 'signout') { await signOut(); close(); }
      else if (a.dataset.act === 'google') { signInWithGoogle(); return; }
      else if (a.dataset.act === 'consent-no') { await deleteAccount(); close(); }
      else if (a.dataset.act === 'open-history') { close(); if (typeof root.switchTab === 'function') root.switchTab('checker'); const hc = doc.getElementById('histCard'); if (hc) setTimeout(() => hc.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150); }
      else if (a.dataset.act === 'export') await exportAll();
      else if (a.dataset.act === 'csv') await exportReadingsCsv();
      else if (a.dataset.act === 'resend') { await resendConfirmation(pendingEmail); showFlash('ok', t('Link sent again.', 'Linkki lähetetty uudelleen.')); }
      else if (a.dataset.act === 'import-yes' || a.dataset.act === 'import-no') {
        const merge = a.dataset.act === 'import-yes';
        if (!merge) clearDeviceCopy();
        applyCloud(importOffer.cloud, merge ? importOffer.local : { history: [], reminders: [], prefs: importOffer.local.prefs }, merge);
        store.set(OWNER_KEY, session.user.id);
        importOffer = null; view = 'account';
        flash = { kind: 'ok', text: merge ? t('Added to your account.', 'Lisätty tiliisi.') : t('Not added. This browser now shows your account data only.', 'Ei lisätty. Selain näyttää nyt vain tilisi tiedot.') };
        renderDialog();
      }
    } catch (err) {
      showFlash('err', errText(err instanceof ApiError ? err.message : 'unknown'));
    } finally { a.disabled = false; }
  }

  function open(which) {
    const dlg = doc.getElementById('acctDlg');
    if (!dlg) return;
    if (which === 'delete' && session) view = 'account';
    else if (!session && !['signin', 'signup', 'forgot', 'checkEmail'].includes(view)) view = 'signin';
    else if (session && !['import', 'reset', 'consent'].includes(view)) view = 'account';
    renderDialog();
    if (!dlg.open) dlg.showModal();
    if (which === 'delete') { const d = doc.getElementById('acctDeleteSection'); if (d) d.open = true; }
    const first = dlg.querySelector('#acctBody input:not([type=checkbox])');
    if (first) first.focus();
  }
  function close() { const dlg = doc.getElementById('acctDlg'); if (dlg && dlg.open) dlg.close(); flash = null; }

  // ---------- start-up ----------
  async function handleRedirect() {
    const info = parseAuthHash(root.location.hash);
    if (!info) return false;
    root.history.replaceState(null, '', root.location.pathname + root.location.search);
    if (info.error) { view = 'signin'; flash = { kind: 'err', text: t('That link is invalid or has expired. Request a new one.', 'Linkki on virheellinen tai vanhentunut. Pyydä uusi.') }; open(); return true; }
    session = { access_token: info.access_token, refresh_token: info.refresh_token, expires_at: info.expires_at, user: null };
    const u = await raw('/auth/v1/user');
    saveSession({ ...session, user: { id: u.id, email: u.email, user_metadata: u.user_metadata || {}, app_metadata: u.app_metadata || {} } });
    if (info.type === 'recovery') { await afterSignIn(false); view = 'reset'; open(); return true; }
    const viaGoogle = store.get('hbAuthPending') === 'google' || (session.user.app_metadata && session.user.app_metadata.provider === 'google');
    store.del('hbAuthPending');
    await afterSignIn(true);
    if (view === 'account') flash = { kind: 'ok', text: viaGoogle ? t('Signed in with Google.', 'Kirjauduttu Googlella.') : t('Email confirmed. Welcome to HealthBand!', 'Sähköposti vahvistettu. Tervetuloa HealthBandiin!') };
    open();
    return true;
  }

  async function start() {
    updateButton();
    const dlg = doc.getElementById('acctDlg');
    if (dlg) { dlg.addEventListener('submit', onSubmit); dlg.addEventListener('click', e => { if (e.target === dlg) close(); else onClick(e); }); }
    if (!enabled) return;
    try { if (await handleRedirect()) return; } catch (_) { flash = { kind: 'err', text: errText('unknown') }; }
    loadSession();
    if (!session) return;
    updateButton();
    scheduleRefresh();
    try {
      const cloud = await pull();
      if (!consented()) { pendingInteractive = true; view = 'consent'; open(); return; }
      if (store.get(OWNER_KEY) !== session.user.id) clearDeviceCopy();
      applyCloud(cloud, root.hbAppData ? root.hbAppData.get() : {}, false);
      store.set(OWNER_KEY, session.user.id);
      updateButton();
    } catch (e) { if (e.status !== 401) setSync('offline'); }
  }

  // An email link opened in a tab that already shows HealthBand only changes the URL fragment.
  root.addEventListener('hashchange', () => { if (enabled && parseAuthHash(root.location.hash)) handleRedirect().catch(() => showFlash('err', errText('unknown'))); });
  // Another tab signed in or out: follow it.
  root.addEventListener('storage', e => {
    if (e.key !== SESSION_KEY) return;
    if (!e.newValue && session) { session = null; profile = null; clearDeviceCopy(); updateButton(); renderDialog(); }
    else if (e.newValue && !session) { loadSession(); start(); }
  });
  // Save anything pending when the page is hidden or closed.
  doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden' && session) flushAll(true).catch(() => {}); });

  root.HBAccount = {
    get enabled() { return enabled; },
    get signedIn() { return !!session; },
    get user() { return session && session.user; },
    open, close, save, queueReading, exportAll, signOut, signInWithGoogle, flush: () => flushAll(), refreshUI: () => { updateButton(); renderDialog(); },
    _helpers: helpers,
  };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start); else start();
})(typeof window !== 'undefined' ? window : globalThis);
