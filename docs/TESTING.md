# Testing evidence

Date of last run: 2026-12-15 · Node v22 · Chromium (Playwright) · commit base `0ef23c5`

## Summary

| Test type | Tool | Result |
|---|---|---|
| Unit tests - Gemini proxy | `node --test tests/api/gemini.test.js` | **15 / 15 passed** |
| Unit tests - Bluetooth smartwatch parsers (heart rate, RR/HRV, SpO₂, temperature) | `node --test tests/api/wearable-ble.test.js` | **10 / 10 passed** (2026-12-24) |
| Smartwatch end-to-end - fake Bluetooth device sending byte-exact 0x2A37 / 0x2A5F packets | `python3 tests/e2e/run_watch_e2e.py` | **26 / 26 passed** (2026-12-24) |
| Unit tests - account helpers (email-link parsing, password rules, error mapping, reading rows, merge) | `node --test tests/api/accounts.test.js` | **8 / 8 passed** (2026-12-24) |
| Database security - Row Level Security, consent, deletion cascade, on a real local PostgreSQL | `supabase/tests/run_rls_test.sh` | **12 / 12 passed** (2026-12-25) |
| Accounts end-to-end - sign-up, email confirmation, guest-data import, sync, token refresh, two tabs, second user isolation, password reset, export, deletion, Google sign-in with consent step, My saved data, storage notice, privacy and terms pages, Finnish, mobile | `python3 tests/e2e/run_accounts_e2e.py` | **67 / 67 passed** (2026-12-25) |
| Integration tests - MQTT message handling and publishing (fake broker client) | Playwright | passed (see table) |
| Validation tests - alert rules, scenarios, unit conversion, storage | Playwright | passed |
| Security tests - API abuse cases, XSS via MQTT, secret scan, CSP headers | Node + Playwright | passed |
| Performance tests - load time, burst of 500 MQTT messages, JS heap | Playwright | passed |
| Responsive checks - 375 px and 768 px, no horizontal overflow | Playwright | passed |
| End-to-end navigation - all 12 application tabs | Playwright | passed |

Browser suite: **67 / 67 checks passed**. Raw output is saved in `tests/results/` (`api-test-output.txt`, `e2e-output.txt`, `e2e-results.json`).

### Performance measurements (local server, headless Chromium)

| Metric | Result | Threshold |
|---|---|---|
| Page load event | 0.17 s | < 3 s |
| 500 MQTT messages processed (parse, dials, alert rules, charts) | about 0.8 s | < 3 s |
| JS heap after the burst | about 10 MB | < 100 MB |

These are indicative figures from one sandbox run, not a formal benchmark.

## How to reproduce
```bash
node --test tests/api/gemini.test.js
pip install playwright && playwright install chromium
python3 tests/e2e/run_e2e.py
node --test tests/api/wearable-ble.test.js
python3 tests/e2e/run_watch_e2e.py
node --test tests/api/accounts.test.js
python3 tests/e2e/run_accounts_e2e.py
supabase/tests/run_rls_test.sh
```

## 1. Unit and security tests - `api/gemini.js` (15)

| # | Test | Security / validation purpose |
|---|---|---|
| 1 | Non-POST rejected (405, `Allow: POST`) | Method restriction |
| 2 | Foreign `Origin` rejected (403) | Stops other sites from using the key |
| 3 | Missing `Origin` rejected (403) | Same |
| 4 | Non-JSON content type rejected (415) | Input validation |
| 5 | Unknown features incl. `__proto__`, `constructor` rejected (400) | Allow-list, prototype-pollution style input |
| 6 | Empty, oversize (> 12 000 chars) and non-string prompts rejected | Input limits |
| 7 | Image on a text-only feature, missing image on `skin`, too many parts rejected | Request shape |
| 8 | Bad image MIME (SVG, PDF) and invalid base64 rejected | Upload validation |
| 9 | Image over 2 MB rejected | Resource limits |
| 10 | Missing key / model / malformed model name returns 503 | Misconfiguration and URL-injection guard |
| 11 | Happy path: key only in a header, never in URL or response; "thought" parts removed | Secret handling |
| 12 | Per-feature token limits (200 / 300 / 400 / 500) applied | Cost control |
| 13 | Upstream 429 stays 429; other upstream errors become 502 and never leak details | Error handling |
| 14 | Network failure and empty model output return 502 | Resilience |
| 15 | `HEALTHBAND_ORIGIN` overrides the allowed origin | Configuration |

