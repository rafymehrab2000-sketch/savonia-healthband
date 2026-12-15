# Technical documentation - Savonia AI HealthBand

IoT Project 2, Savonia University of Applied Sciences - Group 11. Author: Rafy Mehrab (individual project).
Repository: https://github.com/rafymehrab2000-sketch/savonia-healthband

## 1. Project overview

**Problem.** Wearable health monitoring combines sensing, wireless transport, real-time visualisation, alerting and (increasingly) AI explanations. Students need a safe way to explore this whole chain without physical hardware or real patient data.

**Solution.** Savonia AI HealthBand is a web-based IoT platform. A simulated wearable (ESP32-S3 in Wokwi, or a built-in browser simulator) publishes heart rate, SpO₂, temperature and motion over MQTT. A responsive PWA shows the data on a dashboard with an interactive anatomy figure, charts and notifications, and offers educational AI features through Google Gemini.

**Scope.** Educational prototype using synthetic data. It is *not* a clinically validated medical device.

**Technologies.** ESP32-S3 and Wokwi · MQTT over WebSocket (HiveMQ public broker, mqtt.js 5) · HTML5/CSS3/vanilla JavaScript · SVG overlays · Chart.js 4.4 · Google Gemini · Vercel (static hosting + serverless function) · GitHub · Playwright and Node test runner · service worker (PWA).

## 2. Requirements

### 2.1 Functional requirements

| ID | Requirement | Where implemented | Verified by |
|---|---|---|---|
| FR1 | Receive vitals (HR, SpO₂, temperature, acceleration) over MQTT from an ESP32 and from a web simulator | `index.html` MQTT module, two payload formats | E2E: "MQTT Format A/B" |
| FR2 | Publish simulated vitals and events (fall, fever, tachycardia, hypoxia) | `sendOnce()`, `mqttPublish()` | E2E: publish and event checks |
| FR3 | Show live values, charts, connection status and a message log | Dashboard, Live Monitoring, Device tab | E2E: navigation, MQTT checks |
| FR4 | Generate alerts from sensor thresholds, with timestamps, filtering and acknowledgement | `updateLiveDials()`, `pushAlert()` | E2E: 8 alert-rule checks |
| FR5 | Interactive anatomy figure linked to live sensor state | `dashboard-anatomy.js` | E2E: hotspot checks |
| FR6 | Simulator scenarios: normal, fever, tachycardia, low oxygen, fall | `SCENARIOS`, `setScenario()` | E2E: 5 scenario checks |
| FR7 | AI doctor chat, floating chat, symptom checker (AI + offline), skin photo analysis | `requestGemini()` + `api/gemini.js` | API unit tests, E2E mock |
| FR8 | Vital signs entry with °C/°F, medication checker, reminders, first aid, health tips | `index.html` | E2E: unit conversion, reminders (others manual) |
| FR9 | English and Finnish interface, dark and light theme | `toggleLang()`, `toggleDark()` | E2E |

### 2.2 Non-functional requirements

| ID | Requirement | Approach | Verified by |
|---|---|---|---|
| NFR1 | **Security:** no API key in the browser or in Git | Key only in Vercel env vars; browser calls `/api/gemini` | Static scan test, API tests |
| NFR2 | **Security:** untrusted MQTT data must not execute | `escHtml()` on all device-supplied text | E2E XSS test |
| NFR3 | **Security:** limit browser attack surface | CSP, `nosniff`, `Referrer-Policy`, `frame-ancestors 'none'` in `vercel.json` | E2E header checks |
| NFR4 | **Privacy:** user consent before health text/images leave the browser | Consent dialog before first AI request | Manual only (the dialog is auto-accepted in automated tests) |
| NFR5 | **Robustness:** malformed messages or AI errors must not break the UI | try/catch around parsing; proxy maps upstream errors | E2E robustness, API tests |
| NFR6 | **Performance:** fast load, many messages handled | No build step, single bundle, no frameworks | E2E performance checks |
| NFR7 | **Usability:** responsive, keyboard accessible, bilingual | CSS media queries, focus styles, i18n | E2E overflow checks, manual |
| NFR8 | **Availability offline:** app shell opens without network | `sw.js` cache with network-first strategy | Not covered by automated tests |

## 3. Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for the system, component, deployment and data-flow diagrams. In short:

1. **Device layer** - ESP32-S3 (Wokwi) or the browser simulator publishes JSON to MQTT topics.
2. **Network layer** - HiveMQ public broker, reached with secure WebSockets.
3. **Application layer** - a static single-page PWA: MQTT client, alert rules, dashboard, charts, anatomy overlay, local storage.
4. **Cloud layer** - Vercel hosts the static files and one serverless function, `api/gemini.js`, which is the only component that holds the Gemini key.

### 3.1 MQTT interface

| Topic | Direction | Purpose |
|---|---|---|
| `savonia/healthband/SIM001/vitals` | device → app | Periodic vital signs |
| `savonia/healthband/SIM001/events` | device → app | `fall_detected`, `fever`, `tachycardia`, `hypoxia` |
| `savonia/healthband/+/vitals` | app subscription | Receives vitals from any device ID |

