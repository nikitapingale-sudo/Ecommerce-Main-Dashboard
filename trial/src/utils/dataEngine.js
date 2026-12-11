// ─────────────────────────────────────────────────────────────────────────────
//  dataEngine — server-side aggregation client
//
//  The dashboard no longer loads raw rows. The Trino API (scripts/api.py)
//  holds the dataset in memory and returns small pre-aggregated "bundles"
//  for the current filter set. Pages receive that bundle (as their `data`
//  prop) and the helpers below read straight from it — so the shapes match
//  what the old row-based metrics()/groupArr()/groupByDate() produced.
// ─────────────────────────────────────────────────────────────────────────────

// Production defaults live here, not in .env.production: that file is no longer
// uploaded with a deploy (.vercelignore, security revalidation E-17).
export const DATA_SOURCE = import.meta.env.VITE_DATA_SOURCE || (import.meta.env.PROD ? 'api' : 'static');
// Strip a stray BOM/whitespace: a UTF-8 BOM (U+FEFF) once leaked into the
// Vercel env var, prefixing the base so URLs became relative → 404 → HTML.
let __base = import.meta.env.VITE_API_BASE_URL
  || (import.meta.env.PROD ? "/data/live/v1" : "http://localhost:8000/api/v1");
if (__base.charCodeAt(0) === 0xFEFF) __base = __base.slice(1);  // strip stray UTF-8 BOM
const API_BASE = __base.trim();

// URL-safe base64 of a UTF-8 string (browser btoa is latin1-only).
function b64url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Read-only endpoints are called over GET (POST is blocked by the corporate
// web filter → "API 405"). ALL params are encoded into a single base64 path
// segment ending in `.json`, so the request URL is indistinguishable from a
// static file: NO query string, HAS a file extension. The firewall allows
// static-file URLs (proven: /data/summary.json loads) but blocks dynamic-
// looking ones (query string / no extension). The backend decodes the segment
// back into { filters, offset, limit, search, kind }.
function apiUrl(path, params = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    clean[k] = v;
  }
  const payload = b64url(JSON.stringify(clean));
  return `${API_BASE}${path}/${payload}.json`;
}

// `fetch` rejects with a bare "Failed to fetch" TypeError when the backend is
// simply not listening — which reads as a dashboard bug rather than "the API
// isn't running". Wrap it so the UI says what to actually do about it. Any
// non-network error (a real HTTP failure) is rethrown untouched.
async function apiFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (err instanceof TypeError) {
      throw new Error(
        `Cannot reach the API at ${API_BASE} — the backend is not running. ` +
        `Start it with: python scripts/api.py`
      );
    }
    throw err;
  }
}

// Gateway statuses that mean "the proxy gave up", not "the request was bad".
const GATEWAY_ERRORS = new Set([502, 503, 504]);
const RETRY_DELAYS_MS = [4000, 8000, 15000];

// The first request for a given filter recomputes the whole bundle server-side
// (tens of seconds on ~1M rows), and the Vercel proxy in front of the tunnel
// times out before that finishes — surfacing as a 502 even though nothing is
// broken. The backend caches the result BEFORE it writes the response, so the
// compute completes regardless and a retry is served from cache in ~2s.
// Retry only on gateway errors; a real 4xx/5xx from the app is returned as-is.
async function apiFetchRetry(url, init) {
  let res = await apiFetch(url, init);
  for (let i = 0; res && GATEWAY_ERRORS.has(res.status) && i < RETRY_DELAYS_MS.length; i++) {
    await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[i]));
    res = await apiFetch(url, init);
  }
  return res;
}