## 2. End-to-end, integration, security and performance checks (67)

| # | Check | Result |
|---|---|---|
| 1 | Page loads without JavaScript exceptions | PASS |
| 2 | Navigation: tab 'dashboard' opens | PASS |
| 3 | Navigation: tab 'monitoring' opens | PASS |
| 4 | Navigation: tab 'alerts' opens | PASS |
| 5 | Navigation: tab 'aiassist' opens | PASS |
| 6 | Navigation: tab 'device' opens | PASS |
| 7 | Navigation: tab 'checker' opens | PASS |
| 8 | Navigation: tab 'photo' opens | PASS |
| 9 | Navigation: tab 'vitals' opens | PASS |
| 10 | Navigation: tab 'meds' opens | PASS |
| 11 | Navigation: tab 'reminders' opens | PASS |
| 12 | Navigation: tab 'firstaid' opens | PASS |
| 13 | Navigation: tab 'tips' opens | PASS |
| 14 | No JavaScript exceptions while visiting every tab | PASS |
| 15 | Interactive anatomy: hotspots rendered | PASS |
| 16 | Original digital-human artwork is used | PASS |
| 17 | Anatomy: clicking a hotspot opens its info panel | PASS |
| 18 | Simulator scenario 'normal' sets sliders | PASS |
| 19 | Simulator scenario 'fever' sets sliders | PASS |
| 20 | Simulator scenario 'tachy' sets sliders | PASS |
| 21 | Simulator scenario 'lowox' sets sliders | PASS |
| 22 | Simulator scenario 'fall' sets sliders | PASS |
| 23 | Alert rules: normal vitals raise no alert | PASS |
| 24 | Alert rules: HR 130 -> warning | PASS |
| 25 | Alert rules: HR 50 -> warning | PASS |
| 26 | Alert rules: SpO2 88 -> critical | PASS |
| 27 | Alert rules: SpO2 96 -> warning | PASS |
| 28 | Alert rules: temp 39.1 -> critical | PASS |
| 29 | Alert rules: temp 37.8 -> warning | PASS |
| 30 | Alert rules: acceleration 30.5 m/s2 -> critical fall alert | PASS |
| 31 | Notification Center renders alerts | PASS |
| 32 | MQTT: connects to the HiveMQ WebSocket URL | PASS |
| 33 | MQTT: connect options (clean session, no auto-reconnect) | PASS |
| 34 | MQTT: subscribes to savonia/healthband/+/vitals | PASS |
| 35 | MQTT: connection state becomes connected | PASS |
| 36 | MQTT Format A (Wokwi firmware): vitals reach dashboard | PASS |
| 37 | MQTT Format B (web simulator): vitals reach dashboard | PASS |
| 38 | MQTT: received-message counter increments | PASS |
| 39 | MQTT -> alert: incoming SpO2 85 raises a critical alert | PASS |
| 40 | MQTT robustness: malformed payloads are ignored without crashing | PASS |
| 41 | MQTT publish: message sent on events topic with QoS 1 | PASS |
| 42 | Simulator publishes vitals to savonia/healthband/SIM001/vitals | PASS |
| 43 | Published payload has device_id and vitals object | PASS |
| 44 | Fall scenario publishes fall_detected (+ tachycardia) events to the events topic | PASS |
| 45 | Fever scenario publishes a fever event | PASS |
| 46 | Security: HTML in MQTT device/severity fields is not executed (XSS) | PASS |
| 47 | Security: no <img src=x> element injected into the page | PASS |
| 48 | Security: escHtml escapes < > & | PASS |
| 49 | MQTT: disconnect resets connection state | PASS |
| 50 | Temperature conversion: 37.0 C -> 98.6 F and back | PASS |
| 51 | Language toggle switches to Finnish and back | PASS |
| 52 | Reminders persist in localStorage ('shReminders') | PASS |
| 53 | History storage key 'shv6' remains compatible (array) | PASS |
| 54 | Dark mode toggles data-theme | PASS |
| 55 | AI: frontend calls same-origin /api/gemini and gets the answer | PASS |
| 56 | AI: request carries a 'feature' tag and no API key | PASS |
| 57 | Security: no Google API key (AIza...) in frontend code | PASS |
| 58 | Security: frontend does not call generativelanguage.googleapis.com directly | PASS |
| 59 | Security: CSP header present with object-src 'none' and frame-ancestors 'none' | PASS |
| 60 | Security: CSP restricts connect-src to self and the HiveMQ WebSocket | PASS |
| 61 | Security: X-Content-Type-Options nosniff and Referrer-Policy set | PASS |
| 62 | Security: no .env file is tracked in Git | PASS |
| 63 | Responsive: no horizontal overflow at 375px width | PASS |
| 64 | Responsive: no horizontal overflow at 768px width | PASS |
| 65 | Performance: page load event < 3 s on local server | PASS |
| 66 | Performance: 500 MQTT messages processed in < 3 s | PASS |
| 67 | Performance: JS heap < 100 MB after load test | PASS |

