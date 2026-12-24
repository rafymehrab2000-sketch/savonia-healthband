"""A small in-memory stand-in for the parts of Supabase that accounts.js uses.

It mimics Supabase Auth (/auth/v1: signup, token, user, recover, resend, logout) and the REST API
(/rest/v1: user_data, profiles, watch_readings, rpc/delete_my_account), including the per-user
isolation that Row Level Security enforces in the real database (supabase/tests/rls_test.sql tests
the real policies). Test-only helpers under /__test/ hand out the email links a real inbox would get.
"""
import json, secrets, threading, time, uuid
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, quote

API_KEY = "sb_publishable_TEST_0123456789abcdefghij"

class Store:
    def __init__(self):
        self.lock = threading.Lock()
        self.users = {}        # email -> {id, email, password, confirmed, meta, created}
        self.tokens = {}       # access token -> user id
        self.refresh = {}      # refresh token -> user id
        self.links = {}        # email -> {"signup"|"recovery": hash}
        self.user_data = {}    # (uid, key) -> value
        self.readings = {}     # uid -> {recorded_at: row}
        self.log = []          # (method, path, has_auth)
        self.refresh_calls = 0
        self.google_next = ("sanna@gmail.com", "Sanna Korhonen")

    def by_id(self, uid):
        return next((u for u in self.users.values() if u["id"] == uid), None)

    def session(self, u, ttl=3600):
        at, rt = secrets.token_hex(16), secrets.token_hex(16)
        self.tokens[at] = u["id"]; self.refresh[rt] = u["id"]
        return {"access_token": at, "refresh_token": rt, "token_type": "bearer", "expires_in": ttl,
                "expires_at": int(time.time()) + ttl, "user": self.public_user(u)}

    @staticmethod
    def public_user(u):
        prov = u.get("provider", "email")
        return {"id": u["id"], "email": u["email"], "user_metadata": u["meta"],
                "app_metadata": {"provider": prov, "providers": [prov]}, "identities": [{"provider": prov}]}

    def link_hash(self, u, kind):
        s = self.session(u)
        return f"#access_token={s['access_token']}&expires_at={s['expires_at']}&expires_in=3600&refresh_token={s['refresh_token']}&token_type=bearer&type={kind}"