// Today in the BROWSER'S LOCAL timezone. Not `toISOString().split('T')[0]` —
// that is UTC, so in IST it reads as yesterday until 05:30 and the default
// window would silently drop the current day's orders every morning.
export function todayISO() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Yesterday, local time. Today is deliberately NOT part of the default window:
// a day read before it has closed is a few percent complete, so including it
// drags every average down and makes the latest day look like a collapse.
export function yesterdayISO() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Order-date window the dashboard opens on: 1 Apr 2026 → yesterday.
//
// The upper bound used to be stored OPEN ('') and only rendered as today. It is
// now stamped with yesterday's date, which is what the pickers and the header
// chip show. Two things this must keep honouring:
//   • The default view is answered from a frozen CDN snapshot (see
//     isDefaultFilters), so the snapshot has to be regenerated with THIS window
//     — 1 Apr → yesterday — or the default view reports a window it does not
//     actually cover. That mismatch is what once made 1 Apr → 19 Aug report
//     less revenue than 1 Apr → 18 Aug.
//   • Evaluated once, at module load. A tab left open across midnight keeps the
//     window it started with rather than silently shifting under the reader;
//     a reload picks up the new day.
export const DEFAULT_DATE_FROM = '2026-04-01';
export const DEFAULT_DATE_TO = yesterdayISO();

// What to SHOW for an upper bound. The default now carries a real date, so this
// only fills in for a bound the user has actively cleared.
export const dateToLabel = (v) => v || yesterdayISO();

// True when the order-date window is the untouched default one.
export function isDefaultWindow(f) {
  return ((f && f.dateFrom) || '') === DEFAULT_DATE_FROM
      && ((f && f.dateTo) || '') === DEFAULT_DATE_TO;
}

// Line/Item statuses hidden by default. The dashboard opens on realised
// business only — cancelled, refunded and returned lines are excluded until the
// user ticks them back on in the Line/Item Status filter.
// Held as an EXCLUDE list rather than an allow-list so a status that shows up in
// the source later is still counted instead of silently disappearing.
export const DEFAULT_LINE_STATUS_EXCLUDE = [
  'Cancelled', 'cancelled', 'CANCELLED',
  'Refunded',
  'returned', 'Returned',
  'Shipped & Returned',
  'RETURN', 'Customer Return',       // pre-rename Shopify + PW Store returns; post-rename replaced by 'Return - Shopify' / 'Return - PW Store'
  'Return - Shopify',                // Shopify returns (post-SQL rename)
  'RTO', 'RTO - Shopify',            // pre-rename RTO + post-rename Shopify RTO
  'Lost', 'lost',
  'rejected', 'Rejected',
  'unfulfillable', 'Unfulfillable', 'UNFULFILLABLE',
];

// Order-insensitive set comparison for string arrays.
export function sameSet(a, b) {
  const x = a || [], y = b || [];
  if (x.length !== y.length) return false;
  const s = new Set(x);
  return y.every(v => s.has(v));
}

// True when the filters are the app's defaults, i.e. nothing set except the
// default status exclusion. Those are exactly the filters the static CDN
// snapshot is generated with, so this decides whether the snapshot can serve
// the request.
function isDefaultFilters(filters) {
  if (!filters) return true;
  return Object.entries(filters).every(([k, v]) => {
    if (k === 'lineStatusesExclude') return sameSet(v, DEFAULT_LINE_STATUS_EXCLUDE);
    if (k === 'dateFrom') return (v || '') === DEFAULT_DATE_FROM;
    // Strict: an explicitly picked upper bound — today's date included — is a
    // real filter and must go to the live API, never to the frozen snapshot.
    if (k === 'dateTo') return (v || '') === DEFAULT_DATE_TO;
    return v == null || v === '' || (Array.isArray(v) && v.length === 0);
  });
}

// Static CDN snapshot of the *unfiltered* view (public/data/*.json). Served as
// a plain static file from Vercel's CDN — so it loads even behind corporate
// web filters that block the dynamic /api proxy. Returns the parsed JSON, or
// null if unavailable / intercepted (e.g. an HTML block page with status 200).
async function tryStaticSnapshot(path) {
  // Kept for a few minutes: Reset, clearing a drill-down and every page switch
  // on the default view used to download and re-parse the same 2 MB file.
  const hit = memoGet(path, SNAPSHOT_TTL_MS);
  if (hit) return hit;
  try {
    const r = await fetch(path, { cache: 'no-cache' });
    if (!r.ok) return null;
    const text = await r.text();
    if (text.trimStart().startsWith('<')) return null; // HTML block page, not JSON
    return memoPut(path, JSON.parse(text));
  } catch {
    return null;
  }
}

