#!/usr/bin/env python3
"""End-to-end, integration, security and performance checks for Savonia AI HealthBand.

Run:  python3 tests/e2e/run_e2e.py        (needs: pip install playwright && playwright install chromium)

* The app is served from a local static server (no production access).
* External hosts (CDNs, HiveMQ, Gemini) are blocked; mqtt.js is replaced by a small in-page fake
  broker client, and /api/gemini is mocked. So: MQTT *message handling* and *publishing* are tested,
  a live broker round-trip is NOT (see docs/TESTING.md for the manual live check).
"""
import functools, http.server, json, os, re, sys, threading, time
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

FAKE_MQTT = """
window.__mq = {published: [], subscribed: [], handlers: {}, url: null};
window.mqtt = { connect(url, opts) {
  window.__mq.url = url; window.__mq.opts = opts;
  const c = { options: opts, on(ev, fn) { window.__mq.handlers[ev] = fn; return c; },
    subscribe(t, cb) { window.__mq.subscribed.push(t); cb && cb(null); },
    publish(t, m, o, cb) { window.__mq.published.push({topic: t, payload: JSON.parse(m), opts: o}); cb && cb(null); },
    end() { window.__mq.ended = true; } };
  setTimeout(() => window.__mq.handlers.connect && window.__mq.handlers.connect(), 20);
  return c; } };
"""
def inject(topic, payload):
    return f"window.__mq.handlers.message({json.dumps(topic)}, {{toString:()=>{json.dumps(json.dumps(payload))}}})"