STORE = Store()

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "apikey, authorization, content-type, prefer, accept, range")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Expose-Headers", "Content-Range")

    def reply(self, code, body=None, headers=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(code); self.cors()
        if body is not None: self.send_header("Content-Type", "application/json")
        for k, v in (headers or {}).items(): self.send_header(k, v)
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204); self.cors(); self.end_headers()

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"null") if n else None

    def uid(self):
        auth = self.headers.get("Authorization", "")
        return STORE.tokens.get(auth[7:]) if auth.startswith("Bearer ") else None

    def route(self, method):
        u = urlparse(self.path); q = parse_qs(u.query); path = u.path
        if path.startswith("/__test/"):
            return self.test_helper(path, q)
        if path == "/auth/v1/authorize":   # browser navigation: no apikey header, like real Supabase
            STORE.log.append((method, self.path, False))
            if (q.get("provider") or [""])[0] != "google": return self.reply(400, {"msg": "Unsupported provider"})
            email, name = STORE.google_next
            with STORE.lock:
                u = STORE.users.get(email)
                if not u:
                    u = {"id": str(uuid.uuid4()), "email": email, "password": None, "confirmed": True, "provider": "google",
                         "meta": {"full_name": name, "display_name": name, "email": email}, "consent": None,
                         "created": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
                    STORE.users[email] = u
                h = STORE.link_hash(u, "").replace("&type=", "")
            target = (q.get("redirect_to") or ["/"])[0] + h
            self.send_response(302); self.send_header("Location", target); self.send_header("Content-Length", "0"); self.end_headers(); return
        STORE.log.append((method, self.path, bool(self.headers.get("Authorization"))))
        if self.headers.get("apikey") != API_KEY:
            return self.reply(401, {"message": "Invalid API key"})
        with STORE.lock:
            if path.startswith("/auth/v1/"): return self.auth(method, path[9:], q)
            if path.startswith("/rest/v1/"): return self.rest(method, path[9:], q)
        self.reply(404, {"message": "not found"})

    do_GET = lambda self: self.route("GET")
    do_POST = lambda self: self.route("POST")
    do_PUT = lambda self: self.route("PUT")
    do_PATCH = lambda self: self.route("PATCH")
    do_DELETE = lambda self: self.route("DELETE")

    def test_helper(self, path, q):
        email = (q.get("email") or [""])[0]
        if path == "/__test/link":
            kind = (q.get("type") or ["signup"])[0]
            u = STORE.users.get(email)
            if not u: return self.reply(404, {})
            if kind == "signup": u["confirmed"] = True
            return self.reply(200, {"hash": STORE.link_hash(u, kind)})
        if path == "/__test/state":
            uid = STORE.users[email]["id"] if email in STORE.users else None
            return self.reply(200, {
                "exists": uid is not None,
                "user_data": {k: v for (i, k), v in STORE.user_data.items() if i == uid},
                "readings": len(STORE.readings.get(uid, {})),
                "refresh_calls": STORE.refresh_calls,
                "consent": bool(STORE.users[email].get("consent")) if email in STORE.users else None,
                "log": STORE.log[-400:],
            })
        if path == "/__test/google":
            STORE.google_next = (email, (q.get("name") or [""])[0])
            return self.reply(200, {})
        if path == "/__test/expire":
            STORE.tokens.clear()   # every access token becomes invalid (refresh tokens still work)
            return self.reply(200, {})
        self.reply(404, {})

    # ----- Supabase Auth -----
    def auth(self, method, ep, q):
        b = self.body() or {}
        if ep == "signup" and method == "POST":
            email, pw = (b.get("email") or "").lower(), b.get("password") or ""
            if len(pw) < 6: return self.reply(422, {"code": 422, "error_code": "weak_password", "msg": "Password should be at least 6 characters."})
            if email in STORE.users and STORE.users[email]["confirmed"]:
                u = STORE.users[email]   # real Supabase: obfuscated user with no identities
                return self.reply(200, {"id": str(uuid.uuid4()), "email": email, "identities": []})
            meta = b.get("data") or {}
            if meta.get("health_data_consent") != "true":   # profiles.health_data_consent_at NOT NULL
                return self.reply(500, {"code": 500, "error_code": "unexpected_failure", "msg": "Database error saving new user"})
            u = {"id": str(uuid.uuid4()), "email": email, "password": pw, "confirmed": False, "meta": meta,
                 "created": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "consent": time.time(), "provider": "email"}
            STORE.users[email] = u
            return self.reply(200, {"id": u["id"], "email": email, "identities": [{"provider": "email"}], "confirmation_sent_at": u["created"]})
        if ep == "token" and method == "POST":
            grant = (q.get("grant_type") or [""])[0]
            if grant == "password":
                u = STORE.users.get((b.get("email") or "").lower())
                if not u or u["password"] != b.get("password"):
                    return self.reply(400, {"code": 400, "error_code": "invalid_credentials", "msg": "Invalid login credentials"})
                if not u["confirmed"]:
                    return self.reply(400, {"code": 400, "error_code": "email_not_confirmed", "msg": "Email not confirmed"})
                return self.reply(200, STORE.session(u))
            if grant == "refresh_token":
                STORE.refresh_calls += 1
                uid = STORE.refresh.pop(b.get("refresh_token"), None)
                u = STORE.by_id(uid) if uid else None
                if not u: return self.reply(400, {"code": 400, "error_code": "refresh_token_not_found", "msg": "Invalid Refresh Token"})
                return self.reply(200, STORE.session(u))
        uid = self.uid()
        if ep == "user":
            u = STORE.by_id(uid) if uid else None
            if not u: return self.reply(401, {"code": 401, "msg": "invalid JWT"})
            if method == "PUT":
                if b.get("password") == u["password"]: return self.reply(422, {"error_code": "same_password", "msg": "New password should be different from the old password."})
                u["password"] = b.get("password")
            return self.reply(200, STORE.public_user(u))
        if ep == "recover" and method == "POST":
            return self.reply(200, {})
        if ep == "resend" and method == "POST":
            return self.reply(200, {})
        if ep.startswith("logout"):
            auth = self.headers.get("Authorization", "")[7:]
            STORE.tokens.pop(auth, None)
            return self.reply(204)
        self.reply(404, {"msg": "unknown auth endpoint " + ep})

    # ----- REST (PostgREST) with RLS semantics -----
    def rest(self, method, table, q):
        uid = self.uid()
        if not uid:
            return self.reply(401, {"code": "PGRST301", "message": "JWT expired"} if self.headers.get("Authorization") else {"code": "42501", "message": "permission denied"})
        u = STORE.by_id(uid)
        prefer = self.headers.get("Prefer", "")
        consent = bool(u.get("consent"))
        if table in ("user_data", "watch_readings") and not consent:   # has_health_consent() in the policies
            if method == "GET": return self.reply(200, [], {"Content-Range": "*/0"} if "count=exact" in prefer else {})
            return self.reply(403, {"code": "42501", "message": "new row violates row-level security policy"})
        if table == "rpc/give_health_data_consent" and method == "POST":
            u["consent"] = u.get("consent") or time.time()
            return self.reply(200, "2026-12-25T00:00:00Z")
        if table == "rpc/my_daily_readings" and method == "POST":
            if not consent: return self.reply(200, [])
            days = defaultdict(list)
            for r in STORE.readings.get(uid, {}).values(): days[r["recorded_at"][:10]].append(r)
            out = []
            for d, rs in sorted(days.items(), reverse=True):
                hr = [r["heart_rate"] for r in rs if r.get("heart_rate") is not None]
                hv = [r["hrv_rmssd"] for r in rs if r.get("hrv_rmssd") is not None]
                sp = [r["spo2"] for r in rs if r.get("spo2") is not None]
                out.append({"day": d, "readings": len(rs), "avg_hr": round(sum(hr) / len(hr)) if hr else None,
                            "min_hr": min(hr) if hr else None, "max_hr": max(hr) if hr else None,
                            "avg_hrv": round(sum(hv) / len(hv)) if hv else None, "avg_spo2": round(sum(sp) / len(sp)) if sp else None,
                            "avg_temp": None, "devices": ", ".join(sorted({r.get("device") or "" for r in rs}))})
            return self.reply(200, out)
        if table == "user_data":
            if method == "GET":
                return self.reply(200, [{"key": k, "value": v, "updated_at": "now"} for (i, k), v in STORE.user_data.items() if i == uid])
            if method == "POST":
                rows = self.body()
                for r in rows:
                    if r.get("user_id", uid) != uid:
                        return self.reply(403, {"code": "42501", "message": "new row violates row-level security policy"})
                    if r["key"] not in ("history", "reminders", "prefs"): return self.reply(400, {"code": "23514"})
                    STORE.user_data[(uid, r["key"])] = r["value"]
                return self.reply(201 if "return=minimal" in prefer else 201, None if "return=minimal" in prefer else rows)
        if table == "profiles":
            if method == "GET":
                return self.reply(200, [{"display_name": u["meta"].get("display_name") or None,
                                         "health_data_consent_at": "2026-12-24T20:00:00Z" if u.get("consent") else None, "created_at": u["created"]}])
            if method == "PATCH":
                u["meta"]["display_name"] = (self.body() or {}).get("display_name")
                return self.reply(204)
        if table == "watch_readings":
            mine = STORE.readings.setdefault(uid, {})
            if method == "POST":
                for r in self.body():
                    if r.get("user_id", uid) != uid: return self.reply(403, {"code": "42501"})
                    hr = r.get("heart_rate")
                    if hr is not None and not 25 <= hr <= 240: return self.reply(400, {"code": "23514"})
                    mine.setdefault(r["recorded_at"], r)   # ignore-duplicates
                return self.reply(201)
            if method == "GET":
                rows = sorted(mine.values(), key=lambda r: r["recorded_at"], reverse="recorded_at.desc" in self.path)
                off = int((q.get("offset") or ["0"])[0]); lim = int((q.get("limit") or ["1000"])[0])
                page = [{k: v for k, v in r.items() if k != "user_id"} for r in rows[off:off + lim]]
                h = {"Content-Range": f"0-{max(0, len(page) - 1)}/{len(rows)}"} if "count=exact" in prefer else {}
                return self.reply(200, page, h)
        if table == "rpc/delete_my_account" and method == "POST":
            STORE.users.pop(u["email"], None)
            for k in [k for k in STORE.user_data if k[0] == uid]: del STORE.user_data[k]
            STORE.readings.pop(uid, None)
            for t in [t for t, i in STORE.tokens.items() if i == uid]: del STORE.tokens[t]
            return self.reply(204)
        self.reply(404, {"message": "unknown table " + table})

def start():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"