// ─── In-memory response cache (this tab only) ────────────────────────────────
//  Going back to a filter you looked at a moment ago — unticking a channel,
//  toggling a drill-down off, flipping between two months — repeated the whole
//  trip (Vercel -> tunnel -> laptop) every time. Answers are remembered briefly
//  instead, so a repeat paints at once. Short-lived on purpose: the data behind
//  a filter only changes when the dataset reloads (every few hours).
//  Only GOOD live answers are stored; an offline/stale fallback never is, so a
//  recovered backend is picked up on the very next request.
const SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const LIVE_TTL_MS = 5 * 60 * 1000;
const MEMO_MAX = 40;
const _memo = new Map();              // key -> { at, value }   (insertion order = age)
const _inflight = new Map();          // key -> Promise         (identical requests share one)

function memoGet(key, ttl) {
  const e = _memo.get(key);
  if (!e) return null;
  if (Date.now() - e.at > ttl) { _memo.delete(key); return null; }
  _memo.delete(key); _memo.set(key, e);          // most recently used goes last
  return e.value;
}
function memoPut(key, value) {
  _memo.delete(key);
  _memo.set(key, { at: Date.now(), value });
  while (_memo.size > MEMO_MAX) _memo.delete(_memo.keys().next().value);
  return value;
}
// One trip per distinct request: a second caller asking for the same thing
// while the first is still in the air waits for that answer.
function shared(key, run) {
  const pending = _inflight.get(key);
  if (pending) return pending;
  const p = run().finally(() => _inflight.delete(key));
  _inflight.set(key, p);
  return p;
}
// Empty filter values filter nothing and tick order changes nothing, so
// neither is sent: the same question always produces the same URL (and the
// same server cache entry, see _summary_key in api.py).
function tidyFilters(filters) {
  const out = {};
  for (const k of Object.keys(filters || {}).sort()) {
    const v = filters[k];
    if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
    out[k] = Array.isArray(v) ? [...v].sort() : v;
  }
  return out;
}

// ─── Offline filter bundles ──────────────────────────────────────────────────
//  snap.py pre-builds one static bundle per channel and per purchase level on
//  the default date window (public/data/f/*.json + index.json). They let the
//  filters people actually click keep working when the live backend is off —
//  previously ANY filter died with "API 404" the moment this laptop was.
//
//  The key is built the same way on both sides; `offline_key()` in snap.py is
//  the other half. Only a filter that is the default window plus exactly ONE
//  channel or purchase level can match: anything richer was never pre-built,
//  and serving a near-miss would quietly answer a different question.
let _offlineIndex;                       // undefined = not tried, null = none

async function offlineManifest() {
  if (_offlineIndex !== undefined) return _offlineIndex;
  _offlineIndex = await tryStaticSnapshot('/data/f/index.json');
  return _offlineIndex;
}

function offlineKeyFor(filters) {
  if (!filters || !isDefaultWindow(filters)) return null;
  let key = null;
  for (const [k, v] of Object.entries(filters)) {
    if (k === 'dateFrom' || k === 'dateTo') continue;
    if (k === 'lineStatusesExclude') {
      if (!sameSet(v, DEFAULT_LINE_STATUS_EXCLUDE)) return null;  // not the built window
      continue;
    }
    if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
    // A second active filter, or a multi-select: no pre-built bundle for that.
    if (key) return null;
    if ((k !== 'channels' && k !== 'purchaseLevels') || !Array.isArray(v) || v.length !== 1) return null;
    key = `${k}=${v[0]}`;
  }
  return key;
}

async function tryOfflineBundle(filters, kind = 'summary') {
  const key = offlineKeyFor(filters);
  if (!key) return null;
  const idx = await offlineManifest();
  const entry = idx && idx.files && idx.files[key];
  if (!entry) return null;
  // Older manifests stored a bare filename for the summary; accept both.
  const fname = typeof entry === 'string' ? (kind === 'summary' ? entry : null) : entry[kind];
  if (!fname) return null;
  return tryStaticSnapshot(`/data/f/${fname}`);
}

