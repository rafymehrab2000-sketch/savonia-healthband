# Savonia AI HealthBand

Educational IoT + AI health-monitoring prototype for **IoT Project 2** at Savonia University of Applied Sciences (Group 11).

**Author:** Rafy Mehrab (individual project, designed, built, tested and documented by one student).

> **Not a medical device.** All data is synthetic. Physical-sensor accuracy and clinical validity have not been evaluated.

| Resource | Link |
|---|---|
| Production website | https://savonia-healthband.vercel.app/ |
| Latest confirmed preview (interactive anatomy) | https://savonia-healthband-967i3ujcs-rafy-mehrab.vercel.app |
| ESP32-S3 simulation (Wokwi) | https://wokwi.com/projects/482687513921050625 |
| Repository | https://github.com/rafymehrab2000-sketch/savonia-healthband |
| Technical documentation | [docs/TECHNICAL_DOCUMENTATION.md](docs/TECHNICAL_DOCUMENTATION.md) |
| Architecture diagrams | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Testing evidence | [docs/TESTING.md](docs/TESTING.md) |
| Deployment instructions | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |

## What it does

A wearable ("band") is simulated by an ESP32-S3 in Wokwi or by the built-in web simulator. It publishes heart rate, SpO₂, body temperature and acceleration over **MQTT** (WebSocket) to a broker. The web app subscribes, updates a live dashboard and charts, raises rule-based alerts (fever, low oxygen, abnormal heart rate, fall) and offers AI health information through **Google Gemini** behind a server-side proxy.

```
ESP32-S3 (Wokwi) ─┐
                  ├─► MQTT broker (HiveMQ, wss) ─► HealthBand web app ─► dashboard · charts · alerts
Web simulator ────┘                                     │
Commercial smartwatch ─► Web Bluetooth (in the browser) ─┤
                                                        └─► /api/gemini (Vercel function) ─► Google Gemini
```

### Real data from commercial smartwatches
*Device Simulator* → **Connect smartwatch** reads live data from a real watch over Bluetooth LE, using the standard Bluetooth SIG health profiles, so no vendor account, SDK or server is needed:

| Profile | What the app reads | Typical devices |
|---|---|---|
| Heart Rate (0x180D) | heart rate, skin contact, beat-to-beat (RR) intervals → HRV (RMSSD) | Garmin (*Broadcast Heart Rate*), Polar, Coros, Suunto, Amazfit/Zepp (*Heart rate sharing*), Huawei (*HR data broadcasts*), chest straps |
| Pulse Oximeter (0x1822) | SpO₂ and pulse rate | Bluetooth pulse oximeters |
| Health Thermometer (0x1809) | body temperature | Bluetooth thermometers |
| Battery (0x180F) | battery level | most of the above |

Real readings replace the simulator on the dashboard, live monitoring, alerts and anatomy view; metrics the watch does not share show "—" instead of simulated values. Readings stay in the browser (they are **not** published to the public MQTT broker) and can be exported as CSV. Needs Chrome or Edge on a computer or Android phone; Safari/iOS and Firefox have no Web Bluetooth. Apple Watch, Samsung Galaxy Watch and Fitbit/Pixel Watch do not broadcast heart rate on their own. Consumer watches are not medical devices.

### User accounts
Anyone can create an account with Google or with email + password (email confirmation, password reset). Each account has its own saved health history, medication reminders, preferences and smartwatch readings, available on any device. Built on Supabase Auth and Postgres with Row Level Security, so a user can only read and change their own rows (`supabase/schema.sql`, tested in `supabase/tests/`). Sign-up records explicit consent to store health data; users can download everything as JSON or CSV and delete their account and all data. Signing out removes health data from the browser. Account → *My saved data* shows previous health checks, reminders and a daily smartwatch summary. Without an account the app works as before in guest mode. A first-visit notice explains that only essential browser storage is used (no tracking cookies); see [privacy.html](privacy.html) and [terms.html](terms.html). Setup: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#set-up-user-accounts-supabase).

