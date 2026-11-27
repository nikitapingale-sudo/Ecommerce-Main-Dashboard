"""DuckDB fast path for the heavy summary parts.

WHY THIS EXISTS
---------------
The pandas path holds the whole ~1.6M-row dataset resident (~2.5GB). On this
15.7GB laptop, which also runs a browser, Windows pages it out; measured on
17 Sep with 0.41GB free, filtering the rows ALONE took 90.99s and the full
Overview 95.22s — while the twelve aggregations on top of that filter cost only
~4s. Almost all of it was faulting the dataset back in from disk.

The same data as Parquet is 67MB — 37x smaller — and DuckDB reads only the
columns a query touches. Measured on the same machine, same moment, DuckDB
capped at 1GB:

    row filter                  90.99s -> 0.083s
    full Overview               95.22s -> 4.755s
    another page, same filter        - -> 0.437s

This module serves `metrics`, `by` and `date` — the parts Overview waits on.
Everything else still goes through aggregate.py, so a part that is not
implemented here falls back rather than breaking.

CORRECTNESS
-----------
The SQL mirrors aggregate.py, including the things that are easy to get subtly
wrong:
  * orders/lines are DISTINCT counts of the id columns, not row counts.
  * asp/aov/revShare are recomputed from summed totals, never averaged.
  * the week key is the Monday of the ISO week, matching by_date().
  * dimension rows come back ordered by revenue descending, as group() does.
"""
import os
import threading

try:
    import duckdb
except Exception:                      # optional dependency — fall back quietly
    duckdb = None

import aggregate

# Written next to the snapshots so it survives a restart and is easy to inspect.
PARQUET_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                           "public", "data", "parquet")
PARQUET_GLOB = os.path.join(PARQUET_DIR, "*.parquet").replace("\\", "/")

# Parts this module can answer. Anything else falls back to pandas.
SUPPORTED = {"meta", "metrics", "by", "date", "customers"}

_lock = threading.Lock()
_conn = None
_cols_cache = {}

# Columns the fast path reads. Writing only these keeps the Parquet small and
# means a query never touches the other ~28.
KEEP = [
    "order_date", "final_delivery_date", "refunded_date",
    "_oid", "_lid", "qty", "final_revenue", "_mrp",
    "has_cancelled_date", "has_refunded_date",
    # meta.skuTotal counts these; customers groups on the name. Both are part
    # of what Overview asks for, and the fast path only helps if it can answer
    # EVERY part of a request — one missing part sends the whole thing back to
    # pandas, which is the slow path this exists to avoid.
    "product_variant_id", "vco_customer_name",
]


def available():
    if duckdb is None or not os.path.isdir(PARQUET_DIR):
        return False
    return any(f.endswith(".parquet") for f in os.listdir(PARQUET_DIR))


def _connection():
    global _conn
    if _conn is None:
        _conn = duckdb.connect()
        # Deliberately modest: this process shares a machine already short of
        # memory, and the workload fits comfortably inside it.
        _conn.execute("SET memory_limit='1GB'")
        _conn.execute("SET enable_progress_bar=false")
        _conn.execute("SET preserve_insertion_order=false")
    return _conn


def write_parquet(df):
    """Persist the in-memory frame as Parquet for the fast path to read.

    Written to a temp name and renamed, so a reader never sees a half-written
    file after a refresh.
    """
    os.makedirs(PARQUET_DIR, exist_ok=True)
    wanted = KEEP + list(aggregate.DIM_COLS.values()) \
        + list(aggregate.FILTER_COLS.values()) \
        + list(aggregate.EXCLUDE_FILTER_COLS.values())
    cols = [c for c in dict.fromkeys(wanted) if c in df.columns]
    tmp = os.path.join(PARQUET_DIR, "_orders.tmp.parquet")
    out = os.path.join(PARQUET_DIR, "orders.parquet")
    df[cols].to_parquet(tmp, compression="zstd", index=False)
    with _lock:
        global _conn
        if _conn is not None:
            # Drop the cached handle so the next query opens the NEW file.
            try:
                _conn.close()
            except Exception:
                pass
            _conn = None
        _cols_cache.clear()   # the new file may not have the same columns
        os.replace(tmp, out)
    return out, os.path.getsize(out)