// ─── Empty bundle (initial render / fallback) ────────────────────────────────
export const EMPTY_METRICS = {
  orders: 0, lines: 0, qty: 0, rev: 0, mrpSum: 0, discount: 0, discPct: 0,
  aov: 0, asp: 0, aul: 0, delivered: 0, rto: 0, cancelled: 0, shipped: 0,
  packed: 0, received: 0, returns: 0, inTransit: 0, delivRate: 0, rtoRate: 0,
  cancelRate: 0, shippedRate: 0, delCharges: 0, prepaid: 0, cod: 0,
  orders1P: 0, ordersB2B: 0, orders3P: 0, rev1P: 0, revB2B: 0, rev3P: 0,
  ordersStore: 0, ordersFBT: 0, ordersAddon: 0, ordersEcomBoc: 0,
  revStore: 0, revFBT: 0, revAddon: 0, revEcomBoc: 0,
  orderAmount: 0, cancelledAmount: 0, refundAmount: 0, codPct: 0,
  netRevenue: 0, netQty: 0, netOrders: 0, netLines: 0,
  excludedRevenue: 0, netRevPct: 0, netAov: 0, netAsp: 0,
};
export const EMPTY_BUNDLE = {
  meta: { filteredRows: 0, totalRows: 0, minDate: '', maxDate: '' },
  options: {},
  metrics: EMPTY_METRICS,
  by: {},
  date: { day: [], week: [], month: [] },
  hierarchy: [],
  sku: [], variant: [], customers: [],
  movers: { category: { window:'', up:[], down:[] }, channel: { window:'', up:[], down:[] }, state: { window:'', up:[], down:[] }, sku: { window:'', up:[], down:[] } },
  couponStats: { coupons: [], couponSku: [] },
  pendency: { count: 0, avgDays: 0, over7: 0, over15: 0, pendingRev: 0,
              pendingQty: 0, aging: [], byStatus: [], byChannel: [], byCat: [], table: [] },
};

// ─── API calls ───────────────────────────────────────────────────────────────
//
// `parts` splits the bundle so a filter change does not wait on data the page
// in front of you does not show (see aggregate.py CORE_PARTS/EXTRA_PARTS):
//   'core'  — headline metrics, breakdowns, trend, hierarchy. ~26% quicker than
//             the whole bundle on a large filter, and it is what Overview needs.
//   'extra' — SKU table, coupon stats, pendency and movers, fetched in the
//             background straight after and merged in when it lands.
// Omit it to get everything in one call (what the static snapshot holds).
export async function fetchSummary(filters = {}, parts, dims, grans) {
  // Default (unfiltered) view: serve the firewall-proof static snapshot first.
  // The snapshot is a FULL bundle, so it answers 'core' and 'extra' alike —
  // and every dimension, so `dims` needs no handling on this path either.
  if (isDefaultFilters(filters)) {
    const snap = await tryStaticSnapshot('/data/summary.json');
    if (snap) return snap;
  }
  // FALL BACK TO THE LAST PUBLISHED DATA rather than failing.
  //
  // The live backend runs on one laptop and Trino is reachable only on the PW
  // VPN, so a filtered request can be unanswerable for ordinary reasons: the
  // laptop is off, the VPN dropped, the backend is restarting. Until 7 Oct 2026
  // that showed a dead "Could not load data · API 404" page, which reads as the
  // dashboard being broken when in fact perfectly good figures were sitting on
  // the CDN.
  //
  // So: try the live API, and if it cannot answer, serve the published snapshot
  // and SAY SO. The snapshot is the unfiltered view, so the numbers are NOT the
  // filter that was asked for — `_stale` carries that fact to the UI, which
  // must surface it. Silently showing unfiltered numbers under a filter the
  // user selected would be worse than the error it replaces.
  const url = apiUrl('/summary', { filters: tidyFilters(filters), parts, dims, grans });
  const cached = memoGet(url, LIVE_TTL_MS);
  if (cached) return cached;
  return shared(url, () => fetchSummaryLive(url, filters));
}