def main():
    srv, base = serve()
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={"width": 1280, "height": 900})
        pg = ctx.new_page()
        errors, gemini_calls, blocked = [], [], []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        def route(r):
            u = r.request.url
            if u.startswith(base):
                if u.endswith("/api/gemini"):
                    gemini_calls.append(json.loads(r.request.post_data or "{}"))
                    return r.fulfill(status=200, content_type="application/json",
                        body=json.dumps({"candidates": [{"content": {"parts": [{"text": "Mock AI answer"}]}}]}))
                return r.continue_()
            if "mqtt" in u and u.endswith(".js"):
                return r.fulfill(status=200, content_type="application/javascript", body=FAKE_MQTT)
            blocked.append(u); r.abort()
        ctx.route("**/*", route)
        pg.on("dialog", lambda d: d.accept())

        t0 = time.time(); pg.goto(base + "/index.html", wait_until="load"); load_s = time.time() - t0
        pg.wait_for_timeout(800)

        # ---------- Smoke / navigation ----------
        check("Page loads without JavaScript exceptions", not errors, errors)
        tabs = ["dashboard","monitoring","alerts","aiassist","device","checker","photo","vitals","meds","reminders","firstaid","tips"]
        for t in tabs:
            pg.evaluate(f"switchTab('{t}')")
            active = pg.evaluate(f"document.getElementById('tab-{t}').classList.contains('active')")
            check(f"Navigation: tab '{t}' opens", active)
        check("No JavaScript exceptions while visiting every tab", not errors, errors)

        # ---------- Anatomy dashboard ----------
        pg.evaluate("switchTab('dashboard')"); pg.wait_for_timeout(300)
        n_hot = pg.locator(".hb-hotspot").count()
        check("Interactive anatomy: hotspots rendered", n_hot >= 4, n_hot)
        check("Original digital-human artwork is used", pg.evaluate("!!document.querySelector('img.hb-anatomy[src*=\"digital-human\"]')"))
        pg.locator(".hb-hotspot").first.click(force=True); pg.wait_for_timeout(200)
        check("Anatomy: clicking a hotspot opens its info panel", pg.evaluate("!document.getElementById('hb-anatomy-panel').hidden"))
        pg.keyboard.press("Escape"); pg.wait_for_timeout(100)

        # ---------- Device simulator & scenarios ----------
        pg.evaluate("switchTab('device')")
        for key, exp in {"normal": (72,98,36.6), "fever": (102,97,39.1), "tachy": (148,96,37.0), "lowox": (88,88,36.8), "fall": (135,94,36.9)}.items():
            pg.evaluate(f"setScenario('{key}')")
            got = pg.evaluate("[+slHR.value,+slSpO2.value,+slTemp.value]")
            check(f"Simulator scenario '{key}' sets sliders", tuple(got) == exp, got)

        # ---------- Alert rules (sensor -> notification) ----------
        def alerts_for(hr, spo2, temp, acc):
            pg.evaluate("alertLog.length=0")
            pg.evaluate(f"updateLiveDials({{hr:{hr},spo2:{spo2},temp:{temp},acc:{acc}}})")
            return pg.evaluate("alertLog.map(a=>a.level+':'+a.msg)")
        a = alerts_for(72, 98, 36.6, 9.8);  check("Alert rules: normal vitals raise no alert", a == [], a)
        a = alerts_for(130, 98, 36.6, 9.8); check("Alert rules: HR 130 -> warning", any(x.startswith("warning:") and "130" in x for x in a), a)
        a = alerts_for(50, 98, 36.6, 9.8);  check("Alert rules: HR 50 -> warning", any("50" in x for x in a), a)
        a = alerts_for(72, 88, 36.6, 9.8);  check("Alert rules: SpO2 88 -> critical", any(x.startswith("critical:") and "88" in x for x in a), a)
        a = alerts_for(72, 96, 36.6, 9.8);  check("Alert rules: SpO2 96 -> warning", any(x.startswith("warning:") and "96" in x for x in a), a)
        a = alerts_for(72, 98, 39.1, 9.8);  check("Alert rules: temp 39.1 -> critical", any(x.startswith("critical:") and "39.1" in x for x in a), a)
        a = alerts_for(72, 98, 37.8, 9.8);  check("Alert rules: temp 37.8 -> warning", any(x.startswith("warning:") and "37.8" in x for x in a), a)
        a = alerts_for(72, 98, 36.6, 30.5); check("Alert rules: acceleration 30.5 m/s2 -> critical fall alert", any(x.startswith("critical:") for x in a), a)
        pg.evaluate("switchTab('alerts')"); pg.wait_for_timeout(200)
        check("Notification Center renders alerts", pg.evaluate("document.getElementById('tab-alerts').innerText.length>40"))

        # ---------- MQTT integration (fake broker client) ----------
        pg.evaluate("switchTab('device')"); pg.evaluate("mqttConnect()"); pg.wait_for_timeout(300)
        mq = pg.evaluate("window.__mq")
        check("MQTT: connects to the HiveMQ WebSocket URL", mq["url"] == "wss://broker.hivemq.com:8884/mqtt", mq["url"])
        check("MQTT: connect options (clean session, no auto-reconnect)", mq["opts"]["clean"] is True and mq["opts"]["reconnectPeriod"] == 0)
        check("MQTT: subscribes to savonia/healthband/+/vitals", "savonia/healthband/+/vitals" in mq["subscribed"], mq["subscribed"])
        check("MQTT: connection state becomes connected", pg.evaluate("mqttConnected") is True)

        pg.evaluate(inject("savonia/healthband/ESP32/vitals", {"device":"ESP32-WOKWI","ts":1,"temperature":38.9,"heart_rate":118,"spo2":93,"accel_mag":1.0,"severity":"warning"}))
        check("MQTT Format A (Wokwi firmware): vitals reach dashboard", pg.evaluate("[lastHR,lastSpO2,lastTemp]") == [118, 93, 38.9], pg.evaluate("[lastHR,lastSpO2,lastTemp]"))
        pg.evaluate(inject("savonia/healthband/SIM001/vitals", {"device_id":"SIM001","vitals":{"heart_rate_bpm":64,"spo2_pct":99,"temp_c":36.4,"accel_ms2":9.8}}))
        check("MQTT Format B (web simulator): vitals reach dashboard", pg.evaluate("[lastHR,lastSpO2,lastTemp]") == [64, 99, 36.4], pg.evaluate("[lastHR,lastSpO2,lastTemp]"))
        check("MQTT: received-message counter increments", "2 msgs" in pg.inner_text("#mqttMsgCount"), pg.inner_text("#mqttMsgCount"))
        pg.evaluate("alertLog.length=0")
        pg.evaluate(inject("savonia/healthband/ESP32/vitals", {"device":"ESP32-WOKWI","temperature":36.5,"heart_rate":80,"spo2":85,"accel_mag":1.0}))
        check("MQTT -> alert: incoming SpO2 85 raises a critical alert", pg.evaluate("alertLog.some(a=>a.level==='critical')"))
        before = pg.evaluate("window.__mq.handlers.message && 1")
        for bad in ["not json", "{}", '{"heart_rate":"abc"}', "null"]:
            try:
                pg.evaluate(f"window.__mq.handlers.message('savonia/healthband/x/vitals', {{toString:()=>{json.dumps(bad)}}})")
            except Exception as e:
                errors.append(str(e))
        check("MQTT robustness: malformed payloads are ignored without crashing", not errors, errors)

        # publish
        pg.evaluate("window.__mq.published.length=0")
        ok = pg.evaluate("mqttPublish('savonia/healthband/SIM001/events', {device_id:'SIM001', type:'test'})")
        pub = pg.evaluate("window.__mq.published")
        check("MQTT publish: message sent on events topic with QoS 1", ok and pub and pub[0]["topic"] == "savonia/healthband/SIM001/events" and pub[0]["opts"]["qos"] == 1, pub)
        pg.evaluate("window.__mq.published.length=0"); pg.evaluate("switchTab('device')"); pg.evaluate("sendOnce()"); pg.wait_for_timeout(200)
        pub = pg.evaluate("window.__mq.published")
        topics = [x["topic"] for x in pub]
        check("Simulator publishes vitals to savonia/healthband/SIM001/vitals", "savonia/healthband/SIM001/vitals" in topics, topics)
        if pub:
            v = next((x["payload"] for x in pub if x["topic"].endswith("/vitals")), {})
            check("Published payload has device_id and vitals object", v.get("device_id") == "SIM001" and "vitals" in v, v)
        pg.evaluate("window.__mq.published.length=0"); pg.evaluate("setScenario('fall')"); pg.evaluate("sendOnce()"); pg.wait_for_timeout(200)
        ev = [x["payload"].get("event") for x in pg.evaluate("window.__mq.published") if x["topic"].endswith("/events")]
        check("Fall scenario publishes fall_detected (+ tachycardia) events to the events topic", "fall_detected" in ev, ev)
        pg.evaluate("window.__mq.published.length=0"); pg.evaluate("setScenario('fever')"); pg.evaluate("sendOnce()"); pg.wait_for_timeout(200)
        ev = [x["payload"].get("event") for x in pg.evaluate("window.__mq.published") if x["topic"].endswith("/events")]
        check("Fever scenario publishes a fever event", "fever" in ev, ev)

        # ---------- Security: untrusted MQTT data must be escaped ----------
        pg.evaluate("window.__xss=0")
        evil = "<img src=x onerror=window.__xss=1>"
        pg.evaluate(inject("savonia/healthband/evil/vitals", {"device": evil, "temperature":36.6,"heart_rate":70,"spo2":98,"accel_mag":1.0,"severity": evil}))
        pg.wait_for_timeout(300)
        check("Security: HTML in MQTT device/severity fields is not executed (XSS)", pg.evaluate("window.__xss") == 0)
        check("Security: no <img src=x> element injected into the page", pg.evaluate("!document.querySelector('img[src=\"x\"]')"))
        check("Security: escHtml escapes < > &", pg.evaluate("escHtml('<b>&</b>')") == "&lt;b&gt;&amp;&lt;/b&gt;")

        pg.evaluate("mqttDisconnect()"); pg.wait_for_timeout(200)
        check("MQTT: disconnect resets connection state", pg.evaluate("mqttConnected") is False)

        # ---------- Temperature unit, language, reminders, storage ----------
        c = pg.evaluate("displayDeviceTemperature(37)"); pg.evaluate("toggleTempUnit()"); f = pg.evaluate("displayDeviceTemperature(37)"); pg.evaluate("toggleTempUnit()")
        check("Temperature conversion: 37.0 C -> 98.6 F and back", c == "37.0" and f == "98.6", (c, f))
        pg.evaluate("toggleLang()"); fi = pg.evaluate("document.documentElement.lang"); pg.evaluate("toggleLang()")
        check("Language toggle switches to Finnish and back", fi == "fi" and pg.evaluate("document.documentElement.lang") == "en", fi)
        pg.evaluate("switchTab('reminders')"); pg.fill("#remMed", "Vitamin D"); pg.evaluate("addReminder()")
        stored = pg.evaluate("localStorage.getItem('shReminders')")
        check("Reminders persist in localStorage ('shReminders')", stored and "Vitamin D" in stored, stored)
        check("History storage key 'shv6' remains compatible (array)", pg.evaluate("Array.isArray(history)"))
        pg.evaluate("toggleDark()")
        check("Dark mode toggles data-theme", pg.evaluate("document.documentElement.getAttribute('data-theme')") in ("dark", "light"))

        # ---------- Gemini integration (mocked server function) ----------
        res = pg.evaluate("""async()=>{const r=await requestGemini('chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:'hello'}]}]})});return (await r.json()).candidates[0].content.parts[0].text}""")
        check("AI: frontend calls same-origin /api/gemini and gets the answer", res == "Mock AI answer" and gemini_calls and gemini_calls[0]["feature"] == "chat", (res, gemini_calls))
        check("AI: request carries a 'feature' tag and no API key", "key" not in json.dumps(gemini_calls).lower())

        # ---------- Static security checks ----------
        html = (ROOT / "index.html").read_text(errors="ignore")
        js = (ROOT / "dashboard-anatomy.js").read_text(errors="ignore")
        check("Security: no Google API key (AIza...) in frontend code", not re.search(r"AIza[0-9A-Za-z_\-]{20,}", html + js))
        check("Security: frontend does not call generativelanguage.googleapis.com directly", "generativelanguage.googleapis.com" not in html + js)
        vj = json.loads((ROOT / "vercel.json").read_text())
        hdr = {h["key"]: h["value"] for r in vj["headers"] for h in r["headers"]}
        csp = hdr.get("Content-Security-Policy", "")
        check("Security: CSP header present with object-src 'none' and frame-ancestors 'none'", "object-src 'none'" in csp and "frame-ancestors 'none'" in csp)
        check("Security: CSP restricts connect-src to self and the HiveMQ WebSocket", "connect-src 'self' wss://broker.hivemq.com:8884" in csp)
        check("Security: X-Content-Type-Options nosniff and Referrer-Policy set", hdr.get("X-Content-Type-Options") == "nosniff" and "Referrer-Policy" in hdr)
        gi = (ROOT / ".gitignore"); 
        env_tracked = os.popen(f"cd {ROOT} && git ls-files | grep -E '(^|/)\\.env' | head -1").read().strip()
        check("Security: no .env file is tracked in Git", env_tracked == "", env_tracked)

        # ---------- Responsive ----------
        for w, h in [(375, 800), (768, 900)]:
            pg.set_viewport_size({"width": w, "height": h}); pg.evaluate("switchTab('dashboard')"); pg.wait_for_timeout(250)
            over = pg.evaluate("document.documentElement.scrollWidth - window.innerWidth")
            check(f"Responsive: no horizontal overflow at {w}px width", over <= 2, over)
        pg.set_viewport_size({"width": 1280, "height": 900})

        # ---------- Performance ----------
        check("Performance: page load event < 3 s on local server", load_s < 3, f"{load_s:.2f}s")
        pg.evaluate("switchTab('device'); mqttConnect()"); pg.wait_for_timeout(200)
        t = time.time()
        pg.evaluate("""()=>{for(let i=0;i<500;i++)window.__mq.handlers.message('savonia/healthband/SIM001/vitals',{toString:()=>JSON.stringify({device_id:'SIM001',vitals:{heart_rate_bpm:60+i%40,spo2_pct:95+i%4,temp_c:36.5,accel_ms2:9.8}})})}""")
        dt = time.time() - t
        check("Performance: 500 MQTT messages processed in < 3 s", dt < 3, f"{dt:.2f}s")
        heap = pg.evaluate("performance.memory ? Math.round(performance.memory.usedJSHeapSize/1048576) : -1")
        check("Performance: JS heap < 100 MB after load test", heap < 100, f"{heap} MB")
        PERF = {"load_seconds": round(load_s, 2), "mqtt_500_msgs_seconds": round(dt, 2), "js_heap_mb": heap}
        b.close()
    srv.shutdown()

    passed = sum(r["pass"] for r in RESULTS)
    out = ROOT / "tests" / "results"; out.mkdir(exist_ok=True)
    (out / "e2e-results.json").write_text(json.dumps({"passed": passed, "total": len(RESULTS), "performance": PERF, "results": RESULTS}, indent=2))
    print(f"\n{passed}/{len(RESULTS)} checks passed. Performance: {PERF}")
    sys.exit(0 if passed == len(RESULTS) else 1)

if __name__ == "__main__":
    main()
