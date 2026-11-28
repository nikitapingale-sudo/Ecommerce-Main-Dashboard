"""Batches Info: enrollments and collection per online batch.

Self-contained: its own Trino queries, its own in-memory cache, its own
filters. Nothing here touches the orders dataset or any other page.

Source (same logic as the reference query the business shared):
  cdp.mview.gold_dbt_online_business   one row per order: exam, finance exam
                                       category, batch, converted_date,
                                       businessoffering, collection
  cdp.cdp_revenue.gold_batches_pw      batch master: type, status, language,
                                       created / start / end dates, mode
                                       (batch_type = free / paid)

The reference query pivots offerings into columns. Here the data is held in
LONG form (one row per exam x category x batch x date x offering) so any
filter can be applied before pivoting; the batch table is pivoted on the way
out, giving exactly the reference query's columns.

Enrollments = COUNT(DISTINCT orderid); Collection = SUM(collection), both
exactly as the reference query defines them.
"""
import datetime
import threading
import time

import pandas as pd

import dbm

START_DATE = "2026-04-01"
TTL_SECONDS = 2 * 3600          # Trino side refreshes during the day; 2h is plenty
RETRY_SECONDS = 300

# Display order of offerings (matches the reference query's column order).
OFFERINGS = ["INFINITY", "INFINITY_PRO", "REGULAR", "RENEW_EXTEND", "NONE", "OTHER", "BLANK"]

FACT_SQL = f"""
WITH base AS (
    SELECT exam, financeexamcategory, batchid, batch, converted_date, orderid, collection,
           COALESCE(NULLIF(TRIM(businessoffering), ''), 'BLANK') AS offering
    FROM cdp.mview.gold_dbt_online_business
    WHERE converted_date >= DATE '{START_DATE}'
)
SELECT exam, financeexamcategory, batchid, batch, converted_date, offering,
       COUNT(DISTINCT orderid) AS orders,
       SUM(collection)         AS collection
FROM base
GROUP BY 1, 2, 3, 4, 5, 6
"""

BATCH_SQL = """
SELECT _id AS batch_id, type AS batch_type, status AS batch_status,
       language AS batch_language,
       CAST(createdat AS DATE) AS batch_created_at,
       CAST(startdate AS DATE) AS batch_start_date,
       CAST(enddate   AS DATE) AS batch_end_date,
       batch_type AS mode
FROM cdp.cdp_revenue.gold_batches_pw
"""

# filter key -> column
DIM_FILTERS = {
    "exams": "exam",
    "finCats": "fincat",
    "offerings": "offering",
    "batchTypes": "btype",
    "modes": "mode",
    "statuses": "status",
    "languages": "language",
}
BREAKDOWNS = {
    "exam": "exam", "finCat": "fincat", "offering": "offering", "batchType": "btype",
    "mode": "mode", "status": "status", "language": "language",
}

_state = {"df": None, "exp": 0, "loaded_at": None, "loading": False, "error": None}
_lock = threading.Lock()
_load_lock = threading.Lock()
_cache = {}
_CACHE_MAX = 64


def _clean(s, blank="Unknown"):
    s = s.astype("string").str.strip()
    return s.fillna(blank).replace("", blank)


def _load():
    t0 = time.time()
    conn = dbm.trino_prod_conn()
    try:
        cur = conn.cursor()
        cur.execute(FACT_SQL)
        fact = pd.DataFrame(cur.fetchall(), columns=[c[0] for c in cur.description])
        cur.execute(BATCH_SQL)
        info = pd.DataFrame(cur.fetchall(), columns=[c[0] for c in cur.description])
    finally:
        try:
            conn.close()
        except Exception:
            pass
    if fact.empty:
        raise ValueError("gold_dbt_online_business returned no rows since " + START_DATE)

    info = info.drop_duplicates("batch_id")
    df = fact.merge(info, how="left", left_on="batchid", right_on="batch_id")
    out = pd.DataFrame({
        "exam": _clean(df["exam"]),
        "fincat": _clean(df["financeexamcategory"]),
        "batchid": _clean(df["batchid"], ""),
        "batch": _clean(df["batch"], ""),
        "date": pd.to_datetime(df["converted_date"]).dt.strftime("%Y-%m-%d"),
        "offering": _clean(df["offering"], "BLANK"),
        "orders": pd.to_numeric(df["orders"], errors="coerce").fillna(0).astype("int64"),
        "collection": pd.to_numeric(df["collection"], errors="coerce").fillna(0.0),
        "btype": _clean(df["batch_type"]),
        "status": _clean(df["batch_status"]),
        "language": _clean(df["batch_language"]),
        "mode": _clean(df["mode"]),
    })
    for src, dst in (("batch_created_at", "created"), ("batch_start_date", "start"),
                     ("batch_end_date", "end")):
        out[dst] = pd.to_datetime(df[src], errors="coerce").dt.strftime("%Y-%m-%d").fillna("")
    for c in ("exam", "fincat", "offering", "btype", "status", "language", "mode"):
        out[c] = out[c].astype("category")
    dbm.log(f"Batches: {len(out):,} rows ({out['batchid'].nunique():,} batches, "
            f"{int(out['orders'].sum()):,} enrollments) from Trino in {time.time()-t0:.1f}s")
    return out


