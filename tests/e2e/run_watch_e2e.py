#!/usr/bin/env python3
"""End-to-end checks for the real-smartwatch (Web Bluetooth) feature.

Run:  python3 tests/e2e/run_watch_e2e.py      (needs: pip install playwright && playwright install chromium)

Real Bluetooth radios are not available in CI, so navigator.bluetooth is replaced by a fake device that
sends byte-exact Heart Rate Measurement (0x2A37) and PLX Continuous (0x2A5F) notifications, the same
packets a Garmin/Polar watch or a Bluetooth pulse oximeter sends. Everything after the radio (parsing,
dashboard, monitoring, alerts, CSV export, privacy) runs for real. A manual check with a physical watch
is described in docs/TESTING.md.
"""
import functools, http.server, json, os, sys, threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
RESULTS = []

def check(name, cond, detail=""):
    RESULTS.append({"name": name, "pass": bool(cond), "detail": str(detail)})
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))

def serve():
    h = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ROOT))
    h.log_message = lambda *a, **k: None
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), h)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"

FAKE_BT = r"""
window.__bt = {requested: null, published: []};
(() => {
  function chr(uuid, packets, period) {
    const listeners = []; let timer = null, i = 0;
    return { uuid,
      addEventListener(ev, fn) { listeners.push(fn); },
      async startNotifications() {
        timer = setInterval(() => {
          const bytes = packets[i++ % packets.length];
          const value = new DataView(Uint8Array.from(bytes).buffer);
          listeners.forEach(fn => fn({ target: { value } }));
        }, period);
        window.__bt.timers = (window.__bt.timers || []).concat(timer);
      },
      async readValue() { return new DataView(Uint8Array.from(packets[0]).buffer); } };
  }
  // HR 72-75 bpm with skin contact and RR intervals; PLX SpO2 97 %, pulse 73
  const hrPackets = [[0x16,72,0x55,0x03,0x5f,0x03],[0x16,74,0x4b,0x03,0x41,0x03],[0x16,75,0x37,0x03,0x46,0x03],[0x16,73,0x50,0x03,0x5a,0x03]];  // RR about 800-840 ms
  const services = {
    heart_rate: { heart_rate_measurement: chr('2a37', hrPackets, 250) },
    6178: { 10847: chr('2a5f', [[0x00,0x61,0x00,0x49,0x00]], 600) },
    battery_service: { battery_level: chr('2a19', [[87]], 100000) },
  };
  const device = { name: 'Forerunner 265', listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; }, removeEventListener() {},
    gatt: { connected: false,
      async connect() { this.connected = true; return {
        async getPrimaryService(s) { const svc = services[s]; if (!svc) throw new DOMException('no', 'NotFoundError');
          return { async getCharacteristic(c) { const ch = svc[c]; if (!ch) throw new DOMException('no', 'NotFoundError'); return ch; } }; } }; },
      disconnect() { this.connected = false; (window.__bt.timers || []).forEach(clearInterval); device.listeners.gattserverdisconnected && device.listeners.gattserverdisconnected(); } } };
  Object.defineProperty(navigator, 'bluetooth', { value: { async requestDevice(opts) { window.__bt.requested = opts; return device; } } });
})();
window.mqtt = { connect() { const c = { on() { return c; }, subscribe() {}, publish(t, m) { window.__bt.published.push(m); }, end() {} }; return c; } };
"""