### Features
Interactive dashboard with clickable anatomy overlay (heart, lungs, temperature, movement) · Live Monitoring charts · Device Simulator with scenarios (normal, fever, tachycardia, low O₂, fall) · Notification Center · AI Health Doctor and floating AI chat · Symptom Checker (Gemini or offline rule-based) · Skin Photo Analyzer (multimodal) · Vital Signs with °C/°F · Medication interaction checker · Reminders (localStorage) · First Aid and Health Tips · English/Finnish · dark/light theme · installable PWA.

## Repository layout

```
index.html               Single-page app (HTML + CSS + JavaScript, no build step)
dashboard-anatomy.js/css Interactive anatomy overlay module
wearable-ble.js          Real smartwatch data over Web Bluetooth (standard GATT health profiles)
accounts.js              Accounts: Supabase Auth + per-user data sync (no SDK, plain fetch)
config.js                Public Supabase URL + publishable key (empty = guest mode)
supabase/                Database schema with Row Level Security, and its tests
api/gemini.js            Vercel serverless function: validated Gemini proxy (holds the API key)
sw.js                    Service worker (offline app shell)
vercel.json              Security headers incl. Content-Security-Policy
*.webp                   Artwork (anatomy figure, monitor icons, AI doctor)
tests/api/               Unit + security tests for the Gemini proxy (Node, no dependencies)
tests/e2e/               Browser, MQTT-integration, security and performance checks (Playwright)
tests/results/           Saved output of the last test run
docs/                    Technical documentation, diagrams, testing, deployment
```

## Run it

**Quickest (no accounts):** open the production URL above.

**Locally (UI, simulator, MQTT, dashboard):**
```bash
git clone https://github.com/rafymehrab2000-sketch/savonia-healthband.git
cd savonia-healthband
python3 -m http.server 8000      # then open http://localhost:8000
```
**With AI features:** the AI endpoint is a Vercel function, so use `vercel dev` with `GEMINI_API_KEY` and `GEMINI_MODEL` set. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

**Try the IoT flow in 30 seconds:** open *Device Simulator* → *Connect to Broker* → pick the *Fever* scenario → *Send once*. The vitals appear on the dashboard and Live Monitoring, an alert is created in *Alerts*, and the message is published to `savonia/healthband/SIM001/vitals`.

## MQTT interface

| Item | Value |
|---|---|
| Broker | `wss://broker.hivemq.com:8884/mqtt` (public, **synthetic data only**) |
| Vitals topic | `savonia/healthband/SIM001/vitals` |
| Events topic | `savonia/healthband/SIM001/events` (`fall_detected`, `fever`, `tachycardia`, `hypoxia`) |
| App subscription | `savonia/healthband/+/vitals` |

Two payload formats are accepted (web simulator and ESP32 firmware); see the technical documentation.

## Tests

```bash
node --test tests/api/*.test.js               # 33 unit/security tests (Gemini proxy, Bluetooth parsers, accounts), no install needed
pip install playwright && playwright install chromium
python3 tests/e2e/run_e2e.py                  # 67 end-to-end/integration/security/performance checks
python3 tests/e2e/run_watch_e2e.py            # 26 smartwatch checks (byte-exact fake Bluetooth device)
python3 tests/e2e/run_accounts_e2e.py         # 67 account checks incl. Google sign-in, consent, My data, storage notice, legal pages
supabase/tests/run_rls_test.sh                # 12 database security checks on a local Postgres
```
Last run: 33/33, 67/67, 26/26, 67/67 and 12/12 passed (see [docs/TESTING.md](docs/TESTING.md) for scope and what is *not* covered).

## Known limitations
Public unauthenticated MQTT broker (synthetic data only; real watch readings are never published there); accounts need a Supabase project configured in `config.js`, otherwise data stays in the browser; the AI answers are general information, not diagnosis; Gemini is mocked in automated tests; the Wokwi firmware is simulated, not run on physical hardware; the smartwatch feature is tested automatically with a fake Bluetooth device, and with a physical watch only by the manual check in docs/TESTING.md.