def get_df(block=True):
    """The long-form frame, refreshed every TTL_SECONDS. Stale-while-revalidate:
    once loaded, an expired frame keeps serving while a background reload runs."""
    with _lock:
        df, fresh = _state["df"], _state["exp"] > time.time()
        if df is not None and fresh:
            return df
        if df is not None and not _state["loading"]:
            _state["loading"] = True
            threading.Thread(target=_refresh, name="batches-refresh", daemon=True).start()
            return df
        if df is not None:
            return df
    if not block:
        return None
    _refresh()
    if _state["df"] is None:
        raise RuntimeError(_state["error"] or "batches data could not be loaded")
    return _state["df"]


def _refresh():
    with _load_lock:
        with _lock:
            if _state["df"] is not None and _state["exp"] > time.time():
                _state["loading"] = False
                return
        try:
            df = _load()
            with _lock:
                _state.update(df=df, exp=time.time() + TTL_SECONDS, error=None,
                              loaded_at=datetime.datetime.now().isoformat(timespec="seconds"),
                              loading=False)
                _cache.clear()
        except Exception as err:
            dbm.log(f"Batches load FAILED ({type(err).__name__}: {err})")
            with _lock:
                _state.update(exp=time.time() + RETRY_SECONDS, loading=False,
                              error=f"{type(err).__name__}")


# ── filtering ────────────────────────────────────────────────────────────────

def _as_list(v):
    if v is None or v == "":
        return []
    return [str(x) for x in (v if isinstance(v, (list, tuple)) else [v])]


def _mask(df, f, with_dates=True):
    m = pd.Series(True, index=df.index)
    if with_dates:
        if f.get("dateFrom"):
            m &= df["date"] >= str(f["dateFrom"])
        if f.get("dateTo"):
            m &= df["date"] <= str(f["dateTo"])
    for key, col in DIM_FILTERS.items():
        vals = _as_list(f.get(key))
        if vals:
            m &= df[col].isin(vals)
    if f.get("startFrom"):
        m &= df["start"] >= str(f["startFrom"])
    if f.get("startTo"):
        m &= (df["start"] != "") & (df["start"] <= str(f["startTo"]))
    q = str(f.get("search") or "").strip().lower()
    if q:
        m &= (df["batch"].str.lower().str.contains(q, regex=False)
              | df["batchid"].str.lower().str.contains(q, regex=False))
    return m


def _totals(sub):
    orders = int(sub["orders"].sum())
    coll = float(sub["collection"].sum())
    return {
        "enrollments": orders,
        "collection": round(coll, 2),
        "avgTicket": round(coll / orders, 2) if orders else 0,
        "batches": int(sub.loc[sub["orders"] > 0, "batchid"].nunique()),
        "exams": int(sub.loc[sub["orders"] > 0, "exam"].nunique()),
    }


def _group(sub, col):
    if sub.empty:
        return []
    g = sub.groupby(col, observed=True).agg(
        enrollments=("orders", "sum"), collection=("collection", "sum"),
        batches=("batchid", "nunique"))
    g = g[g["enrollments"] > 0].sort_values("collection", ascending=False)
    return [{"name": str(k), "enrollments": int(r.enrollments),
             "collection": round(float(r.collection), 2), "batches": int(r.batches)}
            for k, r in g.iterrows()]


def _shift(d, days):
    return (datetime.date.fromisoformat(d) + datetime.timedelta(days=days)).isoformat()