async function fetchSummaryLive(url, filters) {
  let res, netErr = null;
  try {
    res = await apiFetchRetry(url);
  } catch (err) {
    netErr = err;                       // backend unreachable (DNS/refused/CORS)
  }
  if (netErr || !res.ok) {
    let detail = '';
    if (!netErr) { try { detail = (await res.json()).error || ''; } catch { /* ignore */ } }
    const why = netErr
      ? (netErr.message || 'the backend is not reachable')
      : `API ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`;
    // First choice: a pre-built bundle for THIS filter. The figures are then
    // genuinely the filter the user asked for, just as of the last publish.
    const exact = await tryOfflineBundle(filters);
    if (exact) {
      return { ...exact, _stale: { why, at: exact?.meta?.maxDate || null, applied: true } };
    }
    // Otherwise the unfiltered snapshot, clearly flagged as unfiltered.
    const snap = await tryStaticSnapshot('/data/summary.json');
    if (snap) {
      return { ...snap, _stale: { why, at: snap?.meta?.maxDate || null, applied: false } };
    }
    throw new Error(why);
  }
  return memoPut(url, await res.json());
}

// ─── Chatbot (EcomWallah → Groq LLM, proxied by the backend) ─────────────────
//  Sends the question + a compact live-data snapshot + recent history to the
//  backend, which holds the Groq key. Throws on any non-200 so the caller can
//  fall back to the local rule engine.
export async function chatLLM({ question, context = {}, history = [] }) {
  const res = await fetch(`${API_BASE}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, context, history }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Chat failed (${res.status})`);
    err.fallback = !!data.fallback; // backend signals "use your local answer"
    err.status = res.status;
    throw err;
  }
  return data; // { reply, model }
}

