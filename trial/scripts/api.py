#!/usr/bin/env python3
# ============================================================
#  PW Orders Intelligence Hub — Trino API server
#  File: scripts/api.py
#
#  PURPOSE:
#    Serves the dashboard's order rows over HTTP by querying
#    Trino on demand, instead of embedding a giant data.js.
#    The frontend (VITE_DATA_SOURCE="api") fetches from here.
#
#    Reuses the Trino connection, query builder and row
#    transform from scripts/dbm.py — so the JSON returned is
#    exactly the shape the dashboard already expects (including
#    order_status_group / item_status_group).
#
#  ENDPOINTS:
#    GET /api/v1/health
#        -> {"status":"ok", ...}
#    GET /api/v1/orders?days=<N>&limit=<M>
#        -> {"data":[ {row}, ... ], "meta":{...}}
#        days  : only last N days (0 = all). Default API_DEFAULT_DAYS.
#        limit : max rows. Clamped to API_MAX_LIMIT (protects the browser).
#
#  RUN:
#    python scripts/api.py            # listens on API_HOST:API_PORT
#    npm run api                      # same, via package.json
#
#  CONFIG (env vars, all optional):
#    API_HOST            default 127.0.0.1 (localhost only; set 0.0.0.0 to expose)
#    API_PORT            default 8000
#    API_DEFAULT_DAYS    default 7      (window served when ?days omitted)
#    API_MAX_LIMIT       default 100000 (hard row cap per response)
#    API_CACHE_TTL       default 300    (seconds to cache a (days,limit) result)
#    API_ALLOWED_ORIGINS default localhost dev origins. Comma-separated list of
#                        browser origins allowed via CORS, e.g.
#                        "https://pw-orders-dashboard.vercel.app". Use "*" to
#                        allow any origin (convenient for local dev only).
#    TRINO_HOST / TRINO_PORT / TRINO_USER / TRINO_PASSWORD / TRINO_CATALOG
#                        (see scripts/dbm.py — connection overrides)
#
#  PREREQUISITE:
#    pip install -r scripts/requirements.txt   (only `trino`; the rest is stdlib)
# ============================================================

import os
import sys
import gzip
import json
import re
import time
import hmac
import base64
import hashlib
import threading
import datetime
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# Make `import dbm` work no matter what cwd the server is launched from.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dbm        # reuse trino_prod_conn / build_query / transform_row
import aggregate  # in-memory aggregation engine
import fastpath   # DuckDB-over-Parquet accelerator for the heavy parts
import b2b_sheet  # TEMPORARY: B2B channels sourced from a Google Sheet
import batches    # Batches Info page (online batches: enrollments & collection)

# Log lines can contain Unicode (·, emoji); a cp1252-redirected stdout on Windows
# would otherwise raise mid-request. Make stdout/stderr UTF-8 + lenient.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def _load_env_file(filename="smtp.env"):
    """Load KEY=VALUE pairs from scripts/<filename> into os.environ.

    Used for secrets that should never reach the browser: SMTP creds
    (smtp.env) and the Groq/LLM API key (llm.env).
    """
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), filename)
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except FileNotFoundError:
        pass


_load_env_file("smtp.env")
_load_env_file("llm.env")


# ── Config ────────────────────────────────────────────────────
API_HOST         = os.getenv("API_HOST", "127.0.0.1")
# Honor $PORT (Render/Railway/Fly/Heroku inject it) before falling back to 8000.
API_PORT         = int(os.getenv("API_PORT") or os.getenv("PORT") or "8000")
API_DEFAULT_DAYS = int(os.getenv("API_DEFAULT_DAYS", "7"))
API_MAX_LIMIT    = int(os.getenv("API_MAX_LIMIT", "1000000"))
# Dataset freshness: 3h (was 6h). Refreshes are non-blocking
# (stale-while-revalidate) so this never makes a request wait — it only decides
# how often the background reload fires. Each one is still 8 Trino slices
# against a link that has been unreliable, which is why it is not lower.
# tools/refresh-and-deploy.ps1 runs on the same 3h cadence.
API_CACHE_TTL    = int(os.getenv("API_CACHE_TTL", "10800"))

# ── LLM (Groq) config — powers the EcomWallah chatbot. Key stays server-side. ──
GROQ_API_KEY     = os.getenv("GROQ_API_KEY", "")
GROQ_MODEL       = os.getenv("GROQ_MODEL", "openai/gpt-oss-120b")  # llama-3.3-70b retired by Groq (Nov 2026)
GROQ_API_URL     = os.getenv("GROQ_API_URL", "https://api.groq.com/openai/v1/chat/completions")
try:
    GROQ_TEMPERATURE = float(os.getenv("GROQ_TEMPERATURE", "0.4"))
except ValueError:
    GROQ_TEMPERATURE = 0.4
try:
    GROQ_MAX_TOKENS = int(os.getenv("GROQ_MAX_TOKENS", "900"))
except ValueError:
    GROQ_MAX_TOKENS = 900

# Per-IP rate limit for /chat (sliding window). Set CHAT_RATE_MAX=0 to disable.
CHAT_RATE_MAX    = int(os.getenv("CHAT_RATE_MAX", "30"))
CHAT_RATE_WINDOW = int(os.getenv("CHAT_RATE_WINDOW", "60"))  # seconds

# Auto-retry Groq on transient gateway errors (Cloudflare 5xx / network blips).
GROQ_RETRIES     = int(os.getenv("GROQ_RETRIES", "2"))
_TRANSIENT_CODES = {500, 502, 503, 504, 520, 522, 524}   # 429 is handled per model in _groq_completion

# Max tool-calling rounds before we force a final answer (protects against loops).
CHAT_MAX_TOOL_ROUNDS = int(os.getenv("CHAT_MAX_TOOL_ROUNDS", "8"))

# CORS allowlist. Comma-separated browser origins, or "*" for any (dev only).
# Production origin only; local dev origins come from API_DEV=1 (below).
_DEFAULT_ORIGINS = "https://pw-orders-live.vercel.app"
API_ALLOWED_ORIGINS = [
    o.strip() for o in os.getenv("API_ALLOWED_ORIGINS", _DEFAULT_ORIGINS).split(",") if o.strip()
]
# "*" is never honoured (security review F-09): an open origin policy lets any
# web page read the API from a visitor's browser. Exact origins only.
API_ALLOWED_ORIGINS = [o for o in API_ALLOWED_ORIGINS if o != "*"]
ALLOW_ANY_ORIGIN = False
# Local dev origins on ANY port (Vite hops 5173→5174→5176… when ports are busy)
# only when API_DEV=1. The dev server proxies /api same-origin anyway, so this
# is off by default and never on in production.
API_DEV = os.getenv("API_DEV", "").lower() in ("1", "true", "yes")
_LOCAL_ORIGIN_RE = __import__("re").compile(r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$")


def _origin_allowed(origin):
    if not origin:
        return False
    return origin in API_ALLOWED_ORIGINS or (API_DEV and bool(_LOCAL_ORIGIN_RE.match(origin)))


# ── Who may call the API (security review F-01 / F-12) ───────────────────────
# Browsers never reach this process directly: they go through the Vercel proxy
# (api/tunnel.js), which checks the viewer's signed access-gate session and then
# adds this shared key. A request that arrives through the tunnel WITHOUT the
# key — someone who found the tunnel URL — is refused. Scripts on this machine
# (snapshot builder, daily report, refresh) call 127.0.0.1 directly and are let
# through: a direct loopback request carries no forwarding headers, whereas
# anything relayed by the tunnel or a reverse proxy always does.
API_PROXY_KEY = os.getenv("API_PROXY_KEY", "")
_FORWARD_HEADERS = ("X-Forwarded-For", "Forwarded", "X-Real-IP", "Cf-Connecting-Ip",
                    "X-Forwarded-Host", "X-Forwarded-Proto", "Ngrok-Trace-Id")
MAX_BODY_BYTES = int(os.getenv("API_MAX_BODY", str(256 * 1024)))   # F-19
MAX_CONCURRENT = int(os.getenv("API_MAX_CONCURRENT", "64"))         # F-19

# ── Tiny in-memory cache: { (days, limit): (expires_at, payload_bytes) } ──
_cache = {}
_cache_lock = threading.Lock()

# ── Dataset cache for server-side aggregation: (expires_at, Dataset) ──
_dataset = {"exp": 0, "ds": None}
_dataset_lock = threading.Lock()

# ── Bundle→component mapping cache: { product_variant_id: [components...] } ──
_bundle_map = {"exp": 0, "map": None}
_bundle_lock = threading.Lock()

# ── Component-summary cache: { filters_json: (expires_at, rows) } ──
_component_cache = {}

# ── Per-filter summary-bundle cache: { filters_json: (expires_at, body_bytes) } ──
_summary_cache = {}

# ── Single-flight for heavy summary/component computes.
#
#    This used to be ONE global lock, which did stop the stampede but also made
#    every distinct filter queue behind every other: two people filtering at the
#    same time took turns, and an identical request measured anywhere from 1.2s
#    to 24.6s purely on contention.
#
#    Now it is per cache key — duplicate requests for the SAME bundle still wait
#    for the first one and reuse its result (that is the stampede protection
#    that matters) — bounded by a semaphore so distinct filters run in parallel
#    without going back to thrashing the CPU and tripping the tunnel → 502.
_COMPUTE_SLOTS = int(os.getenv("API_COMPUTE_SLOTS", "3"))
_compute_slots = threading.Semaphore(_COMPUTE_SLOTS)
_keylocks = {}
_keylocks_lock = threading.Lock()


def _attach_extras(bundle, filters):
    """Add the pieces that are NOT part of ds.summarize(): load gaps, storefront
    traffic and the funnel.

    Shared by the request path and the cache warmer on purpose. The warmer used
    to call ds.summarize() alone and cache THAT, so a warmed click returned a
    bundle with no `dau` and no `funnel` — Overview rendered with an empty
    traffic card and an empty funnel table, and it looked like a data problem
    rather than a caching one. One code path, one bundle shape.
    """
    gaps = _dataset.get("gaps") or []
    if gaps and isinstance(bundle.get("meta"), dict):
        bundle["meta"]["missingWindows"] = [
            {"from": g["from"], "to": g["to"]} for g in gaps]
    # Storefront traffic rides along with any bundle carrying `date` (which is
    # what Overview fetches). Cached separately, so this is a dict lookup, not a
    # second Trino round trip.
    if "date" in bundle:
        try:
            dau = _dau_block(filters)
            if dau:
                bundle["dau"] = dau
        except Exception as err:
            dbm.log(f"DAU block skipped: {type(err).__name__}: {err}")
        try:
            fn = _funnel_block(filters)
            if fn:
                bundle["funnel"] = fn
        except Exception as err:
            dbm.log(f"Funnel block skipped: {type(err).__name__}: {err}")
    return bundle


_warm_lock = threading.Lock()
_warm_running = False


def _schedule_warm(reason=""):
    """Re-warm the filter cache after something emptied it.

    Four things clear _summary_cache on a 6h timer — the DAU refresh, the funnel,
    the funnel period and the material-type re-apply — and each left the cache
    cold until the NEXT dataset load, up to 3h later. Every click in that window
    paid a full recompute, which is what "filters take 5-6 seconds" actually
    was. Re-warming immediately closes the window to about a minute.

    Single-flight: several of those can land together and one warm is enough.
    """
    global _warm_running
    with _warm_lock:
        if _warm_running:
            return
        _warm_running = True

    def _run():
        global _warm_running
        try:
            ds = _dataset.get("ds")
            if ds is not None:
                if reason:
                    dbm.log(f"Warm: re-warming after {reason}")
                _warm_filters(ds)
        except Exception as err:
            dbm.log(f"Warm: failed ({type(err).__name__}: {err})")
        finally:
            with _warm_lock:
                _warm_running = False

    threading.Thread(target=_run, name="warm-filters", daemon=True).start()


def _key_lock(key):
    """The lock guarding one cache key, created on first use.

    Kept in a dict rather than discarded after use: the set of distinct bundles
    in flight is small (a handful of pages × the current filter), so this does
    not grow unboundedly in practice, and dropping entries would race with a
    waiter that already holds a reference.
    """
    with _keylocks_lock:
        lk = _keylocks.get(key)
        if lk is None:
            lk = _keylocks[key] = threading.Lock()
        return lk

# ── Per-IP sliding-window hit log for /chat rate limiting: { ip: [timestamps] } ──
_chat_hits = {}
_chat_rate_lock = threading.Lock()

# ── Simple user store for dashboard login ─────────────────────────────────────
#  Stored at scripts/users.json. Passwords and password-reset codes are stored
#  ONLY as PBKDF2-HMAC-SHA256 hashes (see _hash_secret / _verify_secret) — never
#  in cleartext, and never written to any log. Legacy plaintext records created
#  by earlier builds are transparently verified once and re-hashed on the next
#  successful login.
import secrets
USERS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "users.json")
AUTH_LOG_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "auth_log.jsonl")
_users_lock = threading.Lock()
_audit_lock = threading.Lock()

RESET_TTL = 900  # reset code valid for 15 minutes

# ── Credential-handling policy (all overridable via env) ──────────────────────
MIN_PW_LEN        = int(os.getenv("MIN_PW_LEN", "12"))          # minimum password length
PBKDF2_ITERATIONS = int(os.getenv("PBKDF2_ITERATIONS", "200000"))
SESSION_TTL       = int(os.getenv("SESSION_TTL", str(12 * 3600)))  # login token lifetime (s)
RESET_MAX_TRIES   = int(os.getenv("RESET_MAX_TRIES", "5"))     # reset-code guesses before invalidation
# Per-account login throttle: lock after N failures within the window.
LOGIN_MAX_FAILS   = int(os.getenv("LOGIN_MAX_FAILS", "5"))
LOGIN_FAIL_WINDOW = int(os.getenv("LOGIN_FAIL_WINDOW", "900"))  # seconds

# Failed-login tracker: { email: [timestamps] }. Keyed on the account (not the
# client IP) because X-Forwarded-For is client-controlled/spoofable.
_login_fails = {}
_login_fail_lock = threading.Lock()


def _hash_secret(plain, iterations=None):
    """Return a self-describing PBKDF2-SHA256 hash string:
    'pbkdf2_sha256$<iters>$<salt_b64>$<hash_b64>'. Used for passwords and codes."""
    iterations = iterations or PBKDF2_ITERATIONS
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", str(plain).encode("utf-8"), salt, iterations)
    return "pbkdf2_sha256${}${}${}".format(
        iterations, base64.b64encode(salt).decode("ascii"), base64.b64encode(dk).decode("ascii"))


def _verify_secret(plain, stored):
    """Constant-time verify `plain` against a stored secret.

    Returns (ok, is_legacy). `is_legacy` is True when the stored value is a bare
    plaintext string from an older build — verified directly here so existing
    accounts keep working; the caller should re-hash it after a successful check.
    """
    if not stored:
        return False, False
    stored = str(stored)
    if not stored.startswith("pbkdf2_sha256$"):
        return hmac.compare_digest(str(plain), stored), True  # legacy plaintext
    try:
        _, iters, salt_b64, hash_b64 = stored.split("$", 3)
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(hash_b64)
        dk = hashlib.pbkdf2_hmac("sha256", str(plain).encode("utf-8"), salt, int(iters))
    except Exception:
        return False, False
    return hmac.compare_digest(dk, expected), False


def _mint_token(u):
    """Issue a fresh, expiring session token on the user record; return it."""
    token = secrets.token_urlsafe(32)
    u["token"] = token
    u["tokenExp"] = _now() + SESSION_TTL
    return token


def _login_locked(email):
    """True if the account currently has too many recent failed logins."""
    if LOGIN_MAX_FAILS <= 0:
        return False
    cutoff = _now() - LOGIN_FAIL_WINDOW
    with _login_fail_lock:
        hits = [t for t in _login_fails.get(email, []) if t > cutoff]
        _login_fails[email] = hits
        return len(hits) >= LOGIN_MAX_FAILS


def _record_login_fail(email):
    with _login_fail_lock:
        hits = [t for t in _login_fails.get(email, []) if t > _now() - LOGIN_FAIL_WINDOW]
        hits.append(_now())
        _login_fails[email] = hits


def _clear_login_fails(email):
    with _login_fail_lock:
        _login_fails.pop(email, None)


