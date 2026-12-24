#!/usr/bin/env python3
"""End-to-end checks for HealthBand accounts (sign-up, email confirmation, per-user saved data).

Run:  python3 tests/e2e/run_accounts_e2e.py     (needs: pip install playwright && playwright install chromium)

Supabase is replaced by tests/e2e/mock_supabase.py, an in-memory server that speaks the same Auth and
REST API and keeps users apart the way Row Level Security does. The real database policies are tested
separately in supabase/tests/rls_test.sql. Email links are fetched from the mock instead of an inbox.
"""
import json, os, sys, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).parent))
import mock_supabase as mock
from run_watch_e2e import serve, FAKE_BT

ROOT = Path(__file__).resolve().parents[2]
RESULTS = []

def check(name, cond, detail=""):
    RESULTS.append({"name": name, "pass": bool(cond), "detail": str(detail)})
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))

def mget(api, path):
    return json.loads(urllib.request.urlopen(api + path).read())

A = ("aino@example.fi", "Kuopio2026band")
B = ("mikko@example.fi", "Mikkeli2027band")

def main():
    srv, base = serve()
    msrv, api = mock.start()
    cfg = f"window.HB_CONFIG={{supabaseUrl:'{api}',supabaseKey:'{mock.API_KEY}',google:true}};"
    seen_notice = "try{localStorage.setItem('hbStorageNotice','1')}catch(e){}"
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=os.environ.get("CHROME") or None, args=["--no-sandbox"])
        ctx = b.new_context(viewport={"width": 1280, "height": 900}, accept_downloads=True)
        ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith((base, api)) else r.abort())
        ctx.add_init_script(cfg + seen_notice + FAKE_BT)
        pg = ctx.new_page()
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        dialog_opened = []
        pg.on("dialog", lambda d: (dialog_opened.append(d.message), d.dismiss()))

        # ---- guest data exists before any account ----
        pg.goto(base + "/index.html"); pg.wait_for_timeout(700)
        check("top bar shows a Sign in button", "Sign in" in pg.inner_text("#acctBtn"))
        pg.evaluate("""history.unshift({time:'1.12.2026 10:00',severity:'low',symptoms:'headache'});
                       history.unshift({time:'2.12.2026 11:00',severity:'medium',symptoms:'cough'});
                       localStorage.setItem('shv6',JSON.stringify(history));""")

        # ---- sign-up validation ----
        pg.click("#acctBtn"); pg.wait_for_timeout(200)
        check("dialog opens on the sign-in view", pg.inner_text("#acctTitle") == "Sign in")
        pg.click("[data-view=signup]")
        pg.fill("#acctEmail", A[0]); pg.fill("#acctPassword", "short")
        pg.check("#acctConsent"); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(200)
        check("weak password is refused before anything is sent", "8 characters" in pg.inner_text(".acct-flash"), pg.inner_text("#acctBody")[:200])
        pg.fill("#acctPassword", A[1]); pg.uncheck("#acctConsent"); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(200)
        check("sign-up without health-data consent is refused", "consent" in pg.inner_text(".acct-flash").lower())
        pg.fill("#acctName", "Aino Virtanen"); pg.check("#acctConsent"); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(600)
        check("valid sign-up asks the user to confirm their email", pg.inner_text("#acctTitle") == "Check your email", pg.inner_text("#acctTitle"))
        check("password never appears in a URL", not any(A[1] in path for _, path, _ in mget(api, "/__test/state?email=" + A[0])["log"]))

        # ---- sign-in before confirming ----
        pg.click("[data-view=signin]")
        pg.fill("#acctEmail", A[0]); pg.fill("#acctPassword", A[1]); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(500)
        check("sign-in before email confirmation explains what to do", "Confirm your email" in pg.inner_text(".acct-flash"), pg.inner_text("#acctBody")[:150])
        pg.fill("#acctPassword", "WrongPass99"); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(400)
        check("wrong password gives a clear message", "Wrong email or password" in pg.inner_text(".acct-flash"))

        # ---- open the confirmation link ----
        link = mget(api, "/__test/link?type=signup&email=" + A[0])["hash"]
        pg.goto(base + "/index.html" + link); pg.wait_for_timeout(1200)
        check("confirmation link removes the tokens from the address bar", "access_token" not in pg.url, pg.url)
        check("first sign-in offers to add this browser's guest data", "Add this device" in pg.inner_text("#acctTitle"), pg.inner_text("#acctTitle"))
        check("the offer counts the guest data", "2 health check" in pg.inner_text("#acctBody"))
        pg.click("[data-act=import-yes]"); pg.wait_for_timeout(1200)
        st = mget(api, "/__test/state?email=" + A[0])
        check("guest history is saved to Aino's account", len(st["user_data"].get("history", [])) == 2, st["user_data"].keys())
        check("account view shows name and email", "Aino Virtanen" in pg.inner_text("#acctBody") and A[0] in pg.inner_text("#acctBody"))
        check("top bar shows Aino's initials", pg.inner_text("#acctBtn .acct-avatar") == "AV", pg.inner_text("#acctBtn"))
        pg.click(".acct-x")

        # ---- data saves to the account ----
        pg.evaluate("switchTab('reminders')") if pg.evaluate("typeof switchTab==='function'") else None
        pg.evaluate("document.getElementById('remMed').value='Ibuprofen 400 mg';document.getElementById('remTime').value='08:00';addReminder();")
        pg.evaluate("saveHistory({severity:'high'},30,'female')")
        pg.evaluate("toggleLang()")
        pg.wait_for_timeout(1800)
        st = mget(api, "/__test/state?email=" + A[0])
        check("new reminder saved to the account", any(r.get("med") == "Ibuprofen 400 mg" for r in st["user_data"].get("reminders", [])), st["user_data"].get("reminders"))
        check("new health check saved to the account", len(st["user_data"].get("history", [])) == 3)
        check("language preference saved to the account", st["user_data"].get("prefs", {}).get("lang") == "fi", st["user_data"].get("prefs"))
        pg.evaluate("toggleLang()"); pg.wait_for_timeout(1500)

        # ---- smartwatch readings save to the account ----
        pg.evaluate("switchTab('device')"); pg.wait_for_timeout(200)
        pg.click("#watchBtnConnect"); pg.wait_for_timeout(3300)
        pg.evaluate("HBAccount.flush()"); pg.wait_for_timeout(600)
        n = mget(api, "/__test/state?email=" + A[0])["readings"]
        check("real smartwatch readings are saved to the account", n >= 2, n)
        pg.click("#watchBtnDisconnect")

        # ---- an expired access token is refreshed transparently ----
        urllib.request.urlopen(api + "/__test/expire")
        pg.evaluate("saveHistory({severity:'low'},30,'female')"); pg.wait_for_timeout(2000)
        st = mget(api, "/__test/state?email=" + A[0])
        check("expired session is refreshed and the save still succeeds", st["refresh_calls"] >= 1 and len(st["user_data"]["history"]) == 4, (st["refresh_calls"], len(st["user_data"]["history"])))

        # ---- reload keeps you signed in and reloads from the account ----
        pg.evaluate("localStorage.removeItem('shv6')")
        pg.reload(); pg.wait_for_timeout(1500)
        check("after reload the user is still signed in", pg.evaluate("HBAccount.signedIn"))
        check("after reload history comes back from the account", pg.evaluate("history.length") == 4, pg.evaluate("history.length"))

        # ---- second tab follows sign-out ----
        pg2 = ctx.new_page(); pg2.goto(base + "/index.html"); pg2.wait_for_timeout(1200)
        check("a second tab shares the session", pg2.evaluate("HBAccount.signedIn"))

        # ---- export ----
        pg.click("#acctBtn"); pg.wait_for_timeout(700)
        check("account view shows the saved reading count", pg.inner_text("#acctReadings").split(" ")[0].isdigit(), pg.inner_text("#acctReadings"))
        pg.locator("summary", has_text="Your data").click()
        with pg.expect_download() as d:
            pg.click("[data-act=export]")
        exp = json.loads(Path(d.value.path()).read_text())
        check("data export contains history, reminders and watch readings",
              len(exp["health_history"]) == 4 and len(exp["reminders"]) == 1 and len(exp["smartwatch_readings"]) >= 2 and exp["account"]["email"] == A[0])

        # ---- sign out removes health data from the device ----
        pg.click("[data-act=signout]"); pg.wait_for_timeout(800)
        check("sign-out clears health data from this browser",
              pg.evaluate("history.length===0&&reminders.length===0&&!localStorage.getItem('shv6')&&!localStorage.getItem('hbSession')"))
        check("top bar is back to Sign in", "Sign in" in pg.inner_text("#acctBtn"))
        pg2.wait_for_timeout(500)
        check("the other tab is signed out too", pg2.evaluate("!HBAccount.signedIn&&history.length===0"))
        pg2.close()

        # ---- a second user on the same browser sees nothing of the first ----
        pg.click("#acctBtn"); pg.click("[data-view=signup]")
        pg.fill("#acctEmail", B[0]); pg.fill("#acctPassword", B[1]); pg.check("#acctConsent")
        pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(500)
        pg.goto(base + "/index.html" + mget(api, "/__test/link?type=signup&email=" + B[0])["hash"]); pg.wait_for_timeout(1200)
        check("no import offer for a fresh browser state", "Your account" in pg.inner_text("#acctTitle"), pg.inner_text("#acctTitle"))
        check("Mikko sees none of Aino's history or reminders", pg.evaluate("history.length===0&&reminders.length===0"))
        check("Mikko's account starts with no readings", "0" == pg.inner_text("#acctReadings").split(" ")[0] or pg.wait_for_timeout(500) or pg.inner_text("#acctReadings").startswith("0"))
        pg.click("[data-act=signout]"); pg.wait_for_timeout(600)

        # ---- password reset ----
        pg.click("#acctBtn"); pg.click("[data-view=forgot]")
        pg.fill("#acctEmail", A[0]); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(400)
        check("reset request does not reveal whether the account exists", "If an account exists" in pg.inner_text(".acct-flash"))
        pg.goto("about:blank"); pg.goto(base + "/index.html" + mget(api, "/__test/link?type=recovery&email=" + A[0])["hash"]); pg.wait_for_timeout(1200)
        check("recovery link opens the new-password form", pg.inner_text("#acctTitle") == "Choose a new password", pg.inner_text("#acctTitle"))
        pg.fill("#acctPassword", "NewKuopio2027"); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(600)
        check("new password is saved", "Password changed" in pg.inner_text(".acct-flash"))
        pg.click("[data-act=signout]"); pg.wait_for_timeout(600)
        pg.click("#acctBtn")
        pg.fill("#acctEmail", A[0]); pg.fill("#acctPassword", "NewKuopio2027"); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(1200)
        check("sign-in works with the new password and restores Aino's data", pg.evaluate("HBAccount.signedIn&&history.length===4&&reminders.length===1"),
              pg.evaluate("[HBAccount.signedIn,history.length,reminders.length]"))

        # ---- delete account ----
        pg.locator("summary", has_text="Delete account").click()
        pg.fill("#acctDelConfirm", "someone@else.fi"); pg.click("#acctDelForm button[type=submit]"); pg.wait_for_timeout(300)
        check("deletion needs the account's own email typed in", "does not match" in pg.inner_text(".acct-flash") and mget(api, "/__test/state?email=" + A[0])["exists"])
        pg.locator("summary", has_text="Delete account").click() if not pg.locator("#acctDeleteSection").evaluate("e=>e.open") else None
        pg.fill("#acctDelConfirm", A[0]); pg.click("#acctDelForm button[type=submit]"); pg.wait_for_timeout(800)
        st = mget(api, "/__test/state?email=" + A[0])
        check("deleting the account removes it and its data on the server", not st["exists"] and st["readings"] == 0)
        check("after deletion the browser is signed out and empty", pg.evaluate("!HBAccount.signedIn&&history.length===0"))
        check("no native confirm() pop-ups are used", not dialog_opened, dialog_opened)

        # ---- Google sign-in: consent first, nothing saved before it ----
        urllib.request.urlopen(api + "/__test/google?email=sanna%40gmail.com&name=Sanna%20Korhonen")
        pg.goto(base + "/index.html"); pg.wait_for_timeout(700)
        pg.click("#acctBtn"); pg.wait_for_timeout(200)
        check("sign-in offers Continue with Google", pg.locator("[data-act=google]").is_visible())
        check("sign-in links to privacy policy and terms", pg.locator("#acctBody a[href='privacy.html']").count() >= 1 and pg.locator("#acctBody a[href='terms.html']").count() >= 1)
        with pg.expect_navigation():
            pg.click("[data-act=google]")
        pg.wait_for_timeout(1500)
        check("returning from Google signs the user in and removes tokens from the URL", pg.evaluate("HBAccount.signedIn") and "access_token" not in pg.url, pg.url)
        check("first Google sign-in asks for health-data consent", pg.inner_text("#acctTitle") == "One more step", pg.inner_text("#acctTitle"))
        pg.evaluate("saveHistory({severity:'low'},30,'female')"); pg.wait_for_timeout(1500)
        check("nothing is saved to a Google account before consent", "history" not in mget(api, "/__test/state?email=sanna@gmail.com")["user_data"])
        pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(300)
        check("consent step needs the box ticked", "Tick the box" in pg.inner_text(".acct-flash"))
        pg.check("#acctConsent"); pg.click("#acctForm button[type=submit]"); pg.wait_for_timeout(1200)
        st = mget(api, "/__test/state?email=sanna@gmail.com")
        check("the check made before consent is offered for import, not saved silently", pg.inner_text("#acctTitle") == "Add this device's data?" and "history" not in st["user_data"])
        pg.click("[data-act=import-yes]"); pg.wait_for_timeout(1200)
        st = mget(api, "/__test/state?email=sanna@gmail.com")
        check("agreeing records consent and opens the account", st["consent"] and pg.inner_text("#acctTitle") == "Your account", (st["consent"], pg.inner_text("#acctTitle")))
        check("Google name is used for the account", "Sanna Korhonen" in pg.inner_text("#acctBody") and pg.inner_text("#acctBtn .acct-avatar") == "SK")
        check("Google accounts see that Google manages the password", pg.locator("#acctPwForm").get_attribute("hidden") is not None)
        pg.click(".acct-x")
        pg.evaluate("saveHistory({severity:'medium',severityLabel:'Medium',symptoms:'sore throat'},30,'female')"); pg.wait_for_timeout(1600)
        check("after consent the Google user's data is saved", len(mget(api, "/__test/state?email=sanna@gmail.com")["user_data"].get("history", [])) >= 1)
        pg.evaluate("switchTab('device')"); pg.wait_for_timeout(200)
        pg.click("#watchBtnConnect"); pg.wait_for_timeout(3300)
        pg.evaluate("HBAccount.flush()"); pg.wait_for_timeout(600); pg.click("#watchBtnDisconnect")

        # ---- My saved data ----
        pg.click("#acctBtn"); pg.wait_for_timeout(300)
        pg.locator("summary", has_text="My saved data").click(); pg.wait_for_timeout(900)
        body = pg.inner_text("#acctMyData")
        check("My saved data lists previous health checks", pg.locator("#acctMyData .acct-list li").count() >= 2 and "Moderate" in body, body[:200])
        check("My saved data shows the daily smartwatch history", pg.locator("#acctDaily table tbody tr").count() >= 1 and pg.inner_text("#acctDaily tbody tr td:nth-child(2)") in ("72", "73", "74", "75"),
              pg.inner_text("#acctDaily")[:200])
        pg.click("[data-act=open-history]"); pg.wait_for_timeout(400)
        check("Open full history goes to the history list", pg.evaluate("document.getElementById('histCard').style.display") == "block")
        pg.click("#acctBtn"); pg.click("[data-act=signout]"); pg.wait_for_timeout(700)

        # ---- declining consent deletes the new Google account ----
        urllib.request.urlopen(api + "/__test/google?email=olli%40gmail.com&name=Olli%20M")
        pg.click("#acctBtn")
        with pg.expect_navigation():
            pg.click("[data-act=google]")
        pg.wait_for_timeout(1500)
        pg.click("[data-act=consent-no]"); pg.wait_for_timeout(800)
        check("declining consent deletes the new account and signs out", not mget(api, "/__test/state?email=olli@gmail.com")["exists"] and not pg.evaluate("HBAccount.signedIn"))

        # ---- reloading with an unconsented Google session asks again ----
        urllib.request.urlopen(api + "/__test/google?email=aada%40gmail.com&name=Aada")
        pg.click("#acctBtn")
        with pg.expect_navigation():
            pg.click("[data-act=google]")
        pg.wait_for_timeout(1500)
        pg.reload(); pg.wait_for_timeout(1500)
        check("an unconsented session gets the consent step again after reload", pg.evaluate("document.getElementById('acctDlg').open") and pg.inner_text("#acctTitle") == "One more step")
        pg.click("[data-act=consent-no]"); pg.wait_for_timeout(700)

        # ---- Finnish UI ----
        pg.evaluate("toggleLang()"); pg.click("#acctBtn"); pg.wait_for_timeout(200)
        check("account dialog is translated to Finnish", pg.inner_text("#acctTitle") == "Kirjaudu sisään", pg.inner_text("#acctTitle"))
        pg.evaluate("HBAccount.close();toggleLang()")

        # ---- storage notice ----
        n = b.new_context()
        n.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base) else r.abort())
        np_ = n.new_page(); np_.goto(base + "/index.html"); np_.wait_for_timeout(600)
        check("first visit shows the essential-storage notice", np_.locator("#storageNote").is_visible())
        check("the notice says there are no tracking cookies and links the policy",
              "tracking" in np_.inner_text("#storageNote") and np_.locator("#storageNote a[href='privacy.html']").count() == 1)
        np_.click("#storageNoteOk"); np_.reload(); np_.wait_for_timeout(500)
        check("the notice stays dismissed after reload", not np_.locator("#storageNote").is_visible())
        # ---- privacy policy and terms pages ----
        np_.goto(base + "/privacy.html"); np_.wait_for_timeout(300)
        check("privacy policy page loads", np_.inner_text("h1:visible") == "Privacy policy")
        check("privacy policy names the controller, EU storage, Google and deletion",
              all(k in np_.inner_text("article[lang=en]") for k in ["Data controller", "Ireland", "Continue with Google", "Delete account", "tietosuoja.fi"]))
        np_.click("[data-lang=fi]")
        check("privacy policy switches to Finnish", np_.inner_text("h1:visible") == "Tietosuojaseloste")
        np_.goto(base + "/terms.html"); np_.wait_for_timeout(300)
        check("terms page loads (follows the chosen language) and says it is not medical advice",
              np_.inner_text("h1:visible") in ("Terms of use", "Käyttöehdot") and ("112" in np_.inner_text("article:visible")))
        n.close()

        # ---- no configuration: guest mode only ----
        g = b.new_context()
        g.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base) else r.abort())
        g.add_init_script("window.HB_CONFIG={supabaseUrl:'',supabaseKey:''};")
        gp = g.new_page(); gp.goto(base + "/index.html"); gp.wait_for_timeout(600)
        gp.click("#acctBtn"); gp.wait_for_timeout(200)
        check("without configuration the app explains that accounts are not set up", "not set up" in gp.inner_text("#acctBody"))
        check("guest saving still works without configuration", gp.evaluate("saveHistory({severity:'low'},30,'x'),JSON.parse(localStorage.getItem('shv6')).length===1"))
        g.close()

        # ---- mobile layout ----
        m = b.new_context(viewport={"width": 375, "height": 740})
        m.route("**/*", lambda r: r.continue_() if r.request.url.startswith((base, api)) else r.abort())
        m.add_init_script(cfg + seen_notice)
        mp = m.new_page(); mp.goto(base + "/index.html"); mp.wait_for_timeout(600)
        mp.click("#acctBtn"); mp.wait_for_timeout(200)
        box = mp.locator(".acct-card").bounding_box()
        check("account dialog fits a 375 px phone screen", box and box["x"] >= 0 and box["x"] + box["width"] <= 375, box)
        check("no horizontal overflow on mobile", mp.evaluate("document.documentElement.scrollWidth<=375"))
        m.close()

        check("no JavaScript errors", not errors, errors[:3])
        b.close()
    srv.shutdown(); msrv.shutdown()
    passed = sum(r["pass"] for r in RESULTS)
    print(f"\n{passed}/{len(RESULTS)} account checks passed")
    (ROOT / "tests" / "results" / "accounts-e2e-results.json").write_text(json.dumps(RESULTS, indent=2))
    sys.exit(0 if passed == len(RESULTS) else 1)

if __name__ == "__main__":
    main()