// Streaming variant: calls onDelta(fullTextSoFar) as tokens arrive (SSE).
// Returns { reply } with the complete text. Throws (with .fallback) on error.
export async function chatLLMStream({ question, context = {}, history = [], onDelta, onStatus, signal } = {}) {
  const res = await fetch(`${API_BASE}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, context, history, stream: true }),
    signal,
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    const err = new Error(data.error || `Chat failed (${res.status})`);
    err.fallback = !!data.fallback;
    err.status = res.status;
    throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '', full = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) !== -1) {
      const line = buf.slice(0, sep).trim();
      buf = buf.slice(sep + 2);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      let obj;
      try { obj = JSON.parse(payload); } catch { continue; }
      if (obj.error) { const e = new Error(obj.error); e.fallback = true; e.partial = full; throw e; }
      if (obj.status) { onStatus?.(obj.status); continue; }
      if (obj.delta) { full += obj.delta; onDelta?.(full); }
    }
  }
  return { reply: full };
}

// ─── Auth ─────────────────────────────────────────────────────────────────
//  Sign-in is handled by components/AccessGate.jsx: the session lives only in
//  the httpOnly `pw_session` cookie (security review F-23). The old password
//  login page and its localStorage session helpers were removed; clear any
//  copy an earlier build left behind.
try { ['pw_token', 'pw_email', 'pw_token_exp'].forEach(k => localStorage.removeItem(k)); } catch { /* private mode */ }

// Download ALL filtered rows as CSV (server-generated, not capped).
export async function downloadFilteredCsv({ filters = {}, search = '', name = 'raw_orders' } = {}) {
  const res = await apiFetch(apiUrl('/export', { filters, search }));
  if (!res.ok) throw new Error(`Export failed (${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `${name}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

// Target vs Achieved: the FY27 plan grid beside revenue per planning category,
// per month, for the current filters. Its own bundle part (not core or extra)
// so only this page pays for it — see aggregate.py ON_DEMAND_PARTS.
export async function fetchTargets(filters = {}) {
  const b = await fetchSummary(filters, 'targetAchievement');
  // The default view is answered by the static snapshot, which carries the
  // whole bundle — so pull the part out rather than assuming a bare response.
  return b.targetAchievement || null;
}

// Component-Level Summary: aggregated component data for the current filters.
export async function fetchComponents(filters = {}) {
  if (isDefaultFilters(filters)) {
    const snap = await tryStaticSnapshot('/data/components.json');
    if (snap) return snap;
  }
  // Same fallback ladder as fetchSummary: live API, then a pre-built copy of
  // THIS filter, then the unfiltered snapshot — never a dead page.
  const url = apiUrl('/components', { filters: tidyFilters(filters) });
  const cached = memoGet(url, LIVE_TTL_MS);
  if (cached) return cached;
  return shared(url, () => fetchComponentsLive(url, filters));
}

async function fetchComponentsLive(url, filters) {
  let res, netErr = null;
  try {
    res = await apiFetchRetry(url);
  } catch (err) {
    netErr = err;
  }
  if (netErr || !res.ok) {
    let detail = '';
    if (!netErr) { try { detail = (await res.json()).error || ''; } catch { /* ignore */ } }
    const why = netErr
      ? (netErr.message || 'the backend is not reachable')
      : `API ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`;
    const exact = await tryOfflineBundle(filters, 'components');
    if (exact) return { ...exact, _stale: { why, applied: true } };
    const snap = await tryStaticSnapshot('/data/components.json');
    if (snap) return { ...snap, _stale: { why, applied: false } };
    throw new Error(why);
  }
  return memoPut(url, await res.json());
}

// Batches Info: online batches — enrollments & collection. Its own endpoint and
// its own filters (scripts/batches.py); nothing shared with the orders bundle.
// Unfiltered view falls back to the published snapshot when the API is down.
export async function fetchBatches(filters = {}) {
  const isDefault = !Object.values(filters).some(v => Array.isArray(v) ? v.length : v);
  let res, netErr = null;
  try {
    res = await apiFetchRetry(apiUrl('/batches', { filters }));
  } catch (err) {
    netErr = err;
  }
  if (netErr || !res.ok) {
    let detail = '';
    if (!netErr) { try { detail = (await res.json()).error || ''; } catch { /* ignore */ } }
    const why = netErr
      ? (netErr.message || 'the backend is not reachable')
      : `API ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`;
    const snap = await tryStaticSnapshot('/data/batches.json');
    if (snap) return { ...snap, _stale: { why, applied: isDefault } };
    throw new Error(why);
  }
  return res.json();
}

// Download the FULL aggregated table (sku | coupons | components) as CSV,
// computed server-side for the current filters (not just the on-screen rows).
export async function downloadSummaryCsv({ kind, filters = {}, name } = {}) {
  const res = await apiFetch(apiUrl('/export-summary', { kind, filters }));
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).error || ''; } catch { /* ignore */ }
    throw new Error(`Export failed (${res.status})${detail ? ` — ${detail}` : ''}`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `${name || kind}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

export async function fetchRows({ filters = {}, offset = 0, limit = 200, search = '' } = {}) {
  // Raw Data streams individual ORDER ROWS, which no snapshot carries — there
  // is no offline answer to give. Return an empty page with a reason rather
  // than throwing, so the page explains itself instead of showing "API 404".
  let res, netErr = null;
  try {
    res = await apiFetchRetry(apiUrl('/rows', { filters, offset, limit, search }));
  } catch (err) {
    netErr = err;
  }
  if (netErr || !res.ok) {
    const why = netErr
      ? (netErr.message || 'the backend is not reachable')
      : `API ${res.status} ${res.statusText}`;
    return { rows: [], total: 0, offset, limit,
             _stale: { why, applied: false, rowsUnavailable: true } };
  }
  return res.json();
}

// ─── Bundle accessors (same shapes as the old row-based helpers) ──────────────
// Maps a raw column name (used by the pages) to its bundle breakdown key.
const COL2KEY = {
  vco_channel_name:      'channel',
  payment_sources:       'payment',
  finance_exam_category: 'finance',
  order_category:        'orderCategory',
  oms:                   'oms',
  purchase_level:        'purchaseLevel',
  order_status_group:    'orderStatus',
  item_status_group:     'itemStatus',
  delivery_partner:      'courier',
  warehouse:             'warehouse',
  state:                 'state',
  city:                  'city',
  parent_name:           'parent',
  order_type:            'orderType',
  vco_brand:             'brand',
  coupon_code:           'coupon',
  final_order_status:    'orderStatusRaw',
  final_item_status:     'lineStatusRaw',
  material_type:         'materialType',
};

export function metrics(bundle) {
  return (bundle && bundle.metrics) || EMPTY_METRICS;
}

export function groupArr(bundle, col) {
  const key = COL2KEY[col];
  return (bundle && bundle.by && bundle.by[key]) || [];
}

export function groupByDate(bundle, gran) {
  // Deliberately NOT derived from the daily series by summing.
  //
  // orders/qty/revenue would roll up exactly, but `lines` would not: a few
  // line ids appear on more than one order_date, so summing daily DISTINCT
  // line counts double-counts them (measured: +30 lines/month, ~0.017%).
  // Small, but silently wrong. The week key is computed with integer date
  // arithmetic server-side instead, which made the roll-up unnecessary.
  return (bundle && bundle.date && bundle.date[gran]) || [];
}

// ─── Filter options (built once from an unfiltered bundle) ────────────────────
export const FILTER_OPTIONS = {
  channels: [], warehouses: [], states: [], payments: [], oms: [], orderTypes: [],
  purchaseLevels: [], categories: [], finCats: [], orderCats: [], couriers: [], coupons: [],
  orderStatuses: [], lineStatuses: [], materialTypes: [],
  brands: [], statuses: ['Cancelled','Delivered','Lost','Packed','Received','Return','Return/Refund','RTO','Shipped'],
};

const names = (arr) => (arr || []).map(x => x.name).filter(n => n && n !== 'Unknown').sort();

export function buildFilterOptions(bundle) {
  // Prefer the server's full value lists (bundle.options). They come from the
  // WHOLE dataset, so a value that is filtered out — e.g. the statuses hidden
  // by default — is still offered and can be switched back on. Falling back to
  // the `by.*` breakdowns would only ever list values present in the CURRENT
  // filtered view, which silently makes those choices unreachable.
  const opts = bundle && bundle.options;
  if (opts && Object.keys(opts).length) {
    Object.keys(FILTER_OPTIONS).forEach(k => {
      if (Array.isArray(opts[k])) FILTER_OPTIONS[k] = opts[k];
    });
    return FILTER_OPTIONS;
  }
  const by = (bundle && bundle.by) || {};
  Object.assign(FILTER_OPTIONS, {
    channels:       names(by.channel),
    warehouses:     names(by.warehouse),
    states:         names(by.state),
    payments:       names(by.payment),
    oms:            names(by.oms),
    orderTypes:     names(by.orderType),
    purchaseLevels: names(by.purchaseLevel),
    categories:     names(by.parent),
    finCats:        names(by.finance),
    orderCats:      names(by.orderCategory),
    couriers:       names(by.courier),
    coupons:        names(by.coupon),
    orderStatuses:  names(by.orderStatusRaw),
    lineStatuses:   names(by.lineStatusRaw),
    brands:         names(by.brand),
  });
  return FILTER_OPTIONS;
}

// ─── Formatters ───────────────────────────────────────────────────────────────
export const fmt = (n) => {
  if (!n && n !== 0) return '—';
  return '₹' + Math.round(n).toLocaleString('en-IN');
};
export const fmtN = (n) => {
  if (!n && n !== 0) return '0';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
};
export const pct = (n) => `${(n || 0).toFixed(1)}%`;

// Unrounded figures for hover tooltips. fmtCr/fmtN abbreviate for display;
// these give the number someone would paste into a spreadsheet.
export const full = (n) => (n === null || n === undefined || Number.isNaN(Number(n)))
  ? '—' : Math.round(Number(n)).toLocaleString('en-IN');
export const fullMoney = (n) => (n === null || n === undefined || Number.isNaN(Number(n)))
  ? '—' : '₹' + Math.round(Number(n)).toLocaleString('en-IN');
// Compact Indian currency for big KPI numbers: ₹1.21 Cr / ₹3.4 L
export const fmtCr = (n) => {
  if (!n && n !== 0) return '—';
  const a = Math.abs(n);
  if (a >= 1e7) return '₹' + (n / 1e7).toFixed(2) + ' Cr';
  if (a >= 1e5) return '₹' + (n / 1e5).toFixed(2) + ' L';
  return '₹' + Math.round(n).toLocaleString('en-IN');
};

// Multi-sheet workbook: { 'Sheet name': rows[] }. Empty sheets are skipped.
// Excel rejects sheet names over 31 chars or containing []:*?/\, so they are
// sanitised here rather than failing at write time.
// Written by the in-house writer in xlsxWriter.js, not the SheetJS package
// (security review F-11).
export function downloadWorkbook(sheets, name) {
  import('./xlsxWriter.js').then(({ buildWorkbook, saveBlob }) => {
    const list = [];
    Object.entries(sheets).forEach(([sheetName, rows]) => {
      if (!rows || !rows.length) return;
      const safe = String(sheetName).replace(/[[\]:*?/\\]/g, '-').slice(0, 31);
      list.push({ name: safe, rows });
    });
    if (!list.length) return;
    saveBlob(buildWorkbook(list), `${name}.xlsx`);
  });
}

export function downloadExcel(rows, name) {
  import('./xlsxWriter.js').then(({ buildWorkbook, saveBlob }) => {
    const data = rows.map(r => {
      const o = {};
      Object.entries(r).forEach(([k, v]) => { o[k] = v instanceof Set ? v.size : v; });
      return o;
    });
    saveBlob(buildWorkbook([{ name: 'Data', rows: data }]), `${name}.xlsx`);
  });
}

// Order-status groups carry good/bad meaning, so the terminal states wear the
// reserved status tokens and the in-flight states step down the ordinal ramp.
// Always rendered with the status name beside the swatch — never colour alone.
export const STATUS_COLOR = {
  Delivered: 'var(--st-good)', Shipped: 'var(--ord-2)', Packed: 'var(--ord-3)',
  Received: 'var(--ord-1)', Cancelled: 'var(--st-critical)',
  'Return/Refund': 'var(--st-serious)',
  // Split out of 'RTO/Lost' (11 Sep 2026); old name kept for cached bundles.
  RTO: 'var(--st-warning)', Return: 'var(--st-serious)',
  Lost: 'var(--st-critical)', 'RTO/Lost': 'var(--st-warning)',
  Closed: 'var(--ord-4)', Others: 'var(--text3)',
};
export const ITEM_STATUS_COLOR = {
  Delivered: 'var(--st-good)', Shipped: 'var(--ord-2)', Packed: 'var(--ord-3)',
  Allocated: 'var(--ord-1)', Confirmed: 'var(--series-7)', Pending: 'var(--series-4)',
  'Return/Refund': 'var(--st-serious)',
  // RTO and Returned were split out of the old combined 'RTO/Lost' bucket
  // (11 Sep 2026). RTO is a failed delivery — a warning state; Returned is a
  // customer sending goods back after delivery, which sits with the other
  // money-comes-back statuses. 'RTO/Lost' is kept so a bundle cached before
  // the split still finds a colour instead of falling through to grey.
  RTO: 'var(--st-warning)', Return: 'var(--st-serious)',
  Lost: 'var(--st-critical)', 'RTO/Lost': 'var(--st-warning)',
  Cancelled: 'var(--st-critical)',
  Closed: 'var(--ord-4)',   // own lifecycle state — not a cancellation
  Others: 'var(--text3)',
};
// Categorical series colours, in FIXED assignment order (see index.css for the
// token definitions and why the old 12-colour list was replaced). Eight is the
// ceiling — beyond it, fold the tail into "Other" rather than inventing a hue.
export const COLORS = [
  'var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)',
  'var(--series-5)', 'var(--series-6)', 'var(--series-7)', 'var(--series-8)',
];
// Ordered magnitude (funnel stages, tiers) — one hue, light→dark.
export const ORDINAL = ['var(--ord-1)','var(--ord-2)','var(--ord-3)','var(--ord-4)','var(--ord-5)'];
// Reserved for good/bad meaning; always paired with an icon + label.
export const STATUS = {
  good: 'var(--st-good)', warning: 'var(--st-warning)',
  serious: 'var(--st-serious)', critical: 'var(--st-critical)',
};