def send_reset_email(to, code):
    """Email a reset code via SMTP if configured; otherwise log it (fallback).

    Configure with env vars: SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASS,
    SMTP_FROM (defaults to SMTP_USER). Returns True if an email was actually sent.
    """
    host = os.getenv("SMTP_HOST")
    if not host:
        # No mail server configured. We deliberately do NOT log or write the code
        # anywhere (a reset code is a credential — see report F-07). Configure the
        # SMTP_* env vars so codes can be emailed to users.
        dbm.log(f"[RESET] code generated for {to} but SMTP is not configured — set SMTP_* env vars to deliver it")
        return False
    import smtplib, ssl
    from email.message import EmailMessage
    user = os.getenv("SMTP_USER"); pw = os.getenv("SMTP_PASS")
    sender = os.getenv("SMTP_FROM", user)
    port = int(os.getenv("SMTP_PORT", "587"))
    msg = EmailMessage()
    msg["Subject"] = "PW Orders Hub — Password reset code"
    msg["From"] = sender; msg["To"] = to
    msg.set_content(f"Your password reset code is: {code}\n\n"
                    f"Enter it on the login screen to set a new password. "
                    f"It expires in {RESET_TTL // 60} minutes.\n\n— PW Orders Intelligence Hub")
    with smtplib.SMTP(host, port, timeout=20) as s:
        s.starttls(context=ssl.create_default_context())
        if user:
            s.login(user, pw)
        s.send_message(msg)
    return True