Connection options: clean session, 30 s keepalive, 10 s connect timeout, no automatic reconnect (the user controls the connection), publishing with QoS 1.

**Payload format A (ESP32 firmware):**
```json
{ "device": "SIM001", "ts": 12345, "temperature": 36.6, "heart_rate": 78,
  "spo2": 98, "accel_mag": 1.02, "severity": "normal" }
```
`accel_mag` is in g and is converted to m/s² (× 9.81).

**Payload format B (web simulator):**
```json
{ "device_id": "SIM001", "ts": "2026-12-15T10:00:00Z", "firmware": "1.0.0",
  "sender_id": "<mqtt client id>",
  "vitals": { "heart_rate_bpm": 72, "spo2_pct": 98, "temp_c": 36.6, "accel_ms2": 9.8 },
  "flags": { "fall_detected": false, "fever": false, "tachycardia": false, "hypoxia": false } }
```
`sender_id` lets the app ignore its own echo on the shared topic.

### 3.2 Alert rules

| Signal | Condition | Level |
|---|---|---|
| Heart rate | < 60 or > 100 bpm | warning |
| SpO₂ | < 97 % / < 95 % | warning / critical |
| Temperature | ≥ 37.5 °C / ≥ 38.5 °C | warning / critical |
| Acceleration | > 25 m/s² | critical (possible fall) |
| Browser fall detection (mobile, optional) | spike > 2.5 g, then < 0.5 g for 2 s, 10 s cooldown | fall event |

These are simple educational thresholds, not clinical criteria.

### 3.3 Gemini proxy (`api/gemini.js`)

| Control | Behaviour |
|---|---|
| Method | POST only (405 otherwise) |
| Origin | Must equal the site origin or `HEALTHBAND_ORIGIN` (403) |
| Content type | `application/json` only (415) |
| Feature allow-list | `chat` (200 tokens), `symptoms` (300), `doctor` (400, image allowed), `skin` (500, image required) |
| Input limits | Prompt ≤ 12 000 chars; exactly one content block; images PNG/JPEG/WebP/GIF, ≤ 2 MB, valid base64 |
| Configuration | `GEMINI_API_KEY`, `GEMINI_MODEL` (name pattern-checked); 503 if missing |
| Upstream call | Key sent in an HTTP header (not the URL), 20 s timeout, redirects refused |
| Response | Only the final text; model "thought" parts removed; upstream errors mapped to 429/502 with generic messages |

## 4. Technical decisions

| Decision | Reason | Trade-off |
|---|---|---|
| Single-file vanilla JS app, no framework or build | Zero build tooling, easy for students to read and deploy, fast load | A large `index.html` (~6.7k lines); harder to unit-test modules |
| MQTT over WebSocket straight from the browser | Real IoT protocol and real-time updates without writing a backend | Public broker has no authentication; fine for synthetic data only |
| Public HiveMQ broker | Free, no setup, works from Wokwi and browsers | Anyone can read or publish on the topics; production would need a private broker with TLS credentials and ACLs |
| Gemini behind a Vercel function | Keeps the API key out of the browser and Git; allows validation, limits and error mapping | Adds a small server component; the function has no per-user rate limiting |
| Keep the original anatomy artwork and add an SVG hotspot overlay | Preserves the approved design; overlay is lightweight and accessible (real `<button>`s) | Hotspots are positioned for one image |
| Educational wording on anatomy | Hotspots show only what the sensors measure; no claim about organs without sensors | Less "impressive" visually, but honest |
| `localStorage` for history and reminders | No account system needed | Data stays in one browser; not encrypted |
| Rule-based alerts | Transparent, testable, explainable in a course project | Not clinically validated; no personalisation |
| Service worker with network-first strategy | Offline start and no stale-code problems after deployments | Live data and AI still need connectivity |
| CSP with `'unsafe-inline'` | The app uses inline scripts/styles | Weaker XSS defence than a nonce-based CSP; output escaping compensates |

## 5. Testing summary

Details and raw output: [TESTING.md](TESTING.md). Latest run: **15/15** API unit and security tests and **67/67** end-to-end, MQTT-integration, security and performance checks passed. MQTT is tested with an in-page fake broker client, Gemini with mocks; a live-broker check is a documented manual step.

## 6. Conclusions

**Achieved.** A working end-to-end IoT chain: simulated sensor → MQTT → live dashboard → rule-based alerts, extended with AI features that do not expose credentials. The security review during the project found and fixed an exposed client-side Gemini key (moved server-side), MQTT publishing failures, live-monitoring initialisation errors, unit-conversion bugs and incomplete Finnish localisation.

**Limitations.**
- Data is synthetic; the ESP32-S3 is simulated in Wokwi, not physical hardware.
- Public MQTT broker without authentication or encryption of the payload.
- Alert thresholds are illustrative and not clinically validated.
- AI answers are educational and can be wrong; they are not diagnosis.
- Automated tests do not call the live Gemini service or the live broker.
- Single-user, browser-local storage; no authentication.

**Future work.** Physical ESP32 wearable with real sensors (MAX30102, temperature, IMU); private authenticated MQTT broker with TLS; user accounts and encrypted storage; historical analytics; rate limiting on the AI endpoint; accessibility audit; native mobile apps; authorised HealthKit integration.