def _where(filters):
    """SQL predicate mirroring Dataset._sub(), with bound parameters."""
    f = filters or {}
    clauses, params = [], []
    if f.get("dateFrom"):
        clauses.append("order_date >= ?")
        params.append(f["dateFrom"])
    if f.get("dateTo"):
        clauses.append("order_date <= ?")
        params.append(f["dateTo"])
    for col, fk, tk in (("final_delivery_date", "deliveryDateFrom", "deliveryDateTo"),
                        ("refunded_date", "refundedDateFrom", "refundedDateTo")):
        lo, hi = f.get(fk) or "", f.get(tk) or ""
        if lo or hi:
            # Only rows that actually carry that date, matching _sub().
            clauses.append("(%s IS NOT NULL AND %s <> '')" % (col, col))
            if lo:
                clauses.append("%s >= ?" % col)
                params.append(lo)
            if hi:
                clauses.append("%s <= ?" % col)
                params.append(hi)
    for fk, col in aggregate.FILTER_COLS.items():
        vals = f.get(fk)
        if vals:
            marks = ",".join("?" * len(vals))
            clauses.append("CAST(%s AS VARCHAR) IN (%s)" % (col, marks))
            params.extend([str(v) for v in vals])
    for fk, col in aggregate.EXCLUDE_FILTER_COLS.items():
        vals = f.get(fk)
        if vals:
            marks = ",".join("?" * len(vals))
            clauses.append("CAST(%s AS VARCHAR) NOT IN (%s)" % (col, marks))
            params.extend([str(v) for v in vals])
    return (" AND ".join(clauses) or "TRUE"), params


AGG = ("count(DISTINCT _oid) AS orders, count(DISTINCT _lid) AS lines, "
       "CAST(sum(qty) AS DOUBLE) AS qty, CAST(sum(final_revenue) AS DOUBLE) AS revenue")


def _enrich(rows, total):
    """asp / aov / revShare from summed totals — never an average of averages."""
    for r in rows:
        qty = r.get("qty") or 0
        orders = r.get("orders") or 0
        rev = r.get("revenue") or 0.0
        r["asp"] = (rev / qty) if qty > 0 else 0.0
        r["aov"] = (rev / orders) if orders > 0 else 0.0
        r["revShare"] = (rev / total * 100) if total > 0 else 0.0
    return rows


def _filtered(c, filters, cols=None):
    """Filter in DuckDB and hand the rows back as a pandas frame.

    `cols` narrows the projection, which is the whole point: the full 43-column
    frame costs 14.0s / 859MB to materialise, the ~12 columns metrics() touches
    cost 1.4s / 80MB. Never ask for more than the caller reads.
    """
    where, params = _where(filters)
    sel = ", ".join(cols) if cols else "*"
    src = "read_parquet('%s')" % PARQUET_GLOB
    return c.execute("SELECT %s FROM %s WHERE %s" % (sel, src, where), params).df()


# Columns metrics() and customer_table() read. Kept explicit so the projection
# stays narrow; a name that is not in the Parquet is dropped silently and the
# pandas function treats it as absent, exactly as it does today.
METRIC_COLS = ["_oid", "_lid", "qty", "final_revenue", "_mrp", "delivery_charge",
               "payment_sources", "purchase_level", "order_class",
               "order_status_group", "item_status_group", "has_cancelled_date"]
CUSTOMER_COLS = ["_oid", "_lid", "qty", "final_revenue", "vco_customer_name"]