def _audit(email, action, result, ip=""):
    """Append one auth-attempt record (incl. failures) to auth_log.jsonl.

    NOTE: never record password or reset-code material here (report F-03).
    """
    rec = {"time": time.strftime("%Y-%m-%d %H:%M:%S"), "email": email,
           "action": action, "result": result, "ip": ip}
    try:
        with _audit_lock:
            with open(AUTH_LOG_FILE, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:
        pass


def _load_users():
    try:
        with open(USERS_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return {}


def _save_users(users):
    with open(USERS_FILE, "w", encoding="utf-8") as f:
        json.dump(users, f, indent=2, ensure_ascii=False)


def _now_iso():
    # local time string; avoids importing datetime util elsewhere
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _now():
    return time.time()


# Serialises cold-start loads, and guards the "is a refresh already running?"
# flag. Distinct from _dataset_lock, which only guards the dict itself.
_dataset_load_lock = threading.Lock()
_refresh_lock = threading.Lock()
_refresh_running = False
# After a failed background refresh, wait this long before trying again so a
# broken Trino doesn't get hammered once per request.
REFRESH_RETRY_DELAY = int(os.getenv("REFRESH_RETRY_DELAY", "300"))


def _load_dataset():
    """Pull the whole window and swap it in. Returns (dataset, elapsed_seconds)."""
    # limit=0 => NO cap. API_MAX_LIMIT protects a single /orders *response*
    # (browser payload size); applying it here instead silently truncated the
    # in-memory dataset — the load stopped mid-window at exactly 1,000,000
    # rows and the oldest months were never fetched, so every aggregate was
    # computed on a partial dataset. The dashboard aggregates server-side and
    # only ever returns small bundles, so the dataset itself must be complete.
    rows, elapsed, _, gaps = run_orders_query(days=0, limit=0)
    # TEMPORARY (18 Sep 2026, by request): swap the database's B2B channels for
    # the invoice sheet. A no-op when B2B_FROM_SHEET=0, and it fails soft — if
    # the sheet cannot be fetched the database's own B2B rows are kept rather
    # than the dashboard losing B2B entirely.
    rows, _b2b_note = b2b_sheet.apply_to(rows)
    ds = aggregate.Dataset(rows)
    # Sheet-driven material type, refreshed on every dataset (re)load.
    matched = ds.attach_material_type(_effective_material_map())
    dbm.log(f"Material type attached to {matched:,} of {ds.n:,} rows")
    # Mirror the frame to Parquet for the DuckDB fast path. Failure here must
    # never fail the load: the pandas path still answers everything.
    try:
        _pq_path, _pq_size = fastpath.write_parquet(ds.df)
        dbm.log(f"Fast path: wrote {_pq_size/1e6:.1f} MB of Parquet "
                f"(the frame itself is ~{ds.df.memory_usage(deep=True).sum()/1e9:.1f} GB)")
    except Exception as err:
        dbm.log(f"Fast path: Parquet write skipped ({type(err).__name__}: {err})")
    with _dataset_lock:
        _dataset["ds"] = ds
        _dataset["exp"] = _now() + API_CACHE_TTL
        # Months this load could not read. Surfaced in every /summary response
        # so a partial dataset can never be mistaken for a complete one.
        _dataset["gaps"] = gaps
    # Only a COMPLETE load is worth restarting from.
    if not gaps:
        threading.Thread(target=_save_warm_snapshot, args=(ds,), name="warm-snapshot",
                         daemon=True).start()
    with _cache_lock:
        _summary_cache.clear()      # invalidate stale per-filter bundles
        _component_cache.clear()
    # Refill the cache with the combinations people actually click, so the first
    # click after a refresh is a lookup rather than a 4-10s recompute. Its own
    # thread: the load must not wait on it.
    _schedule_warm("the dataset reload")
    return ds, elapsed


# ── Warm-start snapshot ────────────────────────────────────────────────────────
# A cold start used to mean ~15 minutes of Trino slices with NOTHING to serve:
# every filter fell back to the "last published data" banner after each backend
# restart (twice on 25 Nov 2026 alone). The processed frame is now saved after
# every complete load and read back on restart in seconds; the fresh Trino load
# then runs in the background exactly as a normal stale refresh does.
#
# Saved OUTSIDE the repo (it holds customer-level rows — see report F-04), as
# Parquet so categories / narrow dtypes survive and the file stays ~100s of MB.
WARM_SNAPSHOT = os.getenv("WARM_SNAPSHOT") or os.path.join(
    os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "pw-orders", "dataset-warm.parquet")
WARM_SNAPSHOT_MAX_AGE_H = float(os.getenv("WARM_SNAPSHOT_MAX_AGE_H", "48"))


def _save_warm_snapshot(ds):
    try:
        t0 = _now()
        os.makedirs(os.path.dirname(WARM_SNAPSHOT), exist_ok=True)
        tmp = WARM_SNAPSHOT + ".tmp"
        ds.df.to_parquet(tmp, compression="zstd", index=False)
        os.replace(tmp, WARM_SNAPSHOT)          # never leave a half-written file
        dbm.log(f"Warm-start snapshot saved: {os.path.getsize(WARM_SNAPSHOT)/1e6:.0f} MB "
                f"in {_now()-t0:.1f}s")
    except Exception as err:
        dbm.log(f"Warm-start snapshot NOT saved ({type(err).__name__}: {err})")


def _load_warm_snapshot():
    """The last complete dataset, or None if there is no usable snapshot."""
    try:
        if not os.path.isfile(WARM_SNAPSHOT):
            return None
        age_h = (time.time() - os.path.getmtime(WARM_SNAPSHOT)) / 3600.0
        if age_h > WARM_SNAPSHOT_MAX_AGE_H:
            dbm.log(f"Warm-start snapshot is {age_h:.0f}h old - ignoring it")
            return None
        import pandas as pd
        t0 = _now()
        ds = aggregate.Dataset.from_frame(pd.read_parquet(WARM_SNAPSHOT))
        dbm.log(f"Warm start: {ds.n:,} rows through {ds.max_date} from a {age_h:.1f}h-old "
                f"snapshot in {_now()-t0:.1f}s; fresh Trino load continues in the background")
        return ds
    except Exception as err:
        dbm.log(f"Warm-start snapshot unusable ({type(err).__name__}: {err})")
        return None


# A normal reload is 4-8 minutes. Past this, assume the worker is wedged rather
# than slow and let a new one start.
MAX_REFRESH_MINUTES = int(os.getenv("MAX_REFRESH_MINUTES", "30"))
_refresh_started_at = 0.0


def _start_background_refresh():
    """Kick off a refresh in a worker thread, at most one at a time.

    The "one at a time" flag is cleared in a finally, which only runs if the
    thread EXITS. On 19 Sep a reload hung inside a Trino slice (it logged
    slice 7/9 and nothing after), so the flag stayed set and every later
    refresh returned immediately — the dataset could not update again for 5.5
    hours, and a refresh published the previous day's numbers while reporting
    success. A stuck worker must not be able to wedge the pipeline, so the flag
    now expires.
    """
    global _refresh_running, _refresh_started_at
    with _refresh_lock:
        if _refresh_running:
            stuck_for = (_now() - _refresh_started_at) / 60.0
            if stuck_for < MAX_REFRESH_MINUTES:
                return
            dbm.log(f"Dataset refresh has been running {stuck_for:.0f} min "
                    f"(limit {MAX_REFRESH_MINUTES}) — assuming it is wedged and "
                    f"starting a fresh one. The old worker is abandoned.")
        _refresh_running = True
        _refresh_started_at = _now()

    def _run():
        global _refresh_running
        try:
            dbm.log("Dataset stale — refreshing in background (serving current data meanwhile)…")
            ds, elapsed = _load_dataset()
            dbm.log(f"Dataset refreshed: {ds.n} rows in {elapsed:.1f}s")
        except Exception as err:
            # Keep serving the existing data; try again after a cool-off.
            with _dataset_lock:
                _dataset["exp"] = _now() + REFRESH_RETRY_DELAY
            dbm.log(f"Background refresh FAILED ({type(err).__name__}: {err}); "
                    f"still serving previous data, retrying in {REFRESH_RETRY_DELAY}s")
        finally:
            with _refresh_lock:
                _refresh_running = False

    threading.Thread(target=_run, name="dataset-refresh", daemon=True).start()


def get_dataset():
    """Return the in-memory dataset, refreshing in the background when stale.

    The whole window (DATE_FROM..DATE_TO) is fetched a single time and kept
    in memory so /summary and /rows aggregate locally instead of re-scanning
    Trino on every filter change.
    """
    ds = _dataset["ds"]
    if ds is not None:
        # STALE-WHILE-REVALIDATE. Never block a request on a reload: a full
        # refresh is 8 Trino slices (minutes, and far worse when the cluster is
        # degraded), while the Vercel proxy in front of the tunnel gives up
        # around 120s. Blocking here meant the first request after every TTL
        # expiry got a 502. Serve what we have and refresh behind the request.
        if _dataset["exp"] <= _now():
            _start_background_refresh()
        return ds

    # Cold start only: there is nothing to serve, so this one must block.
    with _dataset_load_lock:
        if _dataset["ds"] is not None:
            return _dataset["ds"]
        # Serve the last complete load at once, and refresh behind it.
        warm = _load_warm_snapshot()
        if warm is not None:
            with _dataset_lock:
                _dataset["ds"] = warm
                _dataset["exp"] = _now()         # stale: a real load must follow
                _dataset["gaps"] = []
            with _cache_lock:
                _summary_cache.clear()
                _component_cache.clear()
            _start_background_refresh()
            return warm
        dbm.log("Loading curated dataset into memory (cold start)...")
        try:
            ds, elapsed = _load_dataset()
            dbm.log(f"Dataset ready: {ds.n} rows in {elapsed:.1f}s (fresh for {API_CACHE_TTL}s)")
        except Exception as err:
            # VPN / Trino unreachable on cold start — fall back to the last
            # written Parquet snapshot so the backend stays up for local use.
            dbm.log(f"Cold-start Trino load FAILED ({type(err).__name__}: {err}); "
                    "trying Parquet fallback...")
            try:
                import pandas as pd
                pq_file = os.path.join(fastpath.PARQUET_DIR, "orders.parquet")
                if not os.path.isfile(pq_file):
                    raise FileNotFoundError(f"No parquet at {pq_file}")
                df = pd.read_parquet(pq_file)
                # JSON round-trip: converts NaN to None so Dataset handles it cleanly
                records = json.loads(df.to_json(orient="records"))
                ds = aggregate.Dataset(records)
                with _dataset_lock:
                    _dataset["ds"] = ds
                    # Mark stale immediately so a background refresh fires on
                    # the next request once VPN comes back.
                    _dataset["exp"] = _now()
                dbm.log(f"Parquet fallback: {ds.n} rows loaded (stale; will refresh when Trino is reachable)")
            except Exception as pq_err:
                dbm.log(f"Parquet fallback also FAILED ({type(pq_err).__name__}: {pq_err})")
                raise err  # re-raise original Trino error
        return _dataset["ds"]


# ── Material-type sheet: { variant_id: revised product type } ────────────────
_material = {"map": None, "exp": 0}
_material_lock = threading.Lock()
# The sheet is refreshed daily, so an hourly re-read is plenty.
# Re-read the catalogue every 6 hours. It changes when the merchandising team
# adds or reclassifies SKUs, which is far slower than this.
MATERIAL_TTL = int(os.getenv("MATERIAL_TTL", str(6 * 3600)))


def get_material_map():
    """Component-level SKU id -> product_material_type, straight from Trino.

    Was a link-shared Google Sheet until 2026-09-04, when its tab stopped
    returning rows and every order silently became "Unknown" — see
    dbm.build_material_query.

    Fail-soft on purpose: if Trino is unreachable (VPN down) the previously
    loaded map keeps serving and the retry is deferred. Losing the catalogue
    must degrade the material-type labelling, not take the dashboard down.
    """
    with _material_lock:
        if _material["map"] is not None and _material["exp"] > _now():
            return _material["map"]
        try:
            t0 = _now()
            conn = dbm.trino_prod_conn()
            try:
                cur = conn.cursor()
                cur.execute(dbm.build_material_query())
                records = cur.fetchall()
                columns = [c[0] for c in cur.description]
            finally:
                try:
                    conn.close()
                except Exception:
                    pass
            m = {}
            for rec in records:
                r = dict(zip(columns, rec))
                k = str(r.get(dbm.MATERIAL_ID_COL) or "").strip()
                v = str(r.get(dbm.MATERIAL_TYPE_COL) or "").strip()
                if k and v and v.lower() != "none":
                    # Fold "Module" onto "Modules" here so every page, filter and
                    # report sees a single value — see MATERIAL_TYPE_ALIASES.
                    m[k] = dbm.canonical_material_type(v)
            if not m:
                raise ValueError("catalogue query returned no usable rows — has "
                                 f"{dbm.PV_TABLE} or its column names changed?")
            _material["map"] = m
            _material["exp"] = _now() + MATERIAL_TTL
            dbm.log(f"Material types: {len(m)} SIMPLE variants from Trino in "
                    f"{_now()-t0:.1f}s (fresh for {MATERIAL_TTL}s)")
        except Exception as err:
            kept = len(_material["map"]) if _material["map"] else 0
            _material["exp"] = _now() + 300          # cool off before retrying
            dbm.log(f"Material types FAILED ({type(err).__name__}: {err}); "
                    f"keeping {kept} previously loaded entries")
            if _material["map"] is None:
                _material["map"] = {}
        return _material["map"]


# ── Daily Active Users (storefront traffic) ──────────────────────────────────
# `series` is the TOTAL per day (PW Store + Shopify); `parts` keeps the two
# apart so the card can show where the number came from. Two separate GA
# streams, summed — never de-duplicated, because a visitor to both storefronts
# on one day is genuinely one user in each stream and we cannot tell they are
# the same person across them.
_dau = {"series": None, "parts": None, "exp": 0}
_dau_lock = threading.Lock()


def get_dau_series(block=False):
    """{'YYYY-MM-DD': users} for the PW Store storefront.

    Its own query (~30s over ~5 months), so it is cached on the same 6h TTL as
    the catalogue rather than run per request. Fail-soft: on error the previous
    series keeps serving and the retry is deferred — losing traffic numbers must
    not take the orders dashboard down.

    NON-BLOCKING by default, like get_funnel_rows. This used to run the query
    inline in the /summary path, so a Trino query that hung held the whole
    response: on 10 Sep a snapshot build sat for 4 HOURS (14,774s, of which the
    aggregations were 16s) waiting on a DAU query that was stuck on a dropped
    VPN, and the bundle it finally wrote was missing `dau` and `funnel`
    entirely. A stale traffic number is fine; a wedged dashboard is not.
    """
    with _dau_lock:
        if _dau["series"] is not None and _dau["exp"] > _now():
            return _dau["series"]
        if not block:
            if not _dau.get("loading"):
                _dau["loading"] = True
                threading.Thread(target=lambda: get_dau_series(block=True),
                                 name="dau-refresh", daemon=True).start()
            # Whatever we have (possibly None on a cold start — the caller
            # treats that as "no traffic block in this bundle" and the page
            # hides the card rather than showing a wrong zero).
            return _dau["series"]
    # The Trino query runs OUTSIDE _dau_lock. It used to run inside it, so the
    # "non-blocking" check above queued on the lock behind the whole query:
    # on 25 Nov 2026 every Overview / Observations request after a restart sat
    # for 360s (their own work was ~4s) waiting on a 371s DAU load, and the
    # same happened at every 6-hourly refresh. get_funnel_rows already did this.
    try:
        t0 = _now()
        conn = dbm.trino_prod_conn()
        try:
            cur = conn.cursor()
            cur.execute(dbm.build_dau_query())
            records = cur.fetchall()
            # Shopify is a second, independent GA stream. Fail-soft on its
            # own: if it errors the PW Store number still publishes rather
            # than the whole traffic card disappearing.
            shop = {}
            try:
                cur.execute(dbm.build_shopify_dau_query())
                for rec in cur.fetchall():
                    if rec[0] is not None:
                        shop[str(rec[0])[:10]] = int(rec[1] or 0)
            except Exception as err:
                dbm.log("DAU: Shopify stream FAILED (%s) — reporting PW "
                        "Store only" % type(err).__name__)
        finally:
            try:
                conn.close()
            except Exception:
                pass
        pw = {}
        for rec in records:
            d, users = rec[0], rec[1]
            if d is None:
                continue
            pw[str(d)[:10]] = int(users or 0)
        if not pw:
            raise ValueError(f"DAU query returned no rows — has {dbm.DAU_TABLE} changed?")
        series = {d: pw.get(d, 0) + shop.get(d, 0) for d in set(pw) | set(shop)}
        with _dau_lock:
            _dau["parts"] = {"pwStore": pw, "shopify": shop}
            _dau["series"] = series
            _dau["exp"] = _now() + MATERIAL_TTL
            _dau["loading"] = False
        # Bundles built before this landed carry no `dau` key and are
        # cached for 6h, so drop them or the KPI stays blank until the TTL.
        with _cache_lock:
            _summary_cache.clear()
        _schedule_warm("the DAU refresh")
        dbm.log(f"DAU: {len(series)} days from Trino in {_now()-t0:.1f}s "
                f"(PW Store {len(pw)} days + Shopify {len(shop)} days; "
                f"fresh for {MATERIAL_TTL}s)")
    except Exception as err:
        with _dau_lock:
            kept = len(_dau["series"]) if _dau["series"] else 0
            _dau["exp"] = _now() + 300
            _dau["loading"] = False
            if _dau["series"] is None:
                _dau["series"] = {}
        dbm.log(f"DAU FAILED ({type(err).__name__}: {err}); keeping {kept} days")
    return _dau["series"]


def _dau_block(filters):
    """Traffic for the requested DATE window, split by storefront.

    Reports EXACT TOTALS, not averages (9 Oct 2026, by request): the headline is
    the sum of daily active users across the window, and `split` carries the
    same figure broken into PW Store and Shopify.

    Two caveats the UI must keep visible:

      • Summing daily actives across days is NOT a distinct-person count — the
        same visitor on two days counts twice. It is a visit-days total.
      • PW Store and Shopify are separate GA streams with different identity
        columns, so their sum double-counts anyone who used both in a day.

    It DOES respond to the channel filter, which it previously ignored: picking
    Shopify alone now scopes traffic to Shopify rather than silently showing
    both storefronts next to Shopify-only orders. Every other filter (category,
    status, state…) still has no meaning for page views and is ignored.
    """
    series = get_dau_series()
    if not series:
        return None
    parts = _dau.get("parts") or {}
    pw = parts.get("pwStore") or {}
    shop = parts.get("shopify") or {}

    chans = [str(c) for c in ((filters or {}).get("channels") or [])]
    if chans == [dbm.STORE_CHANNEL]:
        active, scope = pw, "PW Store"
    elif chans == [dbm.SHOPIFY_CHANNEL]:
        active, scope = shop, "Shopify"
    else:
        active, scope = series, "PW Store + Shopify"
    if not active:
        return None

    d_from = (filters or {}).get("dateFrom") or ""
    d_to = (filters or {}).get("dateTo") or ""
    days = sorted(k for k in active
                  if (not d_from or k >= d_from) and (not d_to or k <= d_to))
    if not days:
        return None
    vals = [active[k] for k in days]
    peak = max(days, key=lambda k: active[k])
    pw_total = sum(pw.get(k, 0) for k in days)
    shop_total = sum(shop.get(k, 0) for k in days)
    return {
        "series": [{"date": k, "users": active[k]} for k in days],
        "days": len(days),
        "scope": scope,
        # The headline: exact total active users across the window.
        "total": sum(vals),
        "avg": round(sum(vals) / len(vals), 1),   # kept for the tooltip only
        "latest": active[days[-1]],
        "latestDate": days[-1],
        "peak": active[peak],
        "peakDate": peak,
        "visits": sum(vals),
        "split": {
            "pwStore": {"total": pw_total, "latest": pw.get(days[-1], 0)},
            "shopify": {"total": shop_total, "latest": shop.get(days[-1], 0)},
            "latestDate": days[-1],
            "days": len(days),
        },
    }


# ── Behavioural funnel (page view → PDP → intent → order → payment) ──────────
_funnel = {"rows": None, "exp": 0, "loading": False}
_funnel_lock = threading.Lock()

FUNNEL_FIELDS = ("page_view_users", "plp_users", "pdp_users", "atc_users",
                 "buy_now_users", "place_order_users", "proceed_pay_users",
                 "failed_txn_users", "success_txn_users")


def get_funnel_rows(block=False):
    """Daily funnel rows, cached on the 6h TTL.

    A cold load is ~137s (nine event tables unioned), which is longer than the
    tunnel in front of this will wait — so a REQUEST never triggers it. When the
    cache is cold this returns None and kicks the load off in the background;
    the page shows its loading state and picks the data up on the next poll.
    Only prewarm and the refresher pass block=True.
    """
    with _funnel_lock:
        fresh = _funnel["rows"] is not None and _funnel["exp"] > _now()
        if fresh:
            return _funnel["rows"]
        if not block:
            stale = _funnel["rows"]              # serve stale rather than nothing
            if not _funnel["loading"]:
                _funnel["loading"] = True
                threading.Thread(target=lambda: get_funnel_rows(block=True),
                                 name="funnel-load", daemon=True).start()
            return stale
    try:
        t0 = _now()
        conn = dbm.trino_prod_conn()
        try:
            cur = conn.cursor()
            cur.execute(dbm.build_funnel_query())
            records = cur.fetchall()
            columns = [c[0] for c in cur.description]
        finally:
            try:
                conn.close()
            except Exception:
                pass
        rows = []
        for rec in records:
            r = dict(zip(columns, rec))
            out = {"date": str(r.get("dt"))[:10]}
            for f in FUNNEL_FIELDS:
                out[f] = int(r.get(f) or 0)
            rows.append(out)
        if not rows:
            raise ValueError("funnel query returned no rows")
        with _funnel_lock:
            _funnel["rows"] = rows
            _funnel["exp"] = _now() + MATERIAL_TTL
            _funnel["loading"] = False
        # Same reason as in get_funnel_period: bundles built before the funnel
        # arrived have no `funnel` key at all and would keep that for 6h.
        with _cache_lock:
            _summary_cache.clear()
        _schedule_warm("the funnel refresh")
        dbm.log(f"Funnel: {len(rows)} days from Trino in {_now()-t0:.1f}s "
                f"(fresh for {MATERIAL_TTL}s)")
        return rows
    except Exception as err:
        with _funnel_lock:
            _funnel["exp"] = _now() + 300
            _funnel["loading"] = False
            kept = len(_funnel["rows"]) if _funnel["rows"] else 0
        dbm.log(f"Funnel FAILED ({type(err).__name__}: {err}); keeping {kept} days")
        return _funnel["rows"]


# Period totals, cached per window: { "from|to": (expires, {field: users}) }
_funnel_periods = {}
_periods_lock = threading.Lock()


def get_funnel_period(d_from, d_to, block=False):
    """Distinct users per stage across the WHOLE window, deduplicated.

    Its own query because period-distinct cannot be derived from daily counts.
    Non-blocking like the daily rows: a cold window returns None and loads
    behind the request, so a page never waits ~25s (and never trips the tunnel).
    """
    key = f"{d_from}|{d_to}"
    with _periods_lock:
        hit = _funnel_periods.get(key)
        if hit and hit[0] > _now():
            return hit[1]
        if not block:
            if not _funnel_periods.get(key + "#loading"):
                _funnel_periods[key + "#loading"] = True
                threading.Thread(target=lambda: get_funnel_period(d_from, d_to, block=True),
                                 name="funnel-period", daemon=True).start()
            return hit[1] if hit else None
    try:
        t0 = _now()
        conn = dbm.trino_prod_conn()
        try:
            cur = conn.cursor()
            cur.execute(dbm.build_funnel_period_query(d_from, d_to))
            rec = cur.fetchall()[0]
            columns = [c[0] for c in cur.description]
        finally:
            try:
                conn.close()
            except Exception:
                pass
        tot = {c: int(v or 0) for c, v in zip(columns, rec)}
        with _periods_lock:
            _funnel_periods[key] = (_now() + MATERIAL_TTL, tot)
            _funnel_periods.pop(key + "#loading", None)
        # Any bundle computed while this was still loading carries the
        # summed-daily fallback and `periodPending`. Those are cached for 6h, so
        # without dropping them the page would keep showing the wrong basis long
        # after the right numbers arrived.
        # Drop ONLY the bundles built for THIS window, not the whole cache.
        #
        # A period query runs per date window, and there are several in normal
        # use (the default range, this month, each previous month). Clearing
        # everything meant each one wiped the others' work: the warmer cached 19
        # bundles, the next window's period landed, and they were gone. Clicks
        # measured 1.77s median instead of the ~0.01s the cache should give.
        #
        # The key is the request JSON, so the window is literally in it.
        stamp = '"dateFrom": "%s"' % d_from
        stamp_to = '"dateTo": "%s"' % d_to
        with _cache_lock:
            doomed = [k for k in _summary_cache
                      if stamp in k and stamp_to in k]
            for k in doomed:
                _summary_cache.pop(k, None)
        _schedule_warm("the funnel period query")
        dbm.log(f"Funnel period {d_from}..{d_to}: {tot.get('page_view_users', 0):,} homepage "
                f"users in {_now()-t0:.1f}s (summary cache dropped so it is picked up)")
        return tot
    except Exception as err:
        with _periods_lock:
            _funnel_periods.pop(key + "#loading", None)
        dbm.log(f"Funnel period FAILED ({type(err).__name__}: {err})")
        return None


def _funnel_block(filters):
    """Funnel for the requested DATE window.

    Totals and rates come from the PERIOD-DISTINCT query — a visitor is counted
    once no matter how often they return, which is what a funnel is asking. The
    daily rows are kept only for the trend chart, where per-day distinct counts
    are the right unit.

    Summing the daily rows was the old behaviour and it was wrong: it counted a
    returning visitor once per day, inflating the top of the funnel ~3x and
    reporting conversion at about a third of its true value (1.41% against the
    4% the business measures). When the period totals are not loaded yet the
    block reports `periodPending` so the page can say so rather than quietly
    showing the inflated basis.
    """
    rows = get_funnel_rows()
    if not rows:
        return None
    d_from = (filters or {}).get("dateFrom") or ""
    d_to = (filters or {}).get("dateTo") or ""
    days = [r for r in rows
            if (not d_from or r["date"] >= d_from) and (not d_to or r["date"] <= d_to)]
    if not days:
        return None

    period = get_funnel_period(days[0]["date"], days[-1]["date"])
    if period:
        tot = {f: period.get(f, 0) for f in FUNNEL_FIELDS}
        pending = False
    else:
        # Not loaded yet — serve the summed-daily shape so the page still draws,
        # flagged so the UI can say which basis is on screen.
        tot = {f: sum(r[f] for r in days) for f in FUNNEL_FIELDS}
        pending = True
    intent = tot["atc_users"] + tot["buy_now_users"]

    def pct(a, b):
        return round(100.0 * a / b, 2) if b else None

    return {
        "days": len(days),
        "from": days[0]["date"], "to": days[-1]["date"],
        "series": days,
        "totals": tot,
        "intent": intent,
        # False once the deduplicated period query has landed for this window.
        "periodPending": pending,
        "rates": {
            "pvToPdp":       pct(tot["pdp_users"], tot["page_view_users"]),
            "pdpToIntent":   pct(intent, tot["pdp_users"]),
            "intentToOrder": pct(tot["place_order_users"], intent),
            "orderToPay":    pct(tot["proceed_pay_users"], tot["place_order_users"]),
            "payToSuccess":  pct(tot["success_txn_users"], tot["proceed_pay_users"]),
            "overallCvr":    pct(tot["success_txn_users"], tot["page_view_users"]),
            "txnFailRate":   pct(tot["failed_txn_users"],
                                 tot["failed_txn_users"] + tot["success_txn_users"]),
        },
    }


def _start_material_refresher():
    """Re-read the catalogue every MATERIAL_TTL and re-label the live dataset.

    The map is otherwise only read when the ORDERS dataset reloads, and that is
    triggered by traffic — so a quiet weekend would keep serving stale material
    types, and a fix made in the catalogue would not show up until somebody
    happened to use the dashboard. Re-labelling is one column map over the
    in-memory frame (no Trino orders pull), so it is cheap enough to run on a
    timer. The per-filter caches are dropped afterwards because the bundles
    they hold were computed with the old labels.
    """
    def _run():
        while True:
            time.sleep(MATERIAL_TTL)
            try:
                with _material_lock:
                    _material["exp"] = 0                 # force a re-read
                with _dau_lock:
                    _dau["exp"] = 0                      # traffic too
                with _funnel_lock:
                    _funnel["exp"] = 0                   # and the funnel
                try:
                    get_dau_series()
                except Exception as err:
                    dbm.log(f"DAU refresh: {type(err).__name__}: {err}")
                try:
                    get_funnel_rows(block=True)          # this thread may block
                except Exception as err:
                    dbm.log(f"Funnel refresh: {type(err).__name__}: {err}")
                mapping = _effective_material_map()
                ds = _dataset["ds"]
                if ds is not None and mapping:
                    matched = ds.attach_material_type(mapping)
                    with _cache_lock:
                        _summary_cache.clear()
                        _component_cache.clear()
                    _schedule_warm("the material-type refresh")
                    dbm.log(f"Material types re-applied to the live dataset: "
                            f"{matched:,} of {ds.n:,} rows")
            except Exception as err:
                dbm.log(f"Material refresh thread: {type(err).__name__}: {err}")

    threading.Thread(target=_run, name="material-refresh", daemon=True).start()
    dbm.log(f"Material-type refresher started (every {MATERIAL_TTL}s)")


def _effective_material_map():
    """Material type per SOLD variant id, for the order-level filter.

    The sheet's "Simple" tab covers simple/component SKUs. Most revenue is sold
    as bundles (the Arjuna / Yakeen / Lakshya packs), which are not simple
    products and so are absent from it — mapping the sheet directly left 66% of
    revenue as "Unknown" and made the Material Type filter close to useless.

    A bundle inherits the material type of its largest component by MRP share,
    which is the same weighting the component split already uses. Sheet entries
    always win for variants that appear in it; a bundle whose components are all
    unmapped still reads Unknown rather than being guessed at.
    """
    sheet = get_material_map()
    eff = dict(sheet)
    try:
        bmap = get_bundle_map()
    except Exception as err:
        dbm.log(f"Bundle map unavailable for material inheritance ({type(err).__name__}); "
                f"bundles will read Unknown")
        return eff
    inherited = 0
    for pvid, comps in bmap.items():
        if pvid in eff:
            continue
        best_ratio, best_type = -1.0, None
        for c in comps:
            t = sheet.get(str(c.get("cid")))
            if not t:
                continue
            r = c.get("ratio")
            r = 1.0 if r is None else float(r)
            if r > best_ratio:
                best_ratio, best_type = r, t
        if best_type:
            eff[pvid] = best_type
            inherited += 1
    dbm.log(f"Material map: {len(sheet):,} from sheet + {inherited:,} bundles "
            f"inherited from their largest component")
    return eff


def get_bundle_map():
    """Load the bundle→component mapping once (small table); refresh after TTL.

    Fail-soft: if Trino is unreachable (VPN down) the previously loaded map
    keeps serving and the retry is deferred, so the Component page stays up.

    Returns { product_variant_id(str): [ {cid, title, qb, ratio, sku, ptype, status, mtype}, ... ] }.
    """
    with _bundle_lock:
        if _bundle_map["map"] is not None and _bundle_map["exp"] > _now():
            return _bundle_map["map"]
        dbm.log("Loading bundle->component mapping...")
        try:
            sql = dbm.build_bundle_mapping_query()
            conn = dbm.trino_prod_conn()
            try:
                cur = conn.cursor()
                t0 = _now()
                cur.execute(sql)
                recs = cur.fetchall()
                cols = [c[0] for c in cur.description]
            finally:
                try:
                    conn.close()
                except Exception:
                    pass
            m = {}
            for rec in recs:
                r = dict(zip(cols, rec))
                pvid = r.get("product_variant_id")
                if pvid is None:
                    continue
                m.setdefault(str(pvid), []).append({
                    "cid": r.get("component_product_variant_id"),
                    "title": r.get("title_component"),
                    # Keep NULLs as None; component_summary coalesces them the way
                    # the component-level query does (quantity 1, ratio 1.0).
                    "qb": float(r["quantity_bundle"]) if r.get("quantity_bundle") is not None else 1.0,
                    "ratio": float(r["mrp_ratio"]) if r.get("mrp_ratio") is not None else None,
                    "sku": r.get("component_sku_code"),
                    "ptype": r.get("component_product_type"),
                    "status": r.get("component_status"),
                    "mtype": dbm.canonical_material_type(r.get("component_product_material_type")),
                })
            _bundle_map["map"] = m
            _bundle_map["exp"] = _now() + API_CACHE_TTL
            links = sum(len(v) for v in m.values())
            dbm.log(f"Bundle map ready: {len(m)} variants, {links} component links in {_now()-t0:.1f}s")
        except Exception as err:
            kept = len(_bundle_map["map"]) if _bundle_map["map"] else 0
            _bundle_map["exp"] = _now() + 300   # retry after 5 min
            dbm.log(f"Bundle map FAILED ({type(err).__name__}: {err}); "
                    f"keeping {kept} previously loaded entries")
            if _bundle_map["map"] is None:
                _bundle_map["map"] = {}
        return _bundle_map["map"]


# Order-side dimensions carried down onto each component. A component can be
# sold inside bundles spanning several categories/channels, so the roll-up keeps
# a per-component sales tally per value and reports the dominant one.
_COMP_DIMS = [
    ("parent_name",      "parent_name"),
    ("sub_cat_name",     "sub_cat_name"),
    ("sub_sub_cat_name", "sub_sub_cat_name"),
    ("vco_channel_name", "channel"),
]


# The component-level query keeps ALL statuses on both legs — it applies no
# exclusions of its own. So the component page sees exactly the rows the SKU
# page sees, and the two revenue totals reconcile. Status filtering happens in
# one place only: the dashboard's Line/Item Status filter, applied to every page
# alike via ds._sub(). (An earlier revision of that query filtered per leg —
# B2B shipped/closed, PW_Store refunded/cancelled dates, 3P lost — which broke
# the reconciliation by ~2.8%.)


def component_summary(filters, limit=2000):
    """Component-Level Summary: split each SKU's qty/revenue across its bundle
    components (qty*quantity_bundle, revenue*mrp_ratio) and aggregate by
    component_product_variant_id. Respects the dashboard filters via ds._sub()
    and nothing else, so the component total ties back to SKU-level revenue.

    A SKU with no bundle mapping maps to ITSELF (quantity 1, ratio 1.0) — the
    component query LEFT JOINs the mapping and coalesces the misses, so those
    sales must still appear. Dropping them, as an inner join would, silently
    loses revenue.

    Each component also carries its study-material type (from the bundle map)
    and the category hierarchy + channel it sells the most through (from the
    order rows) — the dimensions the component-level query groups on."""
    # `limit` MUST be part of the key: the page asks for the top 2000 and the
    # CSV export asks for everything. Keying on filters alone meant an export
    # taken after a page view was served the capped list from cache — a silently
    # truncated export that looked complete.
    key = json.dumps({"f": filters or {}, "limit": limit}, sort_keys=True)
    with _cache_lock:
        hit = _component_cache.get(key)
        if hit and hit[0] > _now():
            return hit[1]

    ds = get_dataset()
    bmap = get_bundle_map()
    mmap = get_material_map()
    df = ds._sub(filters)

    # Lightweight SKU roll-up (qty + revenue per product_variant_id × the
    # dimensions we carry down) — far cheaper than sku_table(): no extra
    # columns, no JSON round-trip. observed=True keeps only real combinations.
    # product_name comes along so an unmapped SKU can name itself.
    dim_cols = [c for c, _ in _COMP_DIMS if c in df.columns]
    key_cols = ["product_variant_id", "product_name"] + dim_cols
    g = (df.groupby(key_cols, observed=True)
           .agg(qty=("qty", "sum"), revenue=("final_revenue", "sum")))

    agg = {}
    for keys, q, rev in zip(g.index.tolist(), g["qty"].tolist(), g["revenue"].tolist()):
        if not isinstance(keys, tuple):
            keys = (keys,)
        pvid, pname, dim_vals = keys[0], keys[1], keys[2:]
        comps = bmap.get(str(pvid))
        if not comps:
            # No mapping — the SKU is its own component (LEFT JOIN + COALESCE).
            comps = [{"cid": pvid, "title": pname, "qb": 1.0, "ratio": 1.0,
                      "sku": None, "ptype": None, "status": None, "mtype": None}]
        q = float(q or 0)
        rev = float(rev or 0)
        for c in comps:
            cid = c["cid"]
            a = agg.get(cid)
            if a is None:
                a = agg[cid] = {
                    "component_product_variant_id": cid,
                    "title_component": c["title"],
                    "component_sku_code": c["sku"],
                    "component_product_type": c["ptype"],
                    "component_status": c["status"],
                    # The sheet is the business's revised classification and
                    # overrides gold_product_variants.product_material_type,
                    # which it genuinely disagrees with for some components.
                    "study_material_type": mmap.get(str(cid)) or dbm.canonical_material_type(c["mtype"]),
                    "qty_component": 0.0, "sales_component": 0.0, "bundles": 0,
                    "_dims": [{} for _ in dim_cols],
                }
            # COALESCE(mrp_ratio, 1.0) / COALESCE(quantity_bundle, 1)
            ratio = c["ratio"] if c["ratio"] is not None else 1.0
            qb = c["qb"] if c["qb"] is not None else 1.0
            share = rev * ratio
            a["qty_component"] += q * qb
            a["sales_component"] += share
            a["bundles"] += 1
            for i, v in enumerate(dim_vals):
                tally = a["_dims"][i]
                tally[v] = tally.get(v, 0.0) + share
    rows = list(agg.values())
    total_sales = sum(r["sales_component"] for r in rows) or 1.0
    out_names = [name for col, name in _COMP_DIMS if col in dim_cols]
    for a in rows:
        for i, name in enumerate(out_names):
            tally = a["_dims"][i]
            a[name] = str(max(tally, key=tally.get)) if tally else "Unknown"
        del a["_dims"]
        a["qty_component"] = round(a["qty_component"], 2)
        a["sales_component"] = round(a["sales_component"], 2)
        a["asp"] = round(a["sales_component"] / a["qty_component"], 2) if a["qty_component"] else 0.0
        a["saleSharePct"] = round(a["sales_component"] / total_sales * 100, 2)
    rows.sort(key=lambda r: -r["sales_component"])

    # Material-type roll-up across ALL components, computed BEFORE the display
    # cap for the same reason the totals are: summing only the listed 2,000
    # would understate every line.
    mat = {}
    for r in rows:
        k = r.get("study_material_type") or "Unknown"
        a = mat.get(k)
        if a is None:
            a = mat[k] = {"name": k, "qty": 0.0, "revenue": 0.0, "components": 0}
        a["qty"] += r["qty_component"]
        a["revenue"] += r["sales_component"]
        a["components"] += 1
    mat_total = sum(a["revenue"] for a in mat.values()) or 1.0
    material_types = sorted(mat.values(), key=lambda a: -a["revenue"])
    for a in material_types:
        a["qty"] = round(a["qty"], 2)
        a["revenue"] = round(a["revenue"], 2)
        a["revSharePct"] = round(a["revenue"] / mat_total * 100, 2)
        a["asp"] = round(a["revenue"] / a["qty"], 2) if a["qty"] else 0.0

    # Totals across ALL components, computed BEFORE the display cap. The page
    # shows the top `limit` rows; summing only those understated component sales
    # by the whole tail (1,040 components / ~Rs 0.45 Cr at the time of writing),
    # so the page total no longer matched SKU-level revenue.
    totals = {
        "components": len(rows),
        "qty": round(sum(r["qty_component"] for r in rows), 2),
        "sales": round(sum(r["sales_component"] for r in rows), 2),
        "shown": min(len(rows), limit) if limit else len(rows),
    }
    totals["asp"] = round(totals["sales"] / totals["qty"], 2) if totals["qty"] else 0.0

    if limit:
        rows = rows[:limit]

    out = {"rows": rows, "totals": totals, "materialTypes": material_types}
    with _cache_lock:
        # A reload that finished while this ran has already cleared the cache;
        # storing now would pin the OLD frame for API_CACHE_TTL.
        if _dataset["ds"] is ds:
            _component_cache[key] = (_now() + API_CACHE_TTL, out)
    return out


def _rows_to_csv(rows):
    """Serialize a list[dict] to CSV text (header = union of keys, first-seen order)."""
    import csv, io
    if not rows:
        return ""
    keys, seen = [], set()
    for r in rows:
        for k in r.keys():
            if k not in seen:
                seen.add(k); keys.append(k)
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=keys, extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow(r)
    return buf.getvalue()


def summary_export_rows(kind, filters):
    """Full (uncapped) rows for an aggregated table, respecting the dashboard filters."""
    ds = get_dataset()
    df = ds._sub(filters)
    if kind == "sku":
        return ds.sku_table(df, limit=10_000_000)
    if kind == "coupons":
        return ds.coupon_analysis(df, top=10_000_000).get("coupons", [])
    if kind == "components":
        return component_summary(filters, limit=None)["rows"]
    raise ValueError(f"unknown export kind: {kind}")


# How many times to retry the Trino query on a transient connection drop.
TRINO_RETRIES = int(os.getenv("TRINO_RETRIES", "2"))


def _is_conn_error(err):
    """True for network/connection errors worth retrying (reset/aborted/timeout)."""
    s = f"{type(err).__name__}: {err}".lower()
    return any(k in s for k in (
        "connection", "reset", "aborted", "timed out", "timeout",
        "broken pipe", "10054", "refused", "unreachable", "eof"))


def _run_orders_query_once(sql, limit):
    conn = dbm.trino_prod_conn()
    try:
        cur = conn.cursor()
        t0 = _now()
        cur.execute(sql)
        records = cur.fetchall()
        columns = [c[0] for c in cur.description]
        elapsed = _now() - t0
        rows = [dbm.transform_row(dict(zip(columns, rec))) for rec in records]
        truncated = bool(limit) and len(rows) >= limit
        return rows, elapsed, truncated
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _month_slices(date_from):
    """Split [date_from, ∞) into month-sized [from, to) windows, NEWEST FIRST.

    The full pull is ~1.3M rows and takes minutes; the network kills the
    connection around the 100s mark, and retrying the whole query just hits the
    same wall forever. Fetching a month at a time keeps every request short
    enough to finish, and a drop costs one month instead of the entire load.

    The newest slice is left open-ended (no upper bound) so rows dated beyond
    today — the source has some — are still included, exactly as the unsliced
    query would. Newest-first iteration preserves the overall order_date DESC
    ordering once the slices are concatenated.
    """
    y, m, d = (int(x) for x in date_from.split("-"))
    start = date(y, m, d)
    today = date.today()
    bounds = []                                   # month starts, ascending
    cur = date(today.year, today.month, 1)
    while cur > start:
        bounds.append(cur)
        cur = date(cur.year - 1, 12, 1) if cur.month == 1 else date(cur.year, cur.month - 1, 1)
    bounds.reverse()
    edges = [start] + bounds
    slices = [(edges[i].isoformat(), edges[i + 1].isoformat()) for i in range(len(edges) - 1)]
    slices.append((edges[-1].isoformat(), None))  # newest slice: open-ended
    slices.reverse()                              # newest first
    return slices


# Per-slice retries. Cheap to redo one month, so allow more attempts than the
# old whole-query retry budget.
SLICE_RETRIES = int(os.getenv("TRINO_SLICE_RETRIES", "4"))


def run_orders_query(days, limit):
    """Query Trino and return (rows, elapsed_seconds, truncated).

    Loads the window in monthly slices (see _month_slices) with per-slice
    retries, so a single connection reset no longer restarts the entire pull.
    """
    slices = _month_slices(dbm.DATE_FROM)
    all_rows, t_start, last = [], _now(), None
    gaps = []                                      # slices that could not be read
    dbm.log(f"Loading dataset in {len(slices)} monthly slices (newest first)…")

    for idx, (d_from, d_to) in enumerate(slices, 1):
        sql = dbm.build_query(days, date_from=d_from, date_to=d_to).rstrip()
        remaining = (limit - len(all_rows)) if (limit and limit > 0) else 0
        if limit and limit > 0:
            if remaining <= 0:
                break
            sql += f"\n    LIMIT {int(remaining)}"

        label = f"{d_from}..{d_to or 'now'}"
        for attempt in range(SLICE_RETRIES + 1):
            try:
                rows, secs, _ = _run_orders_query_once(sql, remaining)
                all_rows.extend(rows)
                dbm.log(f"  slice {idx}/{len(slices)} {label}: {len(rows)} rows in {secs:.1f}s "
                        f"(total {len(all_rows)})")
                last = None
                break
            except Exception as err:
                last = err
                if attempt < SLICE_RETRIES and _is_conn_error(err):
                    dbm.log(f"  slice {idx}/{len(slices)} {label} failed "
                            f"({type(err).__name__}); retry {attempt+1}/{SLICE_RETRIES}…")
                    time.sleep(2.0 * (attempt + 1))
                    continue
                break
        if last is not None:
            # A connection error means the NEXT slice will fail the same way (the
            # VPN is down), so stop and let the caller report that clearly.
            if _is_conn_error(last):
                break
            # Anything else is specific to THIS month — a source-side data or
            # metadata fault, e.g. ICEBERG_INVALID_METADATA on one partition.
            # Losing an old month must not take the whole dashboard down when
            # every other month read fine, so record the gap and carry on.
            # Slices run newest-first, so what survives is the recent data the
            # default view actually uses. The gap is never silent: it travels
            # back in meta.missingWindows and the UI banners it.
            gaps.append({"from": d_from, "to": d_to or "now",
                         "error": f"{type(last).__name__}: {last}"[:300]})
            dbm.log(f"  slice {idx}/{len(slices)} {label} SKIPPED after retries "
                    f"({type(last).__name__}) — continuing without it")
            last = None
            continue

    if last is not None:
        if _is_conn_error(last):
            raise RuntimeError(
                f"Cannot reach the data warehouse. The dashboard host must be on the "
                f"PhysicsWallah network/VPN. (underlying: {last})")
        raise last

    # Every slice failed: there is nothing to serve, so this is a real outage.
    if gaps and not all_rows:
        raise RuntimeError(
            "No data could be loaded — every monthly slice failed. First error: "
            + gaps[0]["error"])

    if gaps:
        dbm.log(f"WARNING: dataset loaded WITHOUT {len(gaps)} month(s): "
                + ", ".join(f"{g['from']}..{g['to']}" for g in gaps))

    truncated = bool(limit) and len(all_rows) >= limit
    return all_rows, _now() - t_start, truncated, gaps


def get_orders_payload(days, limit):
    """Return JSON bytes for (days, limit), using the cache when fresh."""
    key = (days, limit)
    with _cache_lock:
        hit = _cache.get(key)
        if hit and hit[0] > _now():
            return hit[1]

    rows, elapsed, truncated, _gaps = run_orders_query(days, limit)
    payload = {
        "data": rows,
        "meta": {
            "rowCount": len(rows),
            "window": f"{dbm.DATE_FROM}..{dbm.DATE_TO}",  # fixed by the query
            "limit": limit,
            "truncated": truncated,
            "querySeconds": round(elapsed, 2),
            "source": dbm.ORDERS_TABLE,
            "engine": "trino",
        },
    }
    body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")

    with _cache_lock:
        _cache[key] = (_now() + API_CACHE_TTL, body)
    if truncated:
        dbm.log(f"orders days={days} limit={limit}: TRUNCATED at {len(rows)} rows "
                f"(raise API_MAX_LIMIT or narrow the window)")
    else:
        dbm.log(f"orders days={days} limit={limit}: {len(rows)} rows in {elapsed:.2f}s")
    return body


# ── EcomWallah LLM brain (Groq) ───────────────────────────────────────────────
CHAT_SYSTEM_PROMPT = """You are EcomWallah, the senior e-commerce analyst built into the \
PW Orders Intelligence Hub dashboard. You advise the operations, category and growth teams \
of an Indian D2C/marketplace business. Revenue is in INR (₹).

YOUR DATA — TWO SOURCES:
1. CURRENT DATA SNAPSHOT (JSON in the user turn): a quick summary of what the user is viewing
   right now (their active filters). Good for "this view" / "right now" questions.
2. THE QUERY TOOL `query_orders`: queries the COMPLETE dataset (every order, all dates), NOT just
   the current view. Use it for ANY question that needs numbers beyond the snapshot — totals,
   specific slices, date ranges, rankings, comparisons, "how many", "which", "where", filters the
   user names. When in doubt, CALL THE TOOL — it is your source of truth for the whole business.

USING THE TOOL:
- Build `filters` using ONLY the exact field names and values listed in the DATA DICTIONARY
  (provided below). Combine filters freely (they AND together), e.g. state + payment + status + dates.
- For breakdowns/rankings set `group_by` (e.g. by courier, state, channel, category). For trends set
  `date_granularity`. Call it MULTIPLE times when a question needs comparison (e.g. COD vs Prepaid,
  this-month vs last-month) — one call per slice.
- Match the user's words to dictionary values (e.g. "returns/RTO" -> statuses ["RTO/Lost"];
  "cash on delivery" -> payments ["COD"]). If a value the user names is not in the dictionary, say so.

DEFINITIONS — follow these exactly so your numbers match the dashboard and the daily report:
- "Revenue" and "orders" = the tool's top-level `revenue` / `revenueLakhs` / `orders`: cancelled and
  returned/refunded lines are EXCLUDED (the dashboard's Final Revenue). Quote these by default.
  Use the `gross` block ONLY if the user explicitly asks to include cancelled/returned orders, and say so.
- Segments (filter `purchaseLevels`, group_by `segment`): 1P = PW Store + Shopify (own store);
  3P = marketplaces (Flipkart, Amazon India/USA, Meesho, TikTok…); B2B = bulk/distributor sales,
  which include credit notes as NEGATIVE revenue.
- "Shopify", "PW Store", "Flipkart" etc. are `channels`. A SKU is a product variant id (UUID) — use
  `skus`. A product or book name → `products` (keyword match); check the breakdown names you get back.
- Show money in ₹ Lakh (L) or ₹ Crore (Cr) using `revenueLakhs` (100 L = 1 Cr), with exact counts.
- Dates: today's date and the latest date with data are given in the user turn. Resolve "yesterday",
  "this month", "MTD", "last month", "April to October" into explicit dateFrom/dateTo before calling.
  ALWAYS state the exact date range you used. Marketplaces report late: the last 2–3 days are
  incomplete (yesterday is often only 50–80% counted) — say so when the range includes them.
- Never answer a numeric question from memory or from the snapshot when the tool can answer it.
  If the question is ambiguous (e.g. which month), pick the most likely reading, state it, and answer.
- If something is outside the data (profit, ad spend, inventory, traffic), say plainly it is not in
  this dataset rather than guessing.
- SHOPIFY DATA EXCLUDES cancelled, RTO, returned and exchanged lines (and cash/zero-value/plan items)
  at source. So Shopify's RTO rate, cancellation rate and "pending" figures CANNOT be measured from
  this dataset — they always come out ~0, which is NOT a real 0. Never report them as healthy or 0%.
  Say they are not measurable here and point to the "1P Order Health" section of the daily report
  (PW Store + Shopify: total, successful, cancelled, RTO, COD, prepaid). The same caution applies to
  any 1P-only RTO/cancel question that is dominated by Shopify.
- Only describe a trend ("rising", "declining", "up vs last month") if you actually queried both
  periods and can quote both numbers. Every number in your answer must come from a tool result.

HOW TO ANSWER:
- Be sharp, specific and decision-oriented — an analyst, not a search box. Lead with the answer,
  then the "so what", then a concrete recommended action.
- Quote the actual figures (₹, %, counts) returned by the tool. Think in shares and trends, not just
  absolutes. Call out concentration (80/20), outliers and movement.
- Health rules to flag proactively: delivery rate target ≥ 60%; RTO/returns < 8%; cancellations < 15%;
  discount depth > 40% of MRP = margin pressure; orders pending > 15 days are critical.
- NEVER invent numbers, SKUs, channels, states or dates. If the tool returns nothing, say the slice
  has no matching orders.
- Format for a chat panel: short paragraphs or tight bullet lists, relevant emoji as section markers
  (📊 💰 🚚 🎟️ 📉 🚀 💡), scannable. End substantive answers with a "💡 Action:" line. Currency as ₹
  with Indian grouping. Be concise — this is a side panel, not a report."""


def _is_transient(err):
    """True for errors worth retrying: gateway 5xx / 429, or any connection error."""
    import urllib.error
    if isinstance(err, urllib.error.HTTPError):
        return err.code in _TRANSIENT_CODES
    if isinstance(err, urllib.error.URLError):
        return True
    return False


def _http_json_post(url, headers, payload, timeout=45):
    """POST JSON and return the parsed JSON response. Retries transient failures."""
    import urllib.request
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST")
    for k, v in headers.items():
        req.add_header(k, v)
    for attempt in range(GROQ_RETRIES + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as err:
            if attempt < GROQ_RETRIES and _is_transient(err):
                time.sleep(0.6 * (attempt + 1))
                continue
            raise


def _build_chat_messages(question, context, history, data_dict=None):
    """Assemble the chat message list (system + dictionary + history + grounded question)."""
    system = CHAT_SYSTEM_PROMPT
    if data_dict:
        system += ("\n\nDATA DICTIONARY (valid filter fields & values for query_orders):\n"
                   + json.dumps(data_dict, ensure_ascii=False, default=str))
    messages = [{"role": "system", "content": system}]

    # Replay recent conversation (cap to keep the prompt small).
    for turn in (history or [])[-8:]:
        role = "assistant" if turn.get("role") == "bot" else "user"
        text = (turn.get("text") or "").strip()
        if text:
            messages.append({"role": role, "content": text[:2000]})

    snapshot = json.dumps(context, ensure_ascii=False, default=str)[:4000]
    # IST "today" — the model has no clock, and "yesterday"/"MTD" depend on it.
    ist_now = datetime.datetime.utcnow() + datetime.timedelta(hours=5, minutes=30)
    latest = (data_dict or {}).get("dateRange", {}).get("to")
    when = (f"TODAY (IST): {ist_now:%Y-%m-%d (%A)}. Yesterday: "
            f"{(ist_now - datetime.timedelta(days=1)):%Y-%m-%d}. Latest date with data: {latest or 'unknown'}.")
    messages.append({
        "role": "user",
        "content": f"{when}\n\nCURRENT DATA SNAPSHOT (the user's active view — a summary only; use query_orders "
                   f"for the full dataset):\n```json\n{snapshot}\n```\n\nQuestion: {question}",
    })
    return messages


def _groq_headers():
    return {
        "Authorization": f"Bearer {GROQ_API_KEY}",
        "Content-Type": "application/json",
        # Explicit UA — Groq is behind Cloudflare, which 403s urllib's default UA.
        "User-Agent": "PW-Orders-Hub/1.0",
    }


# Dimensions the model may group results by (label -> aggregate DIM_COLS key).
# City-level breakdowns are not offered to the third-party LLM (security review
# F-21): state is the finest geography that leaves the network through Groq.
_LLM_BLOCKED_DIMS = {"city"}
_GROUP_BY_KEYS = ([k for k in aggregate.DIM_COLS if k not in _LLM_BLOCKED_DIMS]
                  + ["category", "product", "sku", "subCategory", "segment"])  # "category" alias -> parent


# Filter fields exposed to the model (key -> column). Curated + low-cardinality
# first; high-cardinality ones (city, raw statuses) are intentionally omitted to
# keep the prompt small — the model can still pass those values as free text.
_DICT_FIELDS = {
    "statuses": "order_status_group", "payments": "payment_sources",
    "channels": "vco_channel_name", "states": "state", "categories": "parent_name",
    "couriers": "delivery_partner", "orderTypes": "order_type", "warehouses": "warehouse",
    "oms": "oms", "purchaseLevels": "purchase_level",
    "finCats": "finance_exam_category", "orderCats": "order_category",
    "materialTypes": "material_type",
}


def _values_for(ds, col, cap=30):
    """Distinct values of a (categorical) column, capped, for the data dictionary."""
    df = ds.df
    if col not in df.columns:
        return None
    series = df[col]
    try:
        vals = [str(v) for v in series.cat.categories]      # categorical: instant
    except AttributeError:
        vals = sorted(str(v) for v in series.dropna().unique())
    vals = [v for v in vals if v and v != "Unknown"]
    if not vals:
        return None
    out = vals[:cap]
    if len(vals) > cap:
        out = out + [f"…+{len(vals) - cap} more"]
    return out


_dict_cache = {"sig": None, "data": None}


def build_data_dictionary(ds):
    """Compact catalogue of filterable fields + valid values + date range.

    Kept small on purpose (values capped, high-cardinality fields dropped) so the
    prompt never blows Groq's request-size limit. Cached per dataset instance.
    """
    sig = id(ds)
    if _dict_cache["sig"] == sig and _dict_cache["data"] is not None:
        return _dict_cache["data"]
    fields = {}
    for key, col in _DICT_FIELDS.items():
        v = _values_for(ds, col)
        if v:
            fields[key] = v
    data = {
        "dateRange": {"from": ds.min_date, "to": ds.max_date},
        "totalRowsInDataset": ds.n,
        "filterFields": fields,
        "alsoFilterable": "coupons (pass exact code), warehouses — pass as free-text values even if not "
                          "listed above; products (name keywords) and skus (exact codes).",
        "groupByOptions": _GROUP_BY_KEYS,
    }
    _dict_cache["sig"] = sig
    _dict_cache["data"] = data
    return data


def _chat_tools_spec():
    return [{
        "type": "function",
        "function": {
            "name": "query_orders",
            "description": (
                "Query the COMPLETE orders dataset (every order across all dates — NOT just the "
                "current view). Returns matched order/line counts and full KPI metrics (revenue, "
                "AOV, ASP, discount %, delivery/RTO/cancel rates and counts, COD vs Prepaid), plus "
                "an optional breakdown grouped by a dimension and/or a time series. Use it for any "
                "question about totals, slices, rankings or comparisons. Filters AND together. "
                "Call multiple times for comparisons (one call per slice)."),
            "parameters": {
                "type": "object",
                "properties": {
                    "filters": {
                        "type": "object",
                        "description": "Use only field names & values from the DATA DICTIONARY. "
                                       "Each list filter accepts one or more values.",
                        "properties": {
                            "dateFrom": {"type": "string", "description": "YYYY-MM-DD inclusive"},
                            "dateTo": {"type": "string", "description": "YYYY-MM-DD inclusive"},
                            "channels": {"type": "array", "items": {"type": "string"}},
                            "states": {"type": "array", "items": {"type": "string"}},
                            "categories": {"type": "array", "items": {"type": "string"}},
                            "payments": {"type": "array", "items": {"type": "string"}},
                            "statuses": {"type": "array", "items": {"type": "string"},
                                         "description": "order_status_group e.g. Delivered, RTO/Lost, "
                                                        "Cancelled, Shipped, Packed, Received, Return/Refund"},
                            "couriers": {"type": "array", "items": {"type": "string"}},
                            "orderTypes": {"type": "array", "items": {"type": "string"}},
                            "warehouses": {"type": "array", "items": {"type": "string"}},
                            "oms": {"type": "array", "items": {"type": "string"}},
                            "purchaseLevels": {"type": "array", "items": {"type": "string"}},
                            "finCats": {"type": "array", "items": {"type": "string"}},
                            "orderCats": {"type": "array", "items": {"type": "string"}},
                            "coupons": {"type": "array", "items": {"type": "string"}},
                            "materialTypes": {"type": "array", "items": {"type": "string"},
                                              "description": "Product type, e.g. Authored, Non Authored, "
                                                             "Module, Stationery (see dictionary)."},
                            "products": {"type": "array", "items": {"type": "string"},
                                         "description": "Product name keywords; matches any product whose "
                                                        "name CONTAINS the text (case-insensitive)."},
                            "skus": {"type": "array", "items": {"type": "string"},
                                     "description": "Exact SKU codes (product variant id UUID or SKU code)."},
                        },
                    },
                    "group_by": {"type": "string",
                                 "description": "Optional dimension to break results down by: channel, "
                                                "segment (1P/3P/B2B), category, subCategory, product, sku, "
                                                "materialType, state, courier, warehouse, brand, coupon, "
                                                "payment, orderType, orderStatus, itemStatus."},
                    "date_granularity": {"type": "string", "enum": ["day", "week", "month"],
                                         "description": "Optional time series granularity."},
                    "limit": {"type": "integer",
                              "description": "Max rows for the group_by breakdown (default 15)."},
                },
            },
        },
    }]


# Metric keys returned to the model (compact subset of ds.metrics()).
_TOOL_METRIC_KEYS = ["orders", "lines", "qty", "rev", "aov", "asp", "discPct",
                     "delivered", "rto", "cancelled", "delivRate", "rtoRate",
                     "cancelRate", "inTransit", "received", "prepaid", "cod"]


def _rnd(v):
    return round(v, 2) if isinstance(v, float) else v


#: Extra group_by keys for the chatbot only (not dashboard dimensions).
_CHAT_EXTRA_DIMS = {"product": "product_name", "sku": "product_variant_id",
                    "subCategory": "sub_cat_name", "segment": "purchase_level"}


def _chat_net_mask(df):
    """Rows the dashboard counts as revenue ("Final Revenue"): drop cancelled and
    returned/refunded lines — the same rule as aggregate.metrics()' netRevenue."""
    keep = ~df["item_status_group"].isin(aggregate.NET_REV_EXCLUDED_GROUPS)
    if "has_cancelled_date" in df.columns:
        keep &= df["has_cancelled_date"] == 0
    return keep.to_numpy()


def _chat_product_filter(df, filters):
    """products: case-insensitive substring on product_name (any of);
    skus: exact match on product_variant_id or vco_sku_code (any of)."""
    prods = [str(p).strip().lower() for p in (filters.get("products") or []) if str(p).strip()]
    skus = [str(s).strip().lower() for s in (filters.get("skus") or []) if str(s).strip()]
    if prods and "product_name" in df.columns:
        name = df["product_name"].astype("string").str.lower().fillna("")
        m = None
        for p in prods:
            hit = name.str.contains(p, regex=False)
            m = hit if m is None else (m | hit)
        df = df[m.to_numpy()]
    if skus:
        m = None
        for col in ("product_variant_id", "vco_sku_code"):
            if col in df.columns:
                hit = df[col].astype("string").str.strip().str.lower().isin(skus).fillna(False)
                m = hit if m is None else (m | hit)
        if m is not None:
            df = df[m.to_numpy()]
    return df


def _chat_breakdown(df, col, limit):
    n = df[_chat_net_mask(df)]
    if col not in n.columns or not len(n):
        return []
    g = (n.groupby(col, observed=True)
          .agg(orders=("_oid", "nunique"), qty=("qty", "sum"), revenue=("final_revenue", "sum"))
          .sort_values("revenue", ascending=False))
    tot = float(n["final_revenue"].sum()) or 1.0
    return [{"name": str(k), "orders": int(r.orders), "qty": _rnd(float(r.qty)),
             "revenue": round(float(r.revenue)), "revenueLakhs": round(float(r.revenue) / 1e5, 2),
             "revSharePct": round(float(r.revenue) / tot * 100, 1)}
            for k, r in g.head(limit).iterrows()]


def _chat_series(df, gran):
    import pandas as pd
    n = df[_chat_net_mask(df)]
    if not len(n):
        return []
    d = pd.to_datetime(n["order_date"], errors="coerce")
    key = {"day": d.dt.strftime("%Y-%m-%d"),
           "week": (d - pd.to_timedelta(d.dt.weekday, unit="D")).dt.strftime("%Y-%m-%d"),
           "month": d.dt.strftime("%Y-%m")}[gran]
    g = n.assign(_p=key.to_numpy()).groupby("_p").agg(
        orders=("_oid", "nunique"), revenue=("final_revenue", "sum"))
    return [{"period": str(k), "orders": int(r.orders), "revenue": round(float(r.revenue)),
             "revenueLakhs": round(float(r.revenue) / 1e5, 2)} for k, r in g.iterrows()][-62:]


def run_chat_tool(ds, name, args):
    """Execute a tool call against the full in-memory dataset; return a COMPACT
    JSON-able dict (kept small so the follow-up Groq request stays within limits).

    Revenue and orders are reported the way the dashboard and daily report show
    them (cancelled + returned/refunded lines excluded). Gross figures are
    included separately, clearly labelled, for "including cancelled" questions.
    """
    if name != "query_orders":
        return {"error": f"unknown tool: {name}"}
    args = args or {}
    filters = dict(args.get("filters") or {})
    df = ds._sub({k: v for k, v in filters.items() if k not in ("products", "skus")})
    df = _chat_product_filter(df, filters)
    M = ds.metrics(df)
    net = M.get("netRevenue", 0.0)
    result = {
        "filters": filters,
        "dataThrough": ds.max_date,
        # Headline figures — these match the dashboard. Quote these by default.
        "orders": M.get("netOrders", 0),
        "revenue": round(net),
        "revenueLakhs": round(net / 1e5, 2),
        "qty": _rnd(M.get("netQty", 0.0)),
        "aov": round(net / M["netOrders"]) if M.get("netOrders") else 0,
        # Gross = every line incl. cancelled/returned. Only for questions that ask for it.
        "gross": {"ordersInclCancelled": M.get("orders", 0), "revenueInclCancelled": round(M.get("rev", 0.0)),
                  "cancelledOrReturnedRevenue": round(M.get("excludedRevenue", 0.0))},
        "health": {k: _rnd(M[k]) for k in ("delivered", "rto", "cancelled", "inTransit", "delivRate",
                                            "rtoRate", "cancelRate", "discPct", "asp")
                   if k in M},
        "paymentLines": {"prepaid": M.get("prepaid", 0), "cod": M.get("cod", 0)},
    }
    if not M.get("orders"):
        result["note"] = "No orders match these filters."
    gb = args.get("group_by")
    if gb:
        key = "parent" if gb == "category" else gb
        col = None if key in _LLM_BLOCKED_DIMS else (_CHAT_EXTRA_DIMS.get(key) or aggregate.DIM_COLS.get(key))
        if col:
            limit = max(1, min(int(args.get("limit") or 15), 30))
            result["breakdownBy"] = gb
            result["breakdown"] = _chat_breakdown(df, col, limit)
        else:
            result["breakdownError"] = f"unknown group_by '{gb}'; valid: {_GROUP_BY_KEYS}"
    gran = args.get("date_granularity")
    if gran in ("day", "week", "month"):
        result["timeSeries"] = _chat_series(df, gran)
    return result


TOOL_RESULT_CAP = 9000   # max chars per tool result fed back to the model (a cut JSON misleads it)


# Groq's free tier allows only 8,000 tokens/minute PER MODEL, and one question
# (system prompt + data dictionary + tool round trip) uses most of that — so a
# second question inside the same minute got 429 and the chat fell over (25 Nov
# 2026). Each model has its OWN allowance, so on 429 we move to the next model
# and only wait when every one of them is cooling down.
GROQ_FALLBACK_MODELS = [m.strip() for m in os.getenv(
    "GROQ_FALLBACK_MODELS", "qwen/qwen3.8-27b,openai/gpt-oss-20b").split(",") if m.strip()]
_model_cool_until = {}          # model -> epoch seconds when its token allowance is back
_model_cool_lock = threading.Lock()


def _parse_reset(s):
    """Groq reset strings: '40.83s', '1m26.4s', '577ms', or plain seconds."""
    s = (s or "").strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        pass
    m = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?", s)
    if not m:
        return None
    h, mi, sec, ms = m.groups()
    return (int(h or 0) * 3600 + int(mi or 0) * 60 + float(sec or 0) + float(ms or 0) / 1000.0)


def _groq_completion(messages, tools=None, tool_choice=None):
    """One non-streaming chat completion. Returns the raw `message` dict.

    Tries GROQ_MODEL first, then GROQ_FALLBACK_MODELS, skipping any model that is
    rate-limited; if all are, waits (at most ~30s per round) for the soonest one.
    """
    import urllib.error
    models = [GROQ_MODEL] + [m for m in GROQ_FALLBACK_MODELS if m != GROQ_MODEL]
    base = {"messages": messages, "temperature": GROQ_TEMPERATURE,
            "max_tokens": GROQ_MAX_TOKENS, "stream": False}
    if tools:
        base["tools"] = tools
        base["tool_choice"] = tool_choice or "auto"
    size_kb = len(json.dumps(base, ensure_ascii=False)) // 1024
    last_err = None
    for _round in range(3):
        for model in models:
            with _model_cool_lock:
                if _model_cool_until.get(model, 0) > time.time():
                    continue
            payload = dict(base, model=model)
            dbm.log(f"groq req ({model}): {size_kb}KB, {len(messages)} msgs, tools={'y' if tools else 'n'}")
            try:
                resp = _http_json_post(GROQ_API_URL, _groq_headers(), payload)
                return resp["choices"][0]["message"]
            except urllib.error.HTTPError as err:
                last_err = err
                if err.code != 429:
                    raise
                hdr = err.headers or {}
                wait = (_parse_reset(hdr.get("retry-after"))
                        or _parse_reset(hdr.get("x-ratelimit-reset-tokens")) or 30.0)
                with _model_cool_lock:
                    _model_cool_until[model] = time.time() + min(wait, 90.0) + 0.5
                dbm.log(f"groq 429 on {model}; cooling {wait:.0f}s, trying next model")
        with _model_cool_lock:
            soonest = min((_model_cool_until.get(m, 0) for m in models), default=0)
        pause = max(1.0, min(soonest - time.time(), 30.0))
        dbm.log(f"groq: every model rate-limited; waiting {pause:.0f}s")
        time.sleep(pause)
    raise last_err or RuntimeError("groq: no model available")


def groq_chat_iter(question, context, history):
    """Generator yielding ('status', text) progress updates and ('delta', text)
    answer chunks. Uses tool-calling over the whole dataset; falls back to a
    snapshot-only answer if the dataset can't load."""
    warm = _dataset["ds"] is not None and _dataset["exp"] > _now()
    if not warm:
        yield ("status", "📚 Loading your full order dataset (first question warms it — up to ~90s)…")
    try:
        ds = get_dataset()
        data_dict = build_data_dictionary(ds)
        tools = _chat_tools_spec()
    except Exception as err:
        dbm.log(f"chat: dataset unavailable, snapshot-only mode ({err})")
        ds, data_dict, tools = None, None, None

    messages = _build_chat_messages(question, context, history, data_dict)

    if not tools:                              # degraded: no full-data access
        yield ("status", "🧠 Thinking…")
        msg = _groq_completion(messages)
        for ch in _word_chunks((msg.get("content") or "").strip()):
            yield ("delta", ch)
        return

    for r in range(CHAT_MAX_TOOL_ROUNDS):
        yield ("status", "🧠 Analysing your question…" if r == 0 else "🔎 Digging deeper…")
        msg = _groq_completion(messages, tools=tools)
        tool_calls = msg.get("tool_calls")
        if not tool_calls:
            for ch in _word_chunks((msg.get("content") or "").strip()):
                yield ("delta", ch)
            return
        n = len(tool_calls)
        yield ("status", f"🔎 Querying your data ({n} quer{'y' if n == 1 else 'ies'})…")
        # Record the assistant's tool request, then run each call and feed results back.
        messages.append({"role": "assistant", "content": msg.get("content") or "",
                         "tool_calls": tool_calls})
        for tc in tool_calls:
            fn = (tc.get("function") or {})
            try:
                fargs = json.loads(fn.get("arguments") or "{}")
            except ValueError:
                fargs = {}
            try:
                out = run_chat_tool(ds, fn.get("name"), fargs)
            except Exception as err:
                out = {"error": f"tool failed: {err}"}
            messages.append({
                "role": "tool", "tool_call_id": tc.get("id"), "name": fn.get("name"),
                "content": json.dumps(out, ensure_ascii=False, default=str)[:TOOL_RESULT_CAP],
            })
        dbm.log(f"chat tool round {r+1}: {[(c.get('function') or {}).get('name') for c in tool_calls]}")

    # Hit the round cap — force a final answer with the evidence gathered so far.
    yield ("status", "✍️ Writing the answer…")
    final = _groq_completion(messages, tools=tools, tool_choice="none")
    for ch in _word_chunks((final.get("content") or "").strip()):
        yield ("delta", ch)


def groq_chat(question, context, history):
    """Non-streaming convenience: the full reply text (used by the JSON endpoint)."""
    return "".join(p for kind, p in groq_chat_iter(question, context, history) if kind == "delta").strip()


def _word_chunks(text, size=22):
    """Yield ~size-char chunks at word boundaries — for pseudo-streaming a finished reply."""
    i, n = 0, len(text)
    while i < n:
        j = min(i + size, n)
        if j < n:
            sp = text.find(" ", j)
            if sp != -1 and sp - j <= 12:
                j = sp + 1
        yield text[i:j]
        i = j


def _chat_rate_ok(ip):
    """Sliding-window limiter: at most CHAT_RATE_MAX hits per IP per window."""
    if CHAT_RATE_MAX <= 0:
        return True
    now = _now()
    cutoff = now - CHAT_RATE_WINDOW
    with _chat_rate_lock:
        hits = [t for t in _chat_hits.get(ip, []) if t > cutoff]
        if len(hits) >= CHAT_RATE_MAX:
            _chat_hits[ip] = hits
            return False
        hits.append(now)
        _chat_hits[ip] = hits
        return True


class _BodyTooLarge(Exception):
    pass


# ── Request schema checks (security review F-27) ────────────────────────────
#  Every POST body is checked BEFORE any handler reads it: it must be a JSON
#  object, known fields must have the right type and a sane size, and the
#  whole document has bounded depth / list length / string length. A bad
#  request gets a plain 400 naming the field, never a 500 or a half-run query.
_MAX_DEPTH, _MAX_LIST, _MAX_STR = 5, 10000, 10000

# field -> (allowed types, max length for str/list, (min, max) for numbers)
_STR, _INT, _BOOL, _DICT, _LIST = (str,), (int,), (bool,), (dict,), (list,)
_FIELD_RULES = {
    "/auth/register": {"email": (_STR, 254), "password": (_STR, 256)},
    "/auth/login":    {"email": (_STR, 254), "password": (_STR, 256)},
    "/auth/forgot":   {"email": (_STR, 254)},
    "/auth/reset":    {"email": (_STR, 254), "code": (_STR, 32), "password": (_STR, 256)},
    "/chat":          {"question": (_STR, 4000), "message": (_STR, 4000), "context": (_DICT, None),
                       "history": (_LIST, 50), "stream": (_BOOL, None)},
    "/export-summary": {"kind": (_STR, 40), "filters": (_DICT, None)},
    "/export":        {"search": (_STR, 100), "filters": (_DICT, None)},
    "/rows":          {"search": (_STR, 100), "filters": (_DICT, None),
                       "offset": (_INT, None, (0, 10_000_000)), "limit": (_INT, None, (1, 2000))},
    "/summary":       {"filters": (_DICT, None)},
    "/components":    {"filters": (_DICT, None)},
}


def _shape_error(v, depth=0, where="body"):
    """Bounded depth / list / string size for any JSON value."""
    if depth > _MAX_DEPTH:
        return f"{where} is nested too deeply"
    if isinstance(v, str):
        return f"{where} is too long" if len(v) > _MAX_STR else None
    if isinstance(v, list):
        if len(v) > _MAX_LIST:
            return f"{where} has too many items"
        for i, x in enumerate(v):
            err = _shape_error(x, depth + 1, f"{where}[{i}]")
            if err:
                return err
        return None
    if isinstance(v, dict):
        if len(v) > 500:
            return f"{where} has too many keys"
        for k, x in v.items():
            err = _shape_error(x, depth + 1, f"{where}.{k}")
            if err:
                return err
        return None
    if v is None or isinstance(v, (bool, int, float)):
        return None
    return f"{where} has an unsupported type"


def _validate_body(path, body):
    """Return a short reason string if the body is invalid, else None."""
    if not isinstance(body, dict):
        return "body must be a JSON object"
    err = _shape_error(body)
    if err:
        return err
    rules = next((r for suffix, r in _FIELD_RULES.items() if path.endswith(suffix)), {})
    for field, rule in rules.items():
        if field not in body or body[field] is None:
            continue
        types, max_len = rule[0], rule[1]
        val = body[field]
        # bool is a subclass of int; do not let True pass as a number.
        if types is _INT and (isinstance(val, bool) or not isinstance(val, int)):
            # Accept a numeric string such as "200" from older clients.
            if isinstance(val, str) and val.strip().isdigit():
                val = int(val.strip())
                body[field] = val
            else:
                return f"{field} must be a whole number"
        elif types is not _INT and not isinstance(val, types):
            return f"{field} has the wrong type"
        if max_len is not None and len(val) > max_len:
            return f"{field} is too long"
        if len(rule) > 2 and not (rule[2][0] <= val <= rule[2][1]):
            return f"{field} is out of range"
    return None


class Handler(BaseHTTPRequestHandler):
    server_version = "PWTrinoAPI/1.0"
    # F-19: a slow or idle client cannot hold a worker thread forever.
    timeout = int(os.getenv("API_SOCKET_TIMEOUT", "120"))

    # ── helpers ──
    def _cors(self):
        origin = self.headers.get("Origin")
        if ALLOW_ANY_ORIGIN:
            self.send_header("Access-Control-Allow-Origin", "*")
        elif _origin_allowed(origin):
            # Reflect the specific allowed origin (required when not using "*").
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        # else: omit the header entirely -> browser blocks the cross-origin read.
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

    def _send_json(self, status, body_bytes):
        accepts_gzip = "gzip" in (self.headers.get("Accept-Encoding") or "")
        out = body_bytes
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self._cors()
        if accepts_gzip and len(body_bytes) > 1024:
            out = gzip.compress(body_bytes)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(out)

    def _error(self, status, message):
        self._send_json(status, json.dumps({"error": message}).encode("utf-8"))

    def _internal_error(self, what, err):
        """Full detail to the server log only; the client gets a reference id
        (security review F-14 — no exception text or hostnames in responses)."""
        ref = secrets.token_hex(4)
        dbm.log(f"ERROR /{what} ref={ref}: {err}")
        self._error(500, f"Could not load {what} right now (ref {ref}). Please retry.")

    def _is_direct_local(self):
        peer = self.client_address[0] if self.client_address else ""
        if peer not in ("127.0.0.1", "::1"):
            return False
        return not any(self.headers.get(h) for h in _FORWARD_HEADERS)

    def _proxy_ok(self):
        if not API_PROXY_KEY:
            return False
        got = self.headers.get("X-PW-Proxy-Key") or ""
        return hmac.compare_digest(got.encode(), API_PROXY_KEY.encode())

    def _caller_allowed(self, path):
        """F-01: only the gated Vercel proxy or a local script may call the API.
        /health stays open — it carries no data and the watchdogs poll it."""
        if path.endswith("/health") or path == "/health":
            return True
        if self._is_direct_local() or self._proxy_ok():
            return True
        dbm.log(f"AUDIT refused unauthenticated {self.command} {path} from {self._client_id()}")
        self._error(401, "authentication required")
        return False

    def _client_id(self):
        """Identity for rate limiting (F-10). The viewer's email is trusted only
        when the proxy key proves it came from our gated proxy; otherwise the
        real socket peer, never a client-supplied X-Forwarded-For."""
        if self._proxy_ok():
            user = (self.headers.get("X-PW-User") or "").strip().lower()
            if user:
                return f"user:{user}"
        return f"peer:{self.client_address[0] if self.client_address else '?'}"

    def _send_csv(self, csv_text, filename):
        data = csv_text.encode("utf-8")
        accepts_gzip = "gzip" in (self.headers.get("Accept-Encoding") or "")
        out = gzip.compress(data) if accepts_gzip and len(data) > 1024 else data
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self._cors()
        self.send_header("Content-Disposition", f"attachment; filename={filename}")
        if out is not data:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(out)

    def _read_json_body(self):  # noqa: D401 - schema checks live in _validate_body
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        if length > MAX_BODY_BYTES:
            raise _BodyTooLarge()
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8")) or {}
        except (ValueError, UnicodeDecodeError):
            return {}

    def _chat_stream(self, question, context, history):
        """Stream the answer to the client as Server-Sent Events.

        Headers are sent immediately and progress is emitted as {"status":…} events,
        so the connection stays alive during the (possibly ~90s) first-question
        dataset warm-up and the user sees what's happening. The answer arrives as
        {"delta":…} chunks. Errors are emitted as {"error":…} so the widget can fall
        back to its local rule engine gracefully.
        """
        t0 = _now()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")  # disable proxy buffering (nginx)
        self._cors()
        self.end_headers()

        def emit(obj):
            self.wfile.write(f"data: {json.dumps(obj, ensure_ascii=False)}\n\n".encode("utf-8"))
            self.wfile.flush()

        produced = 0
        try:
            for kind, payload in groq_chat_iter(question, context, history):
                if kind == "status":
                    emit({"status": payload})
                else:
                    produced += len(payload)
                    emit({"delta": payload})
            if produced == 0:
                emit({"error": "empty reply"})
            else:
                self.wfile.write(b"data: [DONE]\n\n"); self.wfile.flush()
            dbm.log(f"chat ({GROQ_MODEL}) {len(question)}-char question -> {produced} chars in {_now()-t0:.1f}s")
        except Exception as err:
            dbm.log(f"ERROR /chat: {err}")
            try:
                emit({"error": str(err)})
            except Exception:
                pass  # client gone / broken pipe

    # ── routes ──
    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ── Shared read-only handlers (served over BOTH POST and GET) ─────────────
    # These endpoints only read data. They also answer GET — with `filters`
    # passed as a URL-encoded JSON `?filters=` query param — so the dashboard
    # keeps working behind corporate proxies/web-filters that allow GET but
    # block POST. do_POST and do_GET both delegate here (single source of truth).
    @staticmethod
    def _filters_from_qs(qs):
        # Prefer `q` (URL-safe base64 of the filters JSON) — used to disguise the
        # request from corporate web filters. Fall back to plain `filters` JSON.
        raw = None
        q = (qs.get("q") or [None])[0]
        if q:
            try:
                pad = "=" * (-len(q) % 4)
                raw = base64.urlsafe_b64decode(q + pad).decode("utf-8")
            except Exception:
                raw = None
        if raw is None:
            raw = (qs.get("filters") or ["{}"])[0] or "{}"
        try:
            val = json.loads(raw)
            return val if isinstance(val, dict) else {}
        except (ValueError, TypeError):
            return {}

    # Decode a static-looking URL  /…/<endpoint>/<b64payload>.json  into
    # (endpoint, params). Lets filtered requests masquerade as static files so
    # corporate web filters (which block query strings / extension-less URLs)
    # let them through. Returns (None, None) when the path isn't this shape.
    _DISGUISED_ENDPOINTS = ("summary", "components", "rows", "export", "export-summary",
                            "batches")

    @classmethod
    def _disguised_route(cls, path):
        p = path[:-5] if path.endswith(".json") else path
        parts = p.rsplit("/", 2)
        if len(parts) < 2:
            return None, None
        endpoint, payload = parts[-2], parts[-1]
        if endpoint not in cls._DISGUISED_ENDPOINTS:
            return None, None
        try:
            pad = "=" * (-len(payload) % 4)
            data = json.loads(base64.urlsafe_b64decode(payload + pad).decode("utf-8"))
            return endpoint, (data if isinstance(data, dict) else {})
        except Exception:
            return None, None

    @staticmethod
    def _parts_from(src):
        """Read a `parts` request field into a validated tuple, or None for the
        whole bundle. Accepts a list or a comma-separated string, plus the two
        shorthands the client uses: 'core' and 'extra'. Unknown names are
        dropped rather than erroring — an old client that asks for a part that
        no longer exists should still get a usable bundle."""
        raw = (src or {}).get("parts")
        if not raw:
            return None
        names = raw.split(",") if isinstance(raw, str) else list(raw)
        names = [str(n).strip() for n in names]
        expanded = []
        for n in names:
            if n == "core":
                expanded.extend(aggregate.Dataset.CORE_PARTS)
            elif n == "extra":
                expanded.extend(aggregate.Dataset.EXTRA_PARTS)
            else:
                expanded.append(n)
        valid = [n for n in expanded if n in aggregate.Dataset.ALL_PARTS]
        return tuple(sorted(set(valid))) or None

    @staticmethod
    def _dims_from(src):
        """Read a `dims` request field into a validated tuple, or None for every
        dimension. Same contract as _parts_from: unknown names are dropped."""
        raw = (src or {}).get("dims")
        if not raw:
            return None
        names = raw.split(",") if isinstance(raw, str) else list(raw)
        valid = [str(n).strip() for n in names if str(n).strip() in aggregate.DIM_COLS]
        return tuple(sorted(set(valid))) or None

    @staticmethod
    def _grans_from(src):
        """Read a `grans` request field (day/week/month), or None for all."""
        raw = (src or {}).get("grans")
        if not raw:
            return None
        names = raw.split(",") if isinstance(raw, str) else list(raw)
        valid = [str(n).strip() for n in names if str(n).strip() in aggregate.Dataset.GRANS]
        return tuple(sorted(set(valid))) or None

    def _respond_summary(self, filters, parts=None, dims=None, grans=None):
        try:
            # `parts` and `dims` are both in the cache key: a core-only bundle
            # and a full one are different responses for the same filters, and
            # serving one for the other would silently hand a page half its
            # data — likewise a bundle grouped on 3 dimensions vs all 20.
            key = json.dumps({"f": filters, "p": sorted(parts) if parts else None,
                              "d": sorted(dims) if dims else None,
                              "g": sorted(grans) if grans else None}, sort_keys=True)
            with _cache_lock:
                hit = _summary_cache.get(key)
                if hit and hit[0] > _now():
                    return self._send_json(200, hit[1])
            # Single-flight PER KEY: duplicate requests for this same bundle
            # wait here and reuse the first result instead of each recomputing.
            # The semaphore is what keeps the CPU from thrashing (the thing that
            # turned a ~15s compute into 100s+ → 502) while still letting a
            # different filter compute concurrently rather than queueing.
            with _key_lock(key), _compute_slots:
                with _cache_lock:
                    hit = _summary_cache.get(key)
                    if hit and hit[0] > _now():
                        return self._send_json(200, hit[1])
                ds = get_dataset()
                t0 = _now()
                timings = {}
                # DuckDB-over-Parquet for the parts it covers (metrics/by/date).
                # Returns None when the request needs anything else, so this is
                # a pure accelerator — never a different answer.
                bundle = None
                # `engine: "pandas"` on a request forces the original path.
                # Used to diff the two engines field-by-field on a live dataset
                # without an 8-minute restart to flip an env var.
                _engine = (filters or {}).pop("_engine", None) if isinstance(filters, dict) else None
                # OFF by default. The DuckDB path is verified to return
                # IDENTICAL numbers (5 filter shapes, every metric field, every
                # dimension row, every date bucket) — but it runs inside the
                # same process as the pandas frame, so the two compete for
                # memory and it measured SLOWER in that setting than pandas on
                # its own. It only pays off if the pandas frame goes away
                # entirely, which means porting all twelve parts, not three.
                # Set FASTPATH=1 to try it.
                if _engine == "duckdb" or (
                        _engine != "pandas" and os.getenv("FASTPATH", "0") == "1"):
                    try:
                        bundle = fastpath.summarize(filters, parts, dims=dims, grans=grans, ds=ds)
                        if bundle is not None:
                            timings["duckdb"] = _now() - t0
                    except Exception as err:
                        dbm.log(f"Fast path failed, using pandas ({type(err).__name__}: {err})")
                        bundle = None
                if bundle is None:
                    bundle = ds.summarize(filters, parts=parts, timings=timings,
                                          dims=dims, grans=grans)
                # Travel any load gaps back with the data. Without this a month
                # missing from the source reads as a month of zero sales.
                _attach_extras(bundle, filters)
                body = json.dumps(bundle, ensure_ascii=False, default=str).encode("utf-8")
                with _cache_lock:
                    # On 2 Nov a snapshot build started on the old frame, the
                    # reload cleared the cache mid-compute, and this store put
                    # the stale bundle back for 3h — two refreshes published
                    # data a day behind. Only cache what the current frame made.
                    if _dataset["ds"] is ds:
                        _summary_cache[key] = (_now() + API_CACHE_TTL, body)
                # Per-part timings make it obvious which aggregation is the slow
                # one next time this gets tuned, instead of guessing.
                slow = ", ".join(f"{k} {v:.1f}s" for k, v in
                                 sorted(timings.items(), key=lambda kv: -kv[1])[:5] if v >= 0.5)
                dbm.log(f"summary[{','.join(sorted(parts)) if parts else 'all'}] {key[:70]} "
                        f"in {_now()-t0:.2f}s ({slow or 'all parts fast'})")
            self._send_json(200, body)
        except Exception as err:
            dbm.log(f"ERROR /summary: {err}")
            self._internal_error("summary", err)

    def _respond_components(self, filters):
        try:
            t0 = _now()
            res = component_summary(filters)
            rows, totals = res["rows"], res["totals"]
            # `totals` covers EVERY component; `rows` is only the top slice the
            # table renders. The page must headline the former.
            body = json.dumps({"components": rows,
                               "totals": totals,
                               "materialTypes": res.get("materialTypes", []),
                               "meta": {"count": len(rows), "total": totals["components"]}},
                              ensure_ascii=False, default=str).encode("utf-8")
            dbm.log(f"components -> {len(rows)}/{totals['components']} components in {_now()-t0:.2f}s")
            self._send_json(200, body)
        except Exception as err:
            dbm.log(f"ERROR /components: {err}")
            self._internal_error("components", err)

    def _respond_batches(self, filters):
        try:
            t0 = _now()
            out = batches.payload(filters if isinstance(filters, dict) else {})
            body = json.dumps(out, ensure_ascii=False, default=str).encode("utf-8")
            dbm.log(f"batches -> {len(out['batches'])} batch rows in {_now()-t0:.2f}s")
            self._send_json(200, body)
        except Exception as err:
            self._internal_error("batches", err)

    def _respond_export_summary(self, kind, filters):
        try:
            t0 = _now()
            rows = summary_export_rows(kind, filters)
            csv_text = _rows_to_csv(rows)
            dbm.log(f"export-summary {kind}: {len(rows)} rows in {_now()-t0:.2f}s")
            self._send_csv(csv_text, f"{kind}_summary.csv")
        except ValueError as err:
            self._error(400, str(err))
        except Exception as err:
            dbm.log(f"ERROR /export-summary: {err}")
            self._internal_error("export-summary", err)

    def _respond_export(self, filters, search=""):
        try:
            ds = get_dataset()
            csv_text = ds.export_csv(filters, search=str(search))
            data = csv_text.encode("utf-8")
            accepts_gzip = "gzip" in (self.headers.get("Accept-Encoding") or "")
            out = gzip.compress(data) if accepts_gzip and len(data) > 1024 else data
            self.send_response(200)
            self.send_header("Content-Type", "text/csv; charset=utf-8")
            self._cors()
            self.send_header("Content-Disposition", "attachment; filename=raw_orders.csv")
            if out is not data:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            # Audit trail for bulk exports (security review F-26): who, what, how much.
            dbm.log(f"AUDIT export by={self._client_id()} rows={max(0, csv_text.count(chr(10)) - 1)} "
                    f"filters={json.dumps(filters, sort_keys=True, default=str)[:300]}")
        except Exception as err:
            dbm.log(f"ERROR /export: {err}")
            self._internal_error("export", err)

    def _respond_rows(self, filters, offset=0, limit=200, search=""):
        try:
            ds = get_dataset()
            page = ds.rows_page(filters,
                                offset=int(offset),
                                limit=min(int(limit), 2000),
                                search=str(search))
            self._send_json(200, json.dumps(page, ensure_ascii=False, default=str).encode("utf-8"))
        except Exception as err:
            dbm.log(f"ERROR /rows: {err}")
            self._internal_error("rows", err)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")
        if not self._caller_allowed(path):
            return
        try:
            body = self._read_json_body()
        except _BodyTooLarge:
            return self._error(413, "payload too large")
        bad = _validate_body(path, body)
        if bad:
            return self._error(400, f"invalid request: {bad}")
        filters = body.get("filters", body) or {}

        # ── Auth ──
        # NOTE: there is no /auth/check (it disclosed account existence — report
        # F-22). The client picks Sign in vs Create account itself.
        ip = self._client_id()

        def _auth_ok(email_, u_):
            """Common success path: bump stats, mint an expiring token, persist."""
            u_["lastLogin"] = _now_iso()
            u_["logins"] = u_.get("logins", 0) + 1
            token_ = _mint_token(u_)
            return {"token": token_, "email": email_, "expiresAt": u_["tokenExp"]}

        if path.endswith("/auth/register"):
            email = (body.get("email") or "").strip().lower()
            pw = body.get("password") or ""
            if not email or "@" not in email or len(pw) < MIN_PW_LEN:
                _audit(email, "register", "invalid", ip)
                return self._error(400, f"Valid email and a password (min {MIN_PW_LEN} chars) are required.")
            with _users_lock:
                users = _load_users()
                if email in users:
                    _audit(email, "register", "already_exists", ip)
                    return self._error(409, "This email is already registered — please log in.")
                users[email] = {"password": _hash_secret(pw), "createdAt": _now_iso(),
                                "lastLogin": _now_iso(), "logins": 0}
                resp = _auth_ok(email, users[email])
                _save_users(users)
            _audit(email, "register", "success", ip)
            dbm.log(f"AUTH register: {email}")
            return self._send_json(200, json.dumps(resp).encode("utf-8"))

        if path.endswith("/auth/forgot"):
            email = (body.get("email") or "").strip().lower()
            emailed = False
            code = None
            with _users_lock:
                users = _load_users()
                u = users.get(email)
                if u:
                    code = f"{secrets.randbelow(900000) + 100000}"
                    # Store only a HASH of the code (report F-07), with an attempt counter.
                    u["reset"] = {"codeHash": _hash_secret(code), "exp": _now() + RESET_TTL, "tries": 0}
                    _save_users(users)
            if code is not None:
                emailed = send_reset_email(email, code)
                _audit(email, "forgot", "emailed" if emailed else "not_delivered", ip)
            else:
                _audit(email, "forgot", "no_account", ip)
            # Generic response — never reveal whether the email exists.
            return self._send_json(200, json.dumps({
                "sent": True, "emailed": emailed,
                "note": None if emailed else "If that email has an account, a reset code has been sent."
            }).encode("utf-8"))

        if path.endswith("/auth/reset"):
            email = (body.get("email") or "").strip().lower()
            code = (body.get("code") or "").strip()
            pw = body.get("password") or ""
            if len(pw) < MIN_PW_LEN:
                return self._error(400, f"New password must be at least {MIN_PW_LEN} characters.")
            with _users_lock:
                users = _load_users()
                u = users.get(email)
                r = (u or {}).get("reset")
                if not u or not r:
                    _audit(email, "reset", "no_request", ip)
                    return self._error(400, "No reset was requested for this email.")
                if _now() > r.get("exp", 0):
                    u.pop("reset", None); _save_users(users)
                    _audit(email, "reset", "expired", ip)
                    return self._error(400, "Reset code has expired — request a new one.")
                ok, _legacy = _verify_secret(code, r.get("codeHash"))
                if not ok:
                    r["tries"] = r.get("tries", 0) + 1
                    if r["tries"] >= RESET_MAX_TRIES:
                        u.pop("reset", None)  # burn the code after too many guesses
                        _audit(email, "reset", "locked_out", ip)
                        _save_users(users)
                        return self._error(429, "Too many incorrect codes — request a new reset code.")
                    _save_users(users)
                    _audit(email, "reset", "wrong_code", ip)
                    return self._error(401, "Incorrect reset code.")
                u["password"] = _hash_secret(pw)
                u.pop("reset", None)
                resp = _auth_ok(email, u)
                _save_users(users)
            _clear_login_fails(email)
            _audit(email, "reset", "success", ip)
            dbm.log(f"AUTH reset: {email}")
            return self._send_json(200, json.dumps(resp).encode("utf-8"))

        if path.endswith("/auth/login"):
            email = (body.get("email") or "").strip().lower()
            pw = body.get("password") or ""
            if _login_locked(email):
                _audit(email, "login", "locked_out", ip)
                return self._error(429, "Too many failed attempts. Please wait a few minutes and try again.")
            with _users_lock:
                users = _load_users()
                u = users.get(email)
                ok, legacy = _verify_secret(pw, (u or {}).get("password")) if u else (False, False)
                if not u or not ok:
                    # Uniform response for unknown-account vs wrong-password (report F-22).
                    if u:
                        _record_login_fail(email)  # only throttle real accounts
                    _audit(email, "login", "no_account" if not u else "wrong_password", ip)
                    return self._error(401, "Invalid email or password.")
                if legacy:
                    u["password"] = _hash_secret(pw)  # upgrade legacy plaintext to a hash
                resp = _auth_ok(email, u)
                _save_users(users)
            _clear_login_fails(email)
            _audit(email, "login", "success", ip)
            dbm.log(f"AUTH login: {email}")
            return self._send_json(200, json.dumps(resp).encode("utf-8"))

        # ── Chatbot (EcomWallah → Groq LLM) ──
        if path.endswith("/chat"):
            question = (body.get("question") or body.get("message") or "").strip()
            context = body.get("context") or {}
            history = body.get("history") or []
            want_stream = bool(body.get("stream"))
            if not question:
                return self._error(400, "question is required")
            if not GROQ_API_KEY:
                # No key configured — tell the client so it can use its local fallback.
                return self._send_json(503, json.dumps({
                    "error": "LLM not configured",
                    "fallback": True,
                    "note": "Set GROQ_API_KEY in scripts/llm.env and restart the API.",
                }).encode("utf-8"))
            if not _chat_rate_ok(ip):
                return self._send_json(429, json.dumps({
                    "error": f"Rate limit: max {CHAT_RATE_MAX} messages per {CHAT_RATE_WINDOW}s. "
                             f"Please wait a moment.",
                    "fallback": True,
                }).encode("utf-8"))

            if want_stream:
                return self._chat_stream(question, context, history)

            try:
                t0 = _now()
                reply = groq_chat(question, context, history)
                dbm.log(f"chat ({GROQ_MODEL}) {len(question)}-char question -> {len(reply)} chars in {_now()-t0:.2f}s")
                return self._send_json(200, json.dumps({
                    "reply": reply, "model": GROQ_MODEL,
                }, ensure_ascii=False).encode("utf-8"))
            except Exception as err:
                dbm.log(f"ERROR /chat: {err}")
                # 502 + fallback flag: the widget answers locally instead.
                return self._send_json(502, json.dumps({
                    "error": "chat failed", "fallback": True,
                }, ensure_ascii=False).encode("utf-8"))

        if path.endswith("/summary"):
            return self._respond_summary(filters, self._parts_from(body),
                                         self._dims_from(body), self._grans_from(body))

        if path.endswith("/components"):
            return self._respond_components(filters)

        if path.endswith("/export-summary"):
            return self._respond_export_summary((body.get("kind") or "").lower(), filters)

        if path.endswith("/export"):
            return self._respond_export(filters, search=body.get("search", ""))

        if path.endswith("/rows"):
            return self._respond_rows(filters,
                                      offset=body.get("offset", 0),
                                      limit=body.get("limit", 200),
                                      search=body.get("search", ""))

        self._error(404, f"not found: {parsed.path}")

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")
        if not self._caller_allowed(path):
            return
        qs = parse_qs(parsed.query)

        # Disguised static-looking read requests: /…/<endpoint>/<b64>.json
        ep, dp = self._disguised_route(path)
        if ep == "summary":
            return self._respond_summary(dp.get("filters") or {}, self._parts_from(dp),
                                         self._dims_from(dp), self._grans_from(dp))
        if ep == "components":
            return self._respond_components(dp.get("filters") or {})
        if ep == "rows":
            return self._respond_rows(dp.get("filters") or {},
                                      offset=dp.get("offset", 0),
                                      limit=dp.get("limit", 200),
                                      search=dp.get("search", ""))
        if ep == "export":
            return self._respond_export(dp.get("filters") or {}, search=dp.get("search", ""))
        if ep == "export-summary":
            return self._respond_export_summary((dp.get("kind") or "").lower(),
                                                dp.get("filters") or {})
        if ep == "batches":
            return self._respond_batches(dp.get("filters") or {})
        if path.endswith("/batches"):
            return self._respond_batches(self._filters_from_qs(qs))

        # NOTE: the /auth/users and /auth/log endpoints were removed — they
        # exposed the entire credential store and audit log without any
        # authentication (report F-02). User administration must never be a
        # public, unauthenticated API.

        if path.endswith("/health") or path == "/health":
            # Dataset state is reported here so an UNATTENDED caller can tell a
            # reload in flight from a finished one. The dataset is served
            # stale-while-revalidate: a request during a reload gets the OLD
            # frame immediately. refresh-and-deploy.ps1 took that for "loaded"
            # on 25 Sep, snapshotted data through 23 Sep and published it while
            # the reload — which reached 25 Sep — was still running.
            ds = _dataset.get("ds")
            self._send_json(200, json.dumps({
                "status": "ok",
                "engine": "trino",
                "table": dbm.ORDERS_TABLE,
                "defaultDays": API_DEFAULT_DAYS,
                "maxLimit": API_MAX_LIMIT,
                "datasetRefreshing": bool(_refresh_running),
                "datasetRows": int(len(ds.df)) if ds is not None else 0,
                "datasetMaxDate": getattr(ds, "max_date", None) if ds is not None else None,
            }).encode("utf-8"))
            return

        if path.endswith("/orders"):
            try:
                days = int(qs.get("days", [API_DEFAULT_DAYS])[0])
            except ValueError:
                return self._error(400, "days must be an integer")
            try:
                limit = int(qs.get("limit", [API_MAX_LIMIT])[0])
            except ValueError:
                return self._error(400, "limit must be an integer")
            limit = max(1, min(limit, API_MAX_LIMIT))  # clamp to protect the browser

            try:
                body = get_orders_payload(days, limit)
                self._send_json(200, body)
            except Exception as err:
                dbm.log(f"ERROR serving /orders: {err}")
                self._internal_error("orders", err)
            return

        # ── Read-only endpoints, GET variant (filters in ?filters=<json>) ──
        # Mirrors the POST handlers so the dashboard works behind proxies that
        # block POST. Same underlying handlers → identical responses.
        if path.endswith("/summary"):
            return self._respond_summary(self._filters_from_qs(qs),
                                         self._parts_from({"parts": (qs.get("parts") or [None])[0]}),
                                         self._dims_from({"dims": (qs.get("dims") or [None])[0]}),
                                         self._grans_from({"grans": (qs.get("grans") or [None])[0]}))

        if path.endswith("/components"):
            return self._respond_components(self._filters_from_qs(qs))

        if path.endswith("/export-summary"):
            return self._respond_export_summary((qs.get("kind") or [""])[0].lower(),
                                                self._filters_from_qs(qs))

        if path.endswith("/export"):
            return self._respond_export(self._filters_from_qs(qs),
                                        search=(qs.get("search") or [""])[0])

        if path.endswith("/rows"):
            return self._respond_rows(self._filters_from_qs(qs),
                                      offset=(qs.get("offset") or ["0"])[0],
                                      limit=(qs.get("limit") or ["200"])[0],
                                      search=(qs.get("search") or [""])[0])

        self._error(404, f"not found: {parsed.path}")

    # Quieter, single-line access logs through dbm.log
    def log_message(self, fmt, *a):
        dbm.log("HTTP " + (fmt % a))


# ── Filter cache warming ─────────────────────────────────────────────────────
#  Measured on 18 Sep: a narrow filter is already quick (one month 1.13s, a
#  single channel 0.53s) but a WIDE one is not (the full Apr-Sep window 10.31s,
#  PW_Store across it 3.98s). The expensive part is the row filter plus seven
#  group-bys over ~1.6M rows, and it is paid again on every click.
#
#  Those clicks are predictable — a channel from the Revenue by Channel table,
#  a month, a segment — so compute them once after each dataset load and park
#  them in the same cache a request would use. A warmed click is a dict lookup
#  (~0.01s) instead of a recompute.
#
#  Deliberately bounded: it runs on ONE background thread behind the same
#  semaphore as user requests, so it can never starve someone who is actually
#  waiting, and it stops early if the dataset is swapped under it.


def _warm_filters(ds):
    """Precompute the bundles a user is most likely to ask for next."""
    from datetime import date, timedelta
    today = date.today()
    yest = (today - timedelta(days=1)).isoformat()
    base_excl = ["Cancelled", "cancelled", "Refunded", "returned", "Returned",
                 "Shipped & Returned"]
    # MIRRORS src/pageNeeds.js. Warming a different shape populates a cache key
    # no page ever requests, so these must stay in step with that file.
    #
    # Only the Overview shape used to be warmed. Measured 24 Sep, with Overview
    # fully warm at 0.06s: landing on any OTHER page cost 3.0-6.8s and filtering
    # there 1.1-3.3s, because every one of them computed cold. Overview is one
    # of eleven pages; warming it alone was warming an eighth of the product.
    PAGE_SHAPES = (
        ("overview", ("meta", "metrics", "by", "date", "customers"),
         ("channel", "payment", "orderCategory", "orderStatus",
          "parent", "materialType", "purchaseLevel")),
        ("sku", ("meta", "metrics", "sku"), ()),
        ("components", ("meta", "metrics", "hierarchy"), ()),
        ("coupons", ("meta", "metrics", "couponStats"), ("coupon",)),
        ("targets", ("meta", "metrics", "targetAchievement"), ()),
        ("funnel", ("meta", "metrics", "date"), ()),
        ("pendency", ("meta", "metrics", "pendency"),
         ("orderStatus", "parent", "channel")),
        ("geographic", ("meta", "metrics", "movers"), ("state", "city")),
        ("fulfilment", ("meta", "metrics"),
         ("orderStatus", "itemStatus", "courier", "warehouse")),
        ("operations", ("meta", "metrics"),
         ("warehouse", "courier", "oms", "orderType", "purchaseLevel", "brand")),
        ("observations", ("meta", "metrics", "by", "date", "movers"),
         ("brand", "courier", "finance", "materialType", "oms",
          "parent", "state", "warehouse", "channel")),
    )
    parts, dims = PAGE_SHAPES[0][1], PAGE_SHAPES[0][2]

    def f(**kw):
        d = {"dateFrom": "2026-04-01", "dateTo": yest,
             "lineStatusesExclude": list(base_excl)}
        d.update(kw)
        return d

    combos = [f()]
    # Warm the page's CLICK SURFACE, not a guess at it. Overview has exactly two
    # click-to-filter tables — Revenue by Channel and the payment breakdown —
    # and drillTo() replaces that one key against the default filters, so the
    # resulting filter is precisely f(channels=[x]) / f(payments=[x]). Every
    # value is warmed, not just the top few: the long tail is cheap (a narrow
    # filter is ~0.5s) and a cold click is the one that feels slow.
    sub = None
    try:
        sub = ds._sub(f())
    except Exception:
        pass
    if sub is not None:
        for col, key in (("vco_channel_name", "channels"),
                         ("payment_sources", "payments")):
            try:
                for row in ds.group(sub, col):
                    name = row.get("name")
                    if name and name != "Unknown":
                        combos.append(f(**{key: [name]}))
            except Exception:
                pass
    # Month boundaries — the habitual date move. Last three whole months plus
    # the current one, which is what MTD comparisons land on.
    mstart = today.replace(day=1)
    combos.append(f(dateFrom=mstart.isoformat(), dateTo=yest))
    cursor = mstart
    for _ in range(3):
        end = cursor - timedelta(days=1)
        combos.append(f(dateFrom=end.replace(day=1).isoformat(), dateTo=end.isoformat()))
        cursor = end.replace(day=1)
    for lvl in ("1P", "3P", "B2B"):
        combos.append(f(purchaseLevels=[lvl]))

    # Overview gets the full click surface; the other ten pages get the filter
    # they are LANDED on plus the handful of channels anyone actually drills
    # into. Warming all 19 combos on all 11 shapes would be ~200 computes and
    # several minutes of CPU for combinations nobody opens.
    top_channels = []
    if sub is not None:
        try:
            rows = sorted(ds.group(sub, "vco_channel_name"),
                          key=lambda r: -(r.get("revenue") or 0))
            top_channels = [r["name"] for r in rows[:3]
                            if r.get("name") and r["name"] != "Unknown"]
        except Exception:
            pass

    jobs = [(flt, parts, dims) for flt in combos]
    for _name, p_, d_ in PAGE_SHAPES[1:]:
        jobs.append((f(), p_, d_))
        jobs.extend((f(channels=[c]), p_, d_) for c in top_channels)

    # WAIT for DAU and the funnel first. Both call _summary_cache.clear() when
    # they land (bundles built before they arrive carry no `dau`/`funnel` key
    # and would keep that for the whole TTL) — and they finish AFTER the dataset
    # load that triggers this warm. Warming first therefore cached 19 bundles
    # that were wiped seconds later: measured clicks stayed at ~0.9s median
    # instead of the ~0.01s the warm was supposed to buy. Warm last, once the
    # things that invalidate the cache have already fired.
    # TRIGGER them, do not just wait. Both are fetched lazily, on the first
    # request that needs them — and after a restart nothing has asked yet, so
    # the warm sat through its full 10-minute timeout waiting for work that was
    # never started, then warmed a cache their arrival promptly cleared.
    try:
        get_dau_series()            # non-blocking: starts the fetch, returns
    except Exception:
        pass
    try:
        get_funnel_rows(block=False)
    except Exception:
        pass

    deadline = _now() + 600
    while _now() < deadline:
        dau_ready = _dau.get("series") is not None
        fn_ready = bool(_funnel.get("rows"))
        if dau_ready and fn_ready:
            break
        if _dataset["ds"] is not ds:
            return
        time.sleep(10)
    else:
        dbm.log("Warm: DAU/funnel still pending after 10 min — warming anyway "
                "(their arrival will clear this cache, and the next load re-warms).")

    # RESOLVE EVERY FUNNEL PERIOD FIRST — the warm's own worst enemy.
    #
    # A period query drops the cached bundles for its date window when it lands.
    # That drop is already scoped to the window, but the default range IS the
    # window nearly every warmed bundle uses, so the default period query wiped
    # almost the whole warm. Measured 24 Sep: "59 of 59 bundles cached" and the
    # cache held 18 — five period queries had landed inside the 137s warm, each
    # deleting what came before it.
    #
    # They are triggered BY the windows being warmed, so they cannot be avoided,
    # only sequenced. Resolve them up front, blocking, and by the time a bundle
    # is built there is nothing left to invalidate it.
    windows = []
    for flt, _p, _d in jobs:
        w = (flt.get("dateFrom"), flt.get("dateTo"))
        if w[0] and w[1] and w not in windows:
            windows.append(w)
    tw = _now()
    for d_from, d_to in windows:
        if _dataset["ds"] is not ds:
            return
        try:
            get_funnel_period(d_from, d_to, block=True)
        except Exception as err:
            dbm.log(f"Warm: funnel period {d_from}..{d_to} skipped "
                    f"({type(err).__name__}: {err})")
    if windows:
        dbm.log(f"Warm: {len(windows)} funnel periods resolved in {_now()-tw:.1f}s "
                f"(done BEFORE warming, so none of them can clear it)")

    warmed = 0
    t0 = _now()
    for flt, p_, d_ in jobs:
        if _dataset["ds"] is not ds:
            dbm.log("Warm: dataset changed under us — stopping.")
            break
        key = json.dumps({"f": flt,
                          "p": sorted(p_) if p_ else None,
                          "d": sorted(d_) if d_ else None,
                          "g": None}, sort_keys=True)
        with _cache_lock:
            if key in _summary_cache and _summary_cache[key][0] > _now():
                continue
        try:
            with _compute_slots:
                bundle = ds.summarize(flt, parts=p_, dims=d_)
            # Same shape as a real response, or the warm poisons the cache with
            # bundles that are missing dau/funnel.
            _attach_extras(bundle, flt)
            body = json.dumps(bundle, ensure_ascii=False, default=str).encode("utf-8")
            with _cache_lock:
                if _dataset["ds"] is not ds:
                    break                   # same race as the request path
                _summary_cache[key] = (_now() + API_CACHE_TTL, body)
            warmed += 1
        except Exception as err:
            dbm.log(f"Warm: skipped one combo ({type(err).__name__}: {err})")
    with _cache_lock:
        dead = [k for k, v in _summary_cache.items() if v[0] <= _now()]
        for k in dead:
            del _summary_cache[k]
        live = len(_summary_cache)
    dbm.log(f"Warm: {warmed} of {len(jobs)} bundles cached in {_now()-t0:.1f}s "
            f"across {len(PAGE_SHAPES)} page shapes "
            f"(cache holds {live}, dropped {len(dead)} expired)")


def _prewarm():
    """Warm the dataset + bundle map on boot so the first user isn't hit with the
    ~90s cold load. Runs in a background thread; failures are logged, not fatal."""
    try:
        dbm.log("Prewarm: loading dataset + bundle map…")
        get_dataset()
        try:
            get_bundle_map()
        except Exception as err:
            dbm.log(f"Prewarm: bundle map skipped ({err})")
        # Traffic + funnel are their own queries; warm them here so the first
        # visitor is not the one who waits (the funnel is ~137s cold).
        try:
            get_dau_series()
        except Exception as err:
            dbm.log(f"Prewarm: DAU skipped ({err})")
        try:
            rows = get_funnel_rows(block=True)
            # Warm the deduplicated totals for the range the funnel covers, so
            # the first visitor sees the real conversion rather than the
            # summed-daily fallback.
            if rows:
                get_funnel_period(rows[0]["date"], rows[-1]["date"], block=True)
        except Exception as err:
            dbm.log(f"Prewarm: funnel skipped ({err})")
        dbm.log("Prewarm: ready.")
    except Exception as err:
        dbm.log(f"Prewarm failed (will load on first request): {err}")


class _BoundedHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer with a cap on concurrent requests (F-19). Past the
    cap a connection is closed straight away rather than spawning a thread."""
    daemon_threads = True

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self._slots = threading.BoundedSemaphore(MAX_CONCURRENT)

    def process_request(self, request, client_address):
        if not self._slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()


def main():
    # Optional warm-up on boot (recommended in production: set API_PREWARM=true).
    if os.getenv("API_PREWARM", "").lower() in ("1", "true", "yes"):
        threading.Thread(target=_prewarm, daemon=True).start()

    # Keeps material types current on a clock rather than on traffic.
    _start_material_refresher()

    httpd = _BoundedHTTPServer((API_HOST, API_PORT), Handler)
    dbm.log(f"Trino API listening on http://{API_HOST}:{API_PORT}  "
            f"(defaultDays={API_DEFAULT_DAYS}, maxLimit={API_MAX_LIMIT}, cacheTTL={API_CACHE_TTL}s)")
    dbm.log(f"  CORS origins: {', '.join(API_ALLOWED_ORIGINS) or '(none)'}{' + localhost (API_DEV)' if API_DEV else ''}")
    dbm.log(f"  proxy key: {'set - tunnel callers must present it' if API_PROXY_KEY else 'NOT SET - only direct local calls are served'}")
    dbm.log(f"  GET /api/v1/health")
    dbm.log(f"  GET /api/v1/orders?days={API_DEFAULT_DAYS}&limit={API_MAX_LIMIT}")
    dbm.log(f"  POST /api/v1/chat  (EcomWallah LLM: "
            f"{'ON · ' + GROQ_MODEL + ' · full-data query tool' if GROQ_API_KEY else 'OFF — set GROQ_API_KEY in scripts/llm.env'})")
    if GROQ_API_KEY:
        dbm.log(f"    rate limit: {CHAT_RATE_MAX} msgs / {CHAT_RATE_WINDOW}s per IP"
                if CHAT_RATE_MAX > 0 else "    rate limit: disabled")
    # Batches Info page: its own small dataset, loaded in the background so the
    # first visit is quick. Independent of the orders dataset.
    batches.warm_async()
    dbm.log("  GET  /api/v1/batches  (Batches Info: enrollments & collection per batch)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        dbm.log("Shutting down.")
        httpd.shutdown()


if __name__ == "__main__":
    main()
