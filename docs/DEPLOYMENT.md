# Deployment and setup instructions

A new developer can run the project in three ways, from simplest to complete.

## Prerequisites
- Git
- Python 3 (for a local static server) **or** Node.js 20+
- For AI features: a Google AI Studio (Gemini) API key and a free Vercel account
- For tests: Node.js 20+, Python 3.10+, `pip install playwright`, `playwright install chromium`

## Option A - use the deployed site
Open https://savonia-healthband.vercel.app/ - nothing to install.

## Option B - run locally without AI (dashboard, simulator, MQTT)
```bash
git clone https://github.com/rafymehrab2000-sketch/savonia-healthband.git
cd savonia-healthband
python3 -m http.server 8000
```
Open http://localhost:8000. The AI features need the Vercel function and will show a friendly error here; everything else works. MQTT needs internet access to `broker.hivemq.com` and to the mqtt.js CDN (`unpkg.com`).

## Option C - run locally with AI (Vercel dev)
```bash
npm i -g vercel
vercel login
vercel link                      # create/link a Vercel project
vercel env add GEMINI_API_KEY    # paste your key (never commit it)
vercel env add GEMINI_MODEL      # e.g. gemini-3.5-flash-lite
vercel dev                       # serves static files + /api/gemini on http://localhost:3000
```

## Deploy to Vercel (production)
1. Push the repository to GitHub.
2. In Vercel: **Add New → Project → Import** the repository.
3. Framework preset: **Other**. No build command, no output directory (static files are served from the repo root).
4. Add environment variables (Project → Settings → Environment Variables):

| Name | Value | Notes |
|---|---|---|
| `GEMINI_API_KEY` | your Gemini key | Required for AI features; server-side only |
| `GEMINI_MODEL` | model name, e.g. `gemini-3.5-flash-lite` | Required; must match `gemini-[A-Za-z0-9.-]+` |
| `HEALTHBAND_ORIGIN` | e.g. `https://savonia-healthband.vercel.app` | Optional; defaults to the request's own origin. Set it if you use a custom domain behind a proxy |

5. Deploy. Pushes to the production branch (`main`) deploy to production; other branches get preview URLs. Preview deployments may be protected by Vercel authentication.

## Set up user accounts (Supabase)
Accounts are optional: with empty values in `config.js` the app runs in guest mode (data only in the browser).

1. Create a free project at https://supabase.com (**New project**; choose an EU region such as Stockholm or Frankfurt, because the app stores health data). Keep the database password private.
2. **SQL Editor → New query**: paste all of `supabase/schema.sql` and **Run**. It creates `profiles`, `user_data` and `watch_readings` with Row Level Security, the sign-up trigger that records consent, and `delete_my_account()`. Re-running it is safe.
3. **Authentication → URL Configuration**: Site URL `https://savonia-healthband.vercel.app`; add the same URL (and `http://localhost:8000` for local work) to **Redirect URLs**. Email links return to these addresses.
4. **Authentication → Sign In / Providers → Email**: keep *Confirm email* on; set minimum password length to 8.
5. **Project Settings → API Keys**: copy the **Project URL** and the **publishable key** (`sb_publishable_…`) into `config.js`. Never use a secret key (`sb_secret_…`) in the browser.
6. Commit and push; Vercel redeploys. `vercel.json` already allows `https://*.supabase.co` in the Content-Security-Policy.
7. Google sign-in: in Google Cloud Console create an OAuth client (type *Web application*) with authorised JavaScript origin `https://savonia-healthband.vercel.app` and redirect URI `https://<project-ref>.supabase.co/auth/v1/callback`; the consent screen needs the privacy policy (`/privacy.html`) and terms (`/terms.html`) URLs. Paste the client ID and secret into Supabase **Authentication → Sign In / Providers → Google**, enable it, then set `google: true` in `config.js`. Google users are asked for health-data consent in the app on first sign-in; nothing is stored before that.
8. Optional for real use: Supabase's built-in email sender has a low hourly limit meant for testing. Add your own SMTP provider under **Authentication → Emails → SMTP Settings** before inviting many users.

Verify: create an account, open the confirmation email, add a reminder, sign out, sign in on another browser and check that the reminder is there.

## Connect the ESP32-S3 simulation (Wokwi)
1. Open https://wokwi.com/projects/482687513921050625 and start the simulation (the simulated firmware publishes vitals as JSON, "format A" in the technical documentation, to the public HiveMQ broker).
2. In the web app go to **Device Simulator → Connect to Broker**. The app subscribes to `savonia/healthband/+/vitals`, and a green "LIVE" badge appears when a message from an external device arrives.

## Verify the installation
```bash
node --test tests/api/*.test.js           # expect: 33 pass (Gemini proxy, Bluetooth parsers, account helpers)
python3 tests/e2e/run_e2e.py              # expect: 67/67 checks passed
python3 tests/e2e/run_watch_e2e.py        # expect: 26/26
python3 tests/e2e/run_accounts_e2e.py     # expect: 67/67 (mock Supabase, no account needed)
supabase/tests/run_rls_test.sh            # expect: 12 PASS lines (needs PostgreSQL 15+ binaries)
```
Manual smoke test: open the site → *Device Simulator* → *Connect to Broker* → *Fever* scenario → *Send once* → check Dashboard, Live Monitoring and Alerts.

## Security notes for deployers
- Never put the Gemini key in `index.html`, JavaScript files, or Git. Rotate the key if it was ever committed.
- The public MQTT broker is for synthetic demo data only. Do not publish real health data.
- `vercel.json` sets the Content-Security-Policy; if you add a new external host (CDN, API), add it to the policy.
- Update `CACHE` in `sw.js` (currently `savonia-hb-v6`) when you change cached assets.
- Accounts: only the publishable key belongs in `config.js`; Row Level Security in `supabase/schema.sql` is what keeps users apart, so never disable RLS on these tables. Signing out removes health data from the browser.

## Troubleshooting
- **AI features say "Gemini is not configured" (HTTP 503):** `GEMINI_API_KEY` and/or `GEMINI_MODEL` are not set for the environment you are using. Environment variables are per environment (Production, Preview, Development): add them for *Production*, then redeploy (Deployments → ⋯ → Redeploy).
- **Old version or `dashboardAnatomy is not defined` after an update:** a browser that visited an older version may hold an old service-worker cache. Hard-refresh (Ctrl/Cmd+Shift+R) or clear site data once.
- **MQTT will not connect:** check internet access to `broker.hivemq.com:8884` and that the mqtt.js CDN (`unpkg.com`) is not blocked.