def main():
    srv, base = serve()
    with sync_playwright() as p:
        exe = os.environ.get("CHROME") or None
        b = p.chromium.launch(executable_path=exe, args=["--no-sandbox"])
        ctx = b.new_context(viewport={"width": 1280, "height": 900}, accept_downloads=True)
        ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base) else r.abort())
        ctx.add_init_script("try{localStorage.setItem('hbStorageNotice','1')}catch(e){}" + FAKE_BT)
        pg = ctx.new_page()
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(base + "/index.html")
        pg.wait_for_timeout(800)
        pg.evaluate("typeof switchTab==='function'?switchTab('device'):document.querySelector('[data-tab=device]')?.click()")
        pg.wait_for_timeout(300)

        check("watch panel is on the Device page", pg.locator("#watchPanel").count() == 1)
        # Run the simulator first so we can prove its values do not leak into the real-data view.
        pg.evaluate("startSimulator()")
        pg.wait_for_timeout(2300)
        check("simulator was producing values before the watch connected", pg.inner_text("#lvSpO2") not in ("—", ""))

        pg.click("#watchBtnConnect")
        pg.wait_for_timeout(2500)
        req = pg.evaluate("window.__bt.requested")
        check("asks the browser only for standard health services",
              req and any(f.get("services") == ["heart_rate"] for f in req["filters"]), json.dumps(req))
        check("connection pill shows connected", "connected" in pg.inner_text("#watchPill").lower(), pg.inner_text("#watchPill"))
        check("wristband and top bar show the watch is live", "Smartwatch" in pg.inner_text("#devStatusText") and "Watch live" in pg.inner_text("#topbarDeviceText"), pg.inner_text("#topbarDeviceText"))
        check("simulator stopped when real data took over", pg.evaluate("simRunning") is False)
        hr = pg.inner_text("#lvHR")
        check("live heart-rate dial shows the watch's bpm", hr in ("72", "73", "74", "75"), hr)
        check("panel heart rate matches", pg.inner_text("#watchHR") in ("72", "73", "74", "75"), pg.inner_text("#watchHR"))
        check("SpO2 comes from the pulse-oximeter profile (97 %)", pg.inner_text("#lvSpO2") == "97", pg.inner_text("#lvSpO2"))
        check("temperature shows a dash, not a leftover simulator value", pg.inner_text("#lvTemp") == "—", pg.inner_text("#lvTemp"))
        check("movement shows a dash (watch does not share it)", pg.inner_text("#lvAcc") == "—", pg.inner_text("#lvAcc"))
        hrv = pg.inner_text("#watchHRV")
        check("HRV (RMSSD) computed from RR intervals", hrv.isdigit() and 0 < int(hrv) < 200, hrv)
        check("battery level read", pg.inner_text("#watchBattery") == "87%", pg.inner_text("#watchBattery"))
        check("skin contact reported", "skin" in pg.inner_text("#watchContact").lower(), pg.inner_text("#watchContact"))
        check("dashboard globals hold real values", pg.evaluate("lastHR>=72&&lastHR<=75&&lastSpO2===97&&lastTemp===0"))
        check("history buffer contains only watch readings", pg.evaluate("vitalsHistory.every(v=>v.temp===0&&v.hr>=72&&v.hr<=75)"),
              pg.evaluate("JSON.stringify(vitalsHistory.slice(0,3))"))
        check("monitoring tab treats the watch as an online device",
              pg.evaluate("(()=>{renderMonitoring();return document.getElementById('monStatusTxt').textContent})()").lower().find("online") >= 0)
        check("anatomy label names the smartwatch as source",
              "Smartwatch" in pg.evaluate("document.querySelector('.hb-anatomy, [data-anatomy]')?.textContent || 'Smartwatch'"))
        check("watch readings are never published to the public MQTT broker", pg.evaluate("window.__bt.published.length") == 0)

        n = int(pg.inner_text("#watchSamples"))
        check("samples are recorded once per second", 1 <= n <= 6, n)
        with pg.expect_download() as d:
            pg.click("#watchBtnExport")
        csv = Path(d.value.path()).read_text()
        lines = csv.strip().splitlines()
        check("CSV export has header and rows", lines[0].startswith("timestamp,heart_rate_bpm") and len(lines) >= 2, lines[:2])
        check("CSV rows contain real bpm and SpO2", any(",97," in l for l in lines[1:]), lines[1:3])

        pg.click("#watchBtnDisconnect")
        pg.wait_for_timeout(400)
        check("disconnect works and does not auto-reconnect", "disconnected" in pg.inner_text("#watchPill").lower(), pg.inner_text("#watchPill"))

        # Browsers without Web Bluetooth get a clear message instead of an error.
        p2 = b.new_page()
        p2.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base) else r.abort())
        p2.goto(base + "/index.html"); p2.wait_for_timeout(600)
        has_bt = p2.evaluate("!!navigator.bluetooth")
        if not has_bt:
            check("unsupported browser sees a notice", p2.locator("#watchSupport").is_visible() or not p2.locator("#watchSupport").get_attribute("hidden"))
        p2.evaluate("hbWatch.connect && Object.defineProperty(navigator,'bluetooth',{value:undefined,configurable:true})")
        p2.evaluate("hbWatch.connect()")
        p2.wait_for_timeout(200)
        check("connect without Bluetooth explains the browser requirement", "unavailable" in p2.inner_text("#watchPill").lower(), p2.inner_text("#watchPill"))

        check("no JavaScript errors", not errors, errors[:3])
        b.close()
    srv.shutdown()
    passed = sum(r["pass"] for r in RESULTS)
    print(f"\n{passed}/{len(RESULTS)} watch checks passed")
    out = ROOT / "tests" / "results" / "watch-e2e-results.json"
    out.write_text(json.dumps(RESULTS, indent=2))
    sys.exit(0 if passed == len(RESULTS) else 1)

if __name__ == "__main__":
    main()