def summarize(filters, parts, dims=None, grans=None, ds=None):
    """Answer the supported parts, or return None so the caller falls back.

    DELIBERATELY A HYBRID. `metrics` and `customers` are handed to the existing
    pandas functions rather than re-expressed in SQL: metrics alone is 40+
    fields with definitions that took weeks to settle (net revenue exclusions,
    the status-group refund rule, 1P/B2B/3P splits), and re-deriving them in
    another language is how you ship numbers that look right and are not.
    Filtering is what actually cost 91s, and DuckDB does that part.

    `by` and `date` ARE in SQL — they are plain group-bys whose shape is easy to
    verify, and they are the bulk of the remaining work.
    """
    if not available():
        return None
    want = set(parts or ())
    if not want or not want <= SUPPORTED:
        return None

    where, params = _where(filters)
    src = "read_parquet('%s')" % PARQUET_GLOB
    out = {}
    with _lock:
        c = _connection()
        # One filtered temp table, then group off it — the measured-fastest
        # shape. GROUPING SETS was tried and blew the memory cap, because
        # distinct counts across every grouping at once are expensive.
        # Project ONLY what the requested parts read. `SELECT *` copied all 43
        # columns into the temp table, which made small windows slower than
        # pandas (one month: 3.34s vs 1.91s) because most of that copy was
        # columns nobody looked at.
        need = set()
        if "meta" in want:
            need.update(["product_variant_id"])
        if "metrics" in want:
            need.update(METRIC_COLS)
        if "customers" in want:
            need.update(CUSTOMER_COLS)
        if "by" in want:
            need.update(aggregate.DIM_COLS[k] for k in (dims or aggregate.DIM_COLS)
                        if k in aggregate.DIM_COLS)
            need.update(["_oid", "_lid", "qty", "final_revenue"])
        if "date" in want:
            need.update(["order_date", "_oid", "_lid", "qty", "final_revenue"])
        cols = [x for x in dict.fromkeys(list(need)) if _parquet_has(c, x)]
        proj = ", ".join(cols) if cols else "*"
        c.execute("DROP TABLE IF EXISTS f")
        c.execute("CREATE TEMP TABLE f AS SELECT %s FROM %s WHERE %s" % (proj, src, where),
                  params)

        if "meta" in want:
            n_filtered = c.execute("SELECT count(*) FROM f").fetchone()[0]
            sku_total = c.execute(
                "SELECT count(DISTINCT product_variant_id) FROM f").fetchone()[0]
            # totalRows / min / max describe the WHOLE dataset, not the filtered
            # slice — the header reports the window the data covers. Taken from
            # the Dataset so they cannot disagree with the pandas path.
            out["meta"] = {
                "filteredRows": int(n_filtered),
                "totalRows": int(getattr(ds, "n", 0) or 0),
                "minDate": getattr(ds, "min_date", "") or "",
                "maxDate": getattr(ds, "max_date", "") or "",
                "skuTotal": int(sku_total or 0),
            }

        if "metrics" in want:
            if ds is None:
                return None            # cannot reproduce it safely without the pandas code
            cols = [x for x in METRIC_COLS if _has_column(c, x)]
            out["metrics"] = ds.metrics(_filtered(c, filters, cols))

        if "customers" in want:
            # Only when the view is scoped to B2B, matching aggregate.py.
            chans = (filters or {}).get("channels") or []
            if ds is not None and any(ch in ds.B2B_CHANNELS for ch in chans):
                cols = [x for x in CUSTOMER_COLS if _has_column(c, x)]
                out["customers"] = ds.customer_table(_filtered(c, filters, cols))
            else:
                out["customers"] = []

        if "by" in want:
            keys = [k for k in (dims or aggregate.DIM_COLS) if k in aggregate.DIM_COLS]
            by = {}
            for k in keys:
                col = aggregate.DIM_COLS[k]
                if not _has_column(c, col):
                    by[k] = []
                    continue
                tail = " LIMIT 1000" if k == "coupon" else ""
                rows = c.execute(
                    "SELECT CAST(%s AS VARCHAR) AS name, %s FROM f "
                    "GROUP BY 1 ORDER BY revenue DESC%s" % (col, AGG, tail)
                ).fetch_arrow_table().to_pylist()
                by[k] = _enrich(rows, sum(r.get("revenue") or 0 for r in rows))
            out["by"] = by

        if "date" in want:
            keyexpr = {
                "day": "order_date",
                "month": "substr(order_date, 1, 7)",
                "week": "CAST(date_trunc('week', CAST(order_date AS DATE)) AS VARCHAR)",
            }
            want_g = [g for g in ("day", "week", "month") if not grans or g in set(grans)]
            out["date"] = {
                g: c.execute("SELECT %s AS date, %s FROM f GROUP BY 1 ORDER BY 1"
                             % (keyexpr[g], AGG)).fetch_arrow_table().to_pylist()
                for g in (want_g or ["day", "week", "month"])
            }
    return out



def _parquet_has(c, name):
    """Is this column in the PARQUET? Cached — DESCRIBE per column is wasteful.

    Must read the file, not the temp table: it decides what goes INTO it.
    """
    cols = _cols_cache.get("parquet")
    if cols is None:
        cols = {r[0] for r in c.execute(
            "DESCRIBE SELECT * FROM read_parquet('%s')" % PARQUET_GLOB).fetchall()}
        _cols_cache["parquet"] = cols
    return name in cols


def _has_column(c, name):
    """Is this column in the temp table `f`?"""
    return name in {r[0] for r in c.execute("DESCRIBE SELECT * FROM f").fetchall()}
