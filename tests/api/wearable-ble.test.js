// Unit tests for the Bluetooth smartwatch parsers (wearable-ble.js).
// Run: node --test tests/api/        (Node 20+, no dependencies)
// Byte layouts follow the Bluetooth SIG GATT specifications for 0x2A37, 0x2A5E/0x2A5F and 0x2A1C.
const test = require('node:test');
const assert = require('node:assert/strict');
const p = require('../../wearable-ble.js');

const dv = bytes => new DataView(Uint8Array.from(bytes).buffer);

test('heart rate: 8-bit value, no contact support, no RR', () => {
  assert.deepEqual(p.parseHeartRate(dv([0x00, 64])), { hr: 64, contact: null, energy: null, rr: [] });
});

test('heart rate: 16-bit value', () => {
  assert.equal(p.parseHeartRate(dv([0x01, 0x2c, 0x01])).hr, 300);
});

test('heart rate: contact supported but not detected', () => {
  assert.equal(p.parseHeartRate(dv([0x04, 70])).contact, false);
  assert.equal(p.parseHeartRate(dv([0x06, 70])).contact, true);
});

test('heart rate: energy expended and RR intervals (1/1024 s units -> ms)', () => {
  // flags: contact ok (0x06) + energy (0x08) + RR (0x10); hr 75; energy 0x0102; RR 1024 and 800
  const m = p.parseHeartRate(dv([0x1e, 75, 0x02, 0x01, 0x00, 0x04, 0x20, 0x03]));
  assert.equal(m.hr, 75);
  assert.equal(m.energy, 258);
  assert.deepEqual(m.rr, [1000, 781]);
});

test('SFLOAT decoding incl. negative exponent and reserved NaN', () => {
  assert.equal(p.sfloat(0x0062), 98);                       // 98 x 10^0
  assert.ok(Math.abs(p.sfloat(0xf3d5) - 98.1) < 1e-9);      // 981 x 10^-1
  assert.ok(Number.isNaN(p.sfloat(0x07ff)));                // NaN
});

test('pulse oximeter: SpO2 and pulse rate', () => {
  // flags 0, SpO2 = 97 (0x0061), PR = 71 (0x0047)
  assert.deepEqual(p.parsePlx(dv([0x00, 0x61, 0x00, 0x47, 0x00])), { spo2: 97, pr: 71 });
});

test('thermometer: Celsius FLOAT 36.6', () => {
  // mantissa 366 (0x00016E), exponent -1 (0xFF)
  assert.deepEqual(p.parseTemperature(dv([0x00, 0x6e, 0x01, 0x00, 0xff])), { temp: 36.6 });
});

test('thermometer: Fahrenheit converted to Celsius', () => {
  // 98.6 F = mantissa 986 (0x0003DA), exponent -1
  assert.deepEqual(p.parseTemperature(dv([0x01, 0xda, 0x03, 0x00, 0xff])), { temp: 37 });
});

test('RMSSD: null until 5 clean intervals, then correct value', () => {
  assert.equal(p.rmssd([800, 810, 790]), null);
  // diffs 10,-20,20,-10 -> sqrt((100+400+400+100)/4) = sqrt(250) = 15.8
  assert.equal(p.rmssd([800, 810, 790, 810, 800]), 16);
  // artefacts outside 300-2000 ms are ignored
  assert.equal(p.rmssd([800, 810, 50, 790, 810, 4000, 800]), 16);
});

test('plausibility filter drops impossible readings', () => {
  assert.equal(p.plausible('hr', 0), false);
  assert.equal(p.plausible('hr', 72), true);
  assert.equal(p.plausible('hr', 255), false);
  assert.equal(p.plausible('spo2', 120), false);
  assert.equal(p.plausible('temp', 36.6), true);
  assert.equal(p.plausible('temp', null), false);
});
