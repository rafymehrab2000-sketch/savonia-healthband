// Unit tests for the account helpers (accounts.js).
// Run: node --test tests/api/*.test.js        (Node 20+, no dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const a = require('../../accounts.js');

test('parses the confirmation / recovery fragment Supabase Auth appends', () => {
  const r = a.parseAuthHash('#access_token=AT&expires_at=1900000000&expires_in=3600&refresh_token=RT&token_type=bearer&type=recovery');
  assert.deepEqual(r, { access_token: 'AT', refresh_token: 'RT', expires_at: 1900000000, type: 'recovery' });
});
test('parses an expired-link error fragment', () => {
  const r = a.parseAuthHash('#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired');
  assert.equal(r.code, 'otp_expired');
  assert.match(r.error, /invalid or has expired/);
});
test('ignores unrelated or empty fragments', () => {
  assert.equal(a.parseAuthHash(''), null);
  assert.equal(a.parseAuthHash('#section-2'), null);
  assert.equal(a.parseAuthHash('#access_token=only'), null);
});
test('email validation', () => {
  assert.ok(a.validateEmail('rafy@student.savonia.fi'));
  assert.ok(!a.validateEmail('rafy@'));
  assert.ok(!a.validateEmail('no spaces@x.fi'));
});
test('password rules', () => {
  assert.equal(a.checkPassword('short1'), 'short');
  assert.equal(a.checkPassword('onlyletters'), 'mix');
  assert.equal(a.checkPassword('12345678'), 'mix');
  assert.equal(a.checkPassword('a'.repeat(72) + '1'), 'long');
  assert.equal(a.checkPassword('Test1234@x.fi', 'test1234@x.fi'), 'email');
  assert.equal(a.checkPassword('Health2026band'), null);
});
test('maps Supabase Auth errors to user-facing codes', () => {
  assert.equal(a.authErrorCode(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' }), 'credentials');
  assert.equal(a.authErrorCode(400, { error_code: 'email_not_confirmed', msg: 'Email not confirmed' }), 'unconfirmed');
  assert.equal(a.authErrorCode(422, { msg: 'User already registered' }), 'exists');
  assert.equal(a.authErrorCode(429, {}), 'rate');
  assert.equal(a.authErrorCode(500, { msg: 'Database error saving new user' }), 'consent');
  assert.equal(a.authErrorCode(0, {}), 'network');
  assert.equal(a.authErrorCode(500, { msg: '???' }), 'unknown');
});
test('converts watch samples into database rows within the schema limits', () => {
  const rows = a.readingRows([
    { ts: '2026-12-24T20:00:00.000Z', hr: 72, hrv: 31.6, spo2: null, temp: 36.64, rrList: [833.4, 829], contact: true },
    { ts: '2026-12-24T20:00:01.000Z', hr: null, spo2: null, temp: null },   // nothing measured -> dropped
  ], 'Forerunner 265');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { recorded_at: '2026-12-24T20:00:00.000Z', device: 'Forerunner 265', heart_rate: 72, hrv_rmssd: 32, spo2: null, temp_c: 36.6, rr_ms: [833, 829], skin_contact: true });
});
test('merging guest history into the account keeps order and drops duplicates', () => {
  const x = { time: '1', symptoms: 'a' }, y = { time: '2', symptoms: 'b' }, z = { time: '3', symptoms: 'c' };
  assert.deepEqual(a.mergeHistory([y, z], [x, y], 100), [x, y, z]);
  assert.equal(a.mergeHistory(Array.from({ length: 80 }, (_, i) => ({ time: 'c' + i })), Array.from({ length: 40 }, (_, i) => ({ time: 'l' + i })), 100).length, 100);
});