## Live production check (2026-12-15, real browser, real HiveMQ broker)

Run against https://savonia-healthband.vercel.app/ after the merge to `main`:

| Check | Result |
|---|---|
| New build is live (no direct Gemini call from the browser, anatomy module present) | PASS |
| All 12 tabs open without errors; 5 anatomy hotspots rendered | PASS |
| Connect to `wss://broker.hivemq.com:8884/mqtt` | PASS (connected) |
| *Fever* scenario published and received back through the real broker | PASS (1 message received, 2 published incl. event) |
| Fever scenario raises a critical alert (39.1 °C) and a heart-rate warning (102 bpm) | PASS |
| `/api/gemini` on production | **503 "Gemini is not configured"** until `GEMINI_API_KEY` and `GEMINI_MODEL` are set for the *Production* environment in Vercel (see DEPLOYMENT.md) |

## What is NOT covered (honest scope)

- **Live MQTT broker in the automated suite.** (The manual live check above did cover it.) In the automated suite, `mqtt.js` is replaced with an in-page fake client, so message *handling*, topics, options and publishing are verified, but the real HiveMQ round-trip is not. According to the project notes, MQTT was tested against a real broker during the earlier functional audit; re-run the manual checklist below before a demo.
- **Live Gemini.** Automated tests mock the model. According to the project notes, the live AI features were confirmed manually on the authenticated Vercel preview.
- **Earlier Playwright audit.** A previous audit run in Codex reported 107 regression checks on the interactive-anatomy commit; those scripts were not committed to this repository. The suite in `tests/` is a new, smaller, reproducible replacement, and the 107 figure is not re-verified here.
- **Physical hardware, clinical accuracy, accessibility audit (screen readers), load testing of the Vercel function, and offline/service-worker behaviour** have not been tested.
- The Wokwi firmware source is not stored in this repository.
- **Live Supabase in the automated suite.** The browser tests use `tests/e2e/mock_supabase.py`, which speaks the same Auth and REST API; the real database policies are tested on PostgreSQL with a minimal stand-in for Supabase's `auth` schema (`auth.users`, `auth.uid()`). Real email delivery and Supabase's own rate limits are covered only by the manual check below.
- **Physical smartwatch in the automated suite.** CI has no Bluetooth radio, so `navigator.bluetooth` is replaced by a fake device that sends the same bytes a watch sends. Parsing, the dashboard, alerts, CSV export and the no-MQTT privacy rule are verified; pairing with a real watch is covered only by the manual check below. Accuracy of a watch's optical sensor is the manufacturer's, not tested here.

## Manual verification checklist (tick before a demo or grading)

- [ ] Connect to the broker and see the green connection pill
- [ ] Send a *Fever* scenario and see an alert plus a new chart point
- [ ] Wokwi simulation running: "LIVE" badge appears for an external device
- [ ] AI Doctor answers a question; consent dialog appears first
- [ ] Skin photo upload returns an analysis
- [ ] Language switch to Finnish translates all visible labels
- [ ] Accounts: create an account, confirm the email, add a reminder, sign out (data disappears from the browser), sign in on another browser (reminder is back), then delete the test account
- [ ] Smartwatch: turn on heart-rate broadcast on the watch (e.g. Garmin *Broadcast Heart Rate*), open the site in Chrome or Edge, *Device Simulator* → *Connect smartwatch*, pick the watch; the live dial shows your heart rate, HRV appears after a few seconds, *Export CSV* downloads the readings