def payload(filters):
    filters = dict(filters or {})
    df = get_df(block=True)
    min_d, max_d = df["date"].min(), df["date"].max()
    # Default window ends YESTERDAY, like the rest of the dashboard: today is
    # only part-recorded while you look at it.
    yday = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
    d_from = str(filters.get("dateFrom") or min_d)
    d_to = str(filters.get("dateTo") or min(max_d, yday))
    filters["dateFrom"], filters["dateTo"] = d_from, d_to

    key = repr(sorted((k, repr(v)) for k, v in filters.items()))
    with _lock:
        hit = _cache.get(key)
        if hit is not None and hit[0] is df:
            return hit[1]

    dim_mask = _mask(df, filters, with_dates=False)
    in_window = (df["date"] >= d_from) & (df["date"] <= d_to)
    sub = df[dim_mask & in_window]

    kpis = _totals(sub)
    # Same-length window immediately before, with the same filters.
    try:
        span = (datetime.date.fromisoformat(d_to) - datetime.date.fromisoformat(d_from)).days + 1
        p_to, p_from = _shift(d_from, -1), _shift(d_from, -span)
        if p_from >= min_d:
            prev = df[dim_mask & (df["date"] >= p_from) & (df["date"] <= p_to)]
            kpis["prev"] = {**_totals(prev), "dateFrom": p_from, "dateTo": p_to}
    except ValueError:
        pass
    last_day = sub[sub["date"] == sub["date"].max()] if not sub.empty else sub
    kpis["lastDay"] = {"date": str(sub["date"].max()) if not sub.empty else None,
                       "enrollments": int(last_day["orders"].sum()),
                       "collection": round(float(last_day["collection"].sum()), 2)}

    # Daily series by offering.
    series = []
    if not sub.empty:
        s = sub.groupby(["date", "offering"], observed=True)[["orders", "collection"]].sum()
        by_date = {}
        for (d, off), r in s.iterrows():
            row = by_date.setdefault(d, {"date": d, "enrollments": 0, "collection": 0.0, "o": {}})
            row["enrollments"] += int(r.orders)
            row["collection"] += float(r.collection)
            row["o"][str(off)] = [int(r.orders), round(float(r.collection), 2)]
        for d in sorted(by_date):
            r = by_date[d]
            r["collection"] = round(r["collection"], 2)
            series.append(r)

    # Exam x month.
    exam_month = []
    if not sub.empty:
        em = sub.assign(month=sub["date"].str[:7]).groupby(["exam", "month"], observed=True)[
            ["orders", "collection"]].sum()
        exam_month = [{"exam": str(e), "month": m, "enrollments": int(r.orders),
                       "collection": round(float(r.collection), 2)}
                      for (e, m), r in em.iterrows() if r.orders > 0]

    # Batch table, pivoted like the reference query (per exam x category x batch).
    batches = []
    if not sub.empty:
        keys = ["exam", "fincat", "batchid", "batch"]
        # Batch attributes come from the batch master, so they are constant
        # within a batch: take them per batchid (cheap) rather than per group.
        attrs = (sub.drop_duplicates("batchid")
                 .set_index("batchid")[["btype", "status", "mode", "language",
                                        "created", "start", "end"]])
        attrs = {bid: [str(x) for x in vals] for bid, vals in
                 zip(attrs.index, attrs.itertuples(index=False, name=None))}
        tot = sub.groupby(keys, observed=True).agg(
            orders=("orders", "sum"), collection=("collection", "sum"),
            firstSale=("date", "min"), lastSale=("date", "max")).reset_index()
        per = sub.groupby(keys + ["offering"], observed=True)[["orders", "collection"]].sum()
        per = per[(per["orders"] != 0) | (per["collection"] != 0)].reset_index()
        offs = {}
        for e, fc, bid, bn, off, o, c in per.itertuples(index=False, name=None):
            offs.setdefault((str(e), str(fc), bid, bn), {})[str(off)] = [int(o), round(float(c), 2)]
        for e, fc, bid, bn, o, c, fs, ls in tot.itertuples(index=False, name=None):
            if not o and not c:
                continue
            bt, st, md, lg, cr, sd, ed = attrs.get(bid, ["Unknown"] * 4 + [""] * 3)
            batches.append({
                "exam": str(e), "finCat": str(fc), "batchId": bid, "batch": bn,
                "batchType": bt, "status": st, "mode": md, "language": lg,
                "created": cr, "start": sd, "end": ed, "firstSale": fs, "lastSale": ls,
                "enrollments": int(o), "collection": round(float(c), 2),
                "o": offs.get((str(e), str(fc), bid, bn), {}),
            })
        batches.sort(key=lambda b: -b["collection"])

    out = {
        "meta": {"minDate": min_d, "maxDate": max_d, "loadedAt": _state["loaded_at"],
                 "dateFrom": d_from, "dateTo": d_to, "offeringOrder": OFFERINGS},
        "options": options(df),
        "kpis": kpis,
        "series": series,
        "by": {k: _group(sub, col) for k, col in BREAKDOWNS.items()},
        "examMonth": exam_month,
        "batches": batches,
    }
    with _lock:
        if len(_cache) >= _CACHE_MAX:
            _cache.pop(next(iter(_cache)))
        _cache[key] = (df, out)
    return out


_opt_cache = {"df": None, "val": None}


def options(df):
    if _opt_cache["df"] is df:
        return _opt_cache["val"]
    val = {}
    for key, col in DIM_FILTERS.items():
        g = df.groupby(col, observed=True)["collection"].sum().sort_values(ascending=False)
        val[key] = [str(x) for x in g.index]
    _opt_cache.update(df=df, val=val)
    return val


def warm_async():
    """Start loading in the background so the first page visit is quick."""
    threading.Thread(target=lambda: get_df(block=True), name="batches-warm", daemon=True).start()
