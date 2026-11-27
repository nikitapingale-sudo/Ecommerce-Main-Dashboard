#!/usr/bin/env python3
# ============================================================
#  PW Orders Intelligence Hub — server-side aggregation engine
#  File: scripts/aggregate.py
#
#  Holds the curated order rows in memory once (pandas DataFrame)
#  and returns small pre-aggregated bundles per filter request.
#
#  Performance: dimension columns are cleaned + cast to `category`
#  and the order/line ids are factorised to int codes ONCE at load
#  time, so each groupby/nunique on ~600k rows stays fast. The
#  category hierarchy is built from 4 flat group-bys (no .xs()).
# ============================================================

import json
import calendar
import time as _time
import numpy as np
import pandas as pd

import targets as _targets   # planning categories + targets.csv (shared with the mailer)
import dbm                   # channel whitelist — the 1P/B2B/3P split reads it

FILTER_COLS = {
    "channels": "vco_channel_name", "warehouses": "warehouse", "states": "state",
    "payments": "payment_sources", "oms": "oms", "orderTypes": "order_type",
    "purchaseLevels": "purchase_level", "categories": "parent_name",
    "statuses": "order_status_group", "finCats": "finance_exam_category",
    "orderCats": "order_category", "couriers": "delivery_partner", "coupons": "coupon_code",
    "orderStatuses": "final_order_status", "lineStatuses": "final_item_status",
    # Revised product type from the live sheet — replaces the old "Order Type"
    # filter, which read vc.material_type.
    "materialTypes": "material_type",
}
# Negative filters: keep everything EXCEPT these values. Used for the
# Line/Item Status filter, where cancelled/refunded/returned lines are hidden by
# default. Expressed as an exclusion (not an allow-list) on purpose: a status
# that appears in the source later stays visible instead of being silently
# dropped because it was missing from a hardcoded allow-list.
EXCLUDE_FILTER_COLS = {
    "lineStatusesExclude": "final_item_status",
}
DIM_COLS = {
    "channel": "vco_channel_name", "payment": "payment_sources", "finance": "finance_exam_category",
    "orderCategory": "order_category", "oms": "oms", "purchaseLevel": "purchase_level",
    "orderStatus": "order_status_group", "itemStatus": "item_status_group",
    "courier": "delivery_partner", "warehouse": "warehouse", "state": "state", "city": "city",
    "parent": "parent_name", "orderType": "order_type", "brand": "vco_brand", "coupon": "coupon_code",
    "orderStatusRaw": "final_order_status", "lineStatusRaw": "final_item_status",
    "orderClass": "order_class", "materialType": "material_type",
}
# Values offered by each filter dropdown. Built from the WHOLE dataset, never
# from the filtered subset: the dashboard hides some statuses by default, and
# deriving the options from the filtered rows made those values vanish from the
# dropdown — so they could never be switched back on.
OPTION_COLS = {
    "channels": "vco_channel_name", "warehouses": "warehouse", "states": "state",
    "payments": "payment_sources", "oms": "oms", "orderTypes": "order_type",
    "purchaseLevels": "purchase_level", "categories": "parent_name",
    "finCats": "finance_exam_category", "orderCats": "order_category",
    "couriers": "delivery_partner", "coupons": "coupon_code",
    "orderStatuses": "final_order_status", "lineStatuses": "final_item_status",
    "brands": "vco_brand", "materialTypes": "material_type",
}
OPTION_CAP = 2000          # keep the payload sane for high-cardinality columns

HIER_LEVELS = ["parent_name", "sub_cat_name", "sub_sub_cat_name", "product_name"]
PENDING_STATUSES = ("Received", "Packed", "Shipped")
PENDENCY_TABLE_COLS = [
    "order_date", "vco_external_order_number", "unique_id",
    "vco_channel_name", "parent_name", "product_name", "order_status_group",
    "item_status_group", "final_order_status", "qty", "final_revenue",
    "city", "state", "warehouse", "delivery_partner",
]
# Personal data never leaves the backend at row level (security review F-05):
# the order-level views and the CSV export drop these columns, and search does
# not match on them. B2B buyer names stay in the aggregated customer table —
# they are businesses, and that card only renders for a B2B-scoped view.
ROW_PII_COLS = ["vco_customer_name"]
ROW_INTERNAL_COLS = ["_mrp", "_oid", "_lid", "_succ"]
SEARCH_COLS = ["vco_external_order_number", "product_name", "vco_sku_code"]
SEARCH_MAX_LEN = 100       # F-08: bound the search input
ROWS_MAX_LIMIT = 2000      # F-27: bound the page size

#  ── Net (realisable) revenue ─────────────────────────────────────────────────
#  "Final Revenue" excludes money that will not be realised, so the number can be
#  read without applying status filters by hand. A line is excluded when EITHER:
#    · it has a cancelled_date         (has_cancelled_date == 1)
#    · its item status group is one of NET_REV_EXCLUDED_GROUPS
#  The groups below cover, across all three status vocabularies:
#    Cancelled     <- 'Cancelled', 'Cancellation_Requested', 'cancelled' (3P)
#                     ('Closed' is NOT a cancellation — it is its own group and
#                      its revenue counts towards Final Revenue)
#    Return/Refund <- 'Refunded', 'Returned' (= raw 'Shipped & Returned'),
#                     'returned' (3P), 'returned_failed' (3P)
#  RTO/Lost ('Return/RTO', 'lost') is deliberately NOT excluded — that revenue
#  still counts.
#
#  has_refunded_date is deliberately NOT part of the test (per request, Aug 2026).
#  It used to be, and it was the ONLY thing still deducting on the default view:
#  ~Rs 8.94 L of lines that carry a refunded_date while their item status is
#  still Delivered or Shipped. A refunded_date on an otherwise-live line is not
#  by itself proof the money came back, so that revenue now counts. The STATUS
#  check still removes anything actually sitting in Refunded / Returned.
#
#  has_cancelled_date is kept: on the 3P leg the status is the raw marketplace
#  status, so a cancelled_date can be set without the status group following.
#  (It deducts Rs 0 on the current default view — it is a backstop, not a driver.)
NET_REV_EXCLUDED_GROUPS = ("Cancelled", "Return/Refund")

ORDER, LINE = "vco_external_order_number", "unique_id"
NUMERIC = ["qty", "final_revenue", "mrp", "vco_mrp", "vco_unit_price", "delivery_charge", "total_amount",
           "has_cancelled_date", "has_refunded_date"]

# Columns we group/filter on — cleaned + categorised once for fast groupby.
CAT_COLS = sorted(set(DIM_COLS.values()) | set(FILTER_COLS.values())
                  | set(HIER_LEVELS) | {"product_variant_id"})


def _records(df):
    """DataFrame -> list[dict] with JSON-native types (NaN -> null)."""
    return json.loads(df.to_json(orient="records"))


def _enrich(g, total):
    g["asp"] = np.where(g["qty"] > 0, g["revenue"] / g["qty"], 0.0)
    g["aov"] = np.where(g["orders"] > 0, g["revenue"] / g["orders"], 0.0)
    g["revShare"] = (g["revenue"] / total * 100) if total > 0 else 0.0
    return g


class Dataset:
    def __init__(self, rows):
        df = pd.DataFrame(rows)
        self.n = len(df)
        # Narrow dtypes throughout. This machine has 15.7GB and runs the whole
        # dataset in memory alongside a browser and an editor; when it starts
        # paging, identical code measured 55% slower (Overview 6.5s -> 10.2s
        # with the page file at 6.3GB). Every GB kept out of the working set is
        # worth more than any single aggregation tweak.
        #
        # float32 holds ~7 significant digits. Revenue is in rupees and the
        # largest single line is ~1e7, so the represented value is exact to
        # better than a rupee; sums are accumulated by pandas in float64.
        for c in NUMERIC:
            if c in df.columns:
                df[c] = pd.to_numeric(df[c], errors="coerce").fillna(0.0).astype("float32")
            else:
                df[c] = np.float32(0.0)
        # 0/1 flags — a byte each rather than eight.
        for c in ("has_cancelled_date", "has_refunded_date"):
            if c in df.columns:
                df[c] = df[c].astype("int8")
        df["_mrp"] = df["vco_mrp"].where(df["vco_mrp"] > 0, df["mrp"]).astype("float32")
        df["order_date"] = df["order_date"].astype("string")
        # Date columns used for range filters (may be blank / not-yet-happened).
        for _dc in ("final_delivery_date", "refunded_date"):
            df[_dc] = df[_dc].fillna("").astype("string") if _dc in df.columns else ""
        # Clean + categorise dimension columns once (huge groupby speedup).
        for c in CAT_COLS:
            if c in df.columns:
                df[c] = df[c].fillna("Unknown").replace("", "Unknown").astype("category")
        # Factorise ids to int codes for fast distinct counts. int32 is ample —
        # it tops out at 2.1 billion and the dataset is ~1.6 million rows.
        df["_oid"] = pd.factorize(df[ORDER])[0].astype("int32")
        df["_lid"] = pd.factorize(df[LINE])[0].astype("int32")
        # The raw id strings are what those codes were built FROM, and nothing
        # aggregates on them any more — _oid/_lid do that work. They are the two
        # highest-cardinality columns in the frame (one is unique per row), so
        # as plain object/string they cost more than every categorical combined.
        # Kept only where something still reads them: the CSV export and the
        # raw-rows endpoint, which both go through export_csv/rows on the FULL
        # frame, so they must stay — but as category, which at least shares the
        # order id across its lines.
        if ORDER in df.columns:
            df[ORDER] = df[ORDER].astype("category")
        # Successful order = not cancelled / not RTO-or-lost.
        if "order_status_group" in df.columns:
            # RTO / Lost replaced the combined 'RTO/Lost' group (11 Sep 2026);
            # the old name stays in the list so a cached bundle still scores the
            # same. 'Return' is deliberately NOT here — a returned order was
            # delivered successfully first, which is how it has always counted.
            df["_succ"] = ~df["order_status_group"].astype("string").isin(
                ["Cancelled", "RTO", "Lost", "RTO/Lost"])
        else:
            df["_succ"] = True
        self.df = df
        dates = df["order_date"].dropna()
        self.min_date = str(dates.min()) if len(dates) else ""
        self.max_date = str(dates.max()) if len(dates) else ""

    @classmethod
    def from_frame(cls, df):
        """Rebuild a Dataset from an already-processed frame (`ds.df` as saved by
        the API's warm-start snapshot). Skips __init__'s type narrowing and id
        factorising — the saved frame already carries all of that."""
        self = cls.__new__(cls)
        self.df = df
        self.n = len(df)
        dates = df["order_date"].dropna()
        self.min_date = str(dates.min()) if len(dates) else ""
        self.max_date = str(dates.max()) if len(dates) else ""
        self._options = None
        return self

    # ── material type from the live sheet ──
    def attach_material_type(self, mapping):
        """Add `material_type`, mapped from product_variant_id via the sheet.

        Applied after load rather than joined in SQL: the sheet is refreshed
        daily and independently of the warehouse, and it deliberately overrides
        gold_product_variants.product_material_type. Anything the sheet does not
        cover reads "Unknown" rather than silently inheriting the old value.
        """
        if "product_variant_id" not in self.df.columns:
            return 0
        col = self.df["product_variant_id"].astype("string").map(mapping or {})
        self.df["material_type"] = col.fillna("Unknown").astype("category")
        self._options = None          # dropdown values must be rebuilt
        return int((col.notna()).sum())

    # ── filter dropdown values (whole dataset, computed once) ──
    def filter_options(self):
        """Every selectable value per filter, from the FULL dataset.

        Computed once and cached: the columns are categorical, so the values are
        already materialised and this is close to free. Deliberately independent
        of any filter — a value the user has filtered OUT must still be listed,
        or they cannot undo it.
        """
        if getattr(self, "_options", None) is not None:
            return self._options
        out = {}
        for key, col in OPTION_COLS.items():
            if col not in self.df.columns:
                out[key] = []
                continue
            s = self.df[col]
            vals = list(s.cat.categories) if hasattr(s, "cat") else s.dropna().unique().tolist()
            vals = sorted({str(v) for v in vals if str(v) not in ("", "Unknown", "nan", "None")})
            out[key] = vals[:OPTION_CAP]
        self._options = out
        return out

    # ── filtering ──
    def _sub(self, filters):
        df = self.df
        filters = filters or {}
        mask = np.ones(len(df), dtype=bool)
        dfrom, dto = filters.get("dateFrom") or "", filters.get("dateTo") or ""
        if dfrom:
            mask &= (df["order_date"] >= dfrom).to_numpy()
        if dto:
            mask &= (df["order_date"] <= dto).to_numpy()
        # Date-range filters over event dates (only rows that actually have that
        # date set): final delivery date and refunded date.
        for _col, _fk, _tk in (("final_delivery_date", "deliveryDateFrom", "deliveryDateTo"),
                               ("refunded_date", "refundedDateFrom", "refundedDateTo")):
            _f, _t = filters.get(_fk) or "", filters.get(_tk) or ""
            if _f or _t:
                dd = df[_col]
                m2 = (dd != "") & dd.notna()
                if _f:
                    m2 &= (dd >= _f)
                if _t:
                    m2 &= (dd <= _t)
                mask &= m2.to_numpy()
        for fkey, col in FILTER_COLS.items():
            vals = filters.get(fkey)
            if vals and col in df.columns:
                mask &= df[col].isin(vals).to_numpy()
        for fkey, col in EXCLUDE_FILTER_COLS.items():
            vals = filters.get(fkey)
            if vals and col in df.columns:
                mask &= ~df[col].isin(vals).to_numpy()
        return df[mask]

    # ── metrics ──
    def metrics(self, df):
        orders = int(df["_oid"].nunique())
        lines = int(df["_lid"].nunique())
        qty, rev = float(df["qty"].sum()), float(df["final_revenue"].sum())
        mrp_sum = float((df["_mrp"] * df["qty"]).sum())
        so = df.groupby("order_status_group", observed=True)["_oid"].nunique() if len(df) else pd.Series(dtype=int)
        g = lambda k: int(so.get(k, 0))
        # rtoRate keeps counting RTO + Lost together so the KPI is continuous
        # across the 11 Sep 2026 split (Lost is ~3 orders); 'RTO/Lost' is the
        # retired group name, still summed for any pre-split cached bundle.
        delivered, cancelled = g("Delivered"), g("Cancelled")
        rto = g("RTO") + g("Lost") + g("RTO/Lost")
        shipped, packed, received = g("Shipped"), g("Packed"), g("Received")
        returns = g("Return/Refund")
        discount = mrp_sum - rev
        pc = lambda x: (x / orders * 100) if orders else 0
        # ── segment (1P/B2B/3P) + order_class buckets: distinct orders + revenue ──
        def _split(col):
            if col not in df.columns or len(df) == 0:
                return {}
            gg = df.groupby(col, observed=True).agg(o=("_oid", "nunique"), r=("final_revenue", "sum"))
            return {str(k): (int(o), float(r)) for k, o, r in zip(gg.index.tolist(), gg["o"].tolist(), gg["r"].tolist())}
        _seg, _oc = _split("purchase_level"), _split("order_class")
        _o = lambda d, k: d.get(k, (0, 0.0))[0]
        _r = lambda d, k: d.get(k, (0, 0.0))[1]
        cod_orders = int(df.loc[df["payment_sources"] == "COD", "_oid"].nunique()) if len(df) else 0
        canc_amt = float(df.loc[df["has_cancelled_date"] == 1, "final_revenue"].sum()) if "has_cancelled_date" in df.columns else 0.0
        # ── Refund amount ────────────────────────────────────────────────────
        #  Driven by the ITEM STATUS GROUP, not by has_refunded_date.
        #
        #  It used to be `has_refunded_date == 1`, which asked "does this line
        #  carry a refund timestamp?" — a different question from "was it
        #  refunded?", and one the Line/Item Status filter could not answer.
        #  De-selecting Refunded still left Rs 39.57 L on the KPI: 3P lines with
        #  a refunded_at timestamp whose marketplace status was still shipped /
        #  packed / delivered (that leg does not keep the two in sync). All of
        #  it was 3P — 1P and B2B contributed Rs 0.00.
        #
        #  Using the group means each leg is judged on its OWN vocabulary,
        #  which is what was asked for (10 Sep 2026):
        #    1P  -> 'Refunded'                     (Rs 234.61 L)
        #    3P  -> 'returned', 'returned_failed'  (Rs 4.79 L)
        #    B2B -> has no return status at all    (Rs 0.00)
        #  and the KPI now responds to the status filter, as you would expect.
        # Compared on the column as stored (category): the .astype("string")
        # these two lines used to do cost ~0.25s EACH on every request — most
        # of the time `metrics` took on every page (25 Nov 2026). NaN matches
        # nothing either way, so the result is identical.
        refund_amt = (float(df.loc[df["item_status_group"].eq("Return/Refund").to_numpy(),
                                   "final_revenue"].sum())
                      if "item_status_group" in df.columns and len(df) else 0.0)
        # Order Amount = sum of line item amounts (vc_order_item_amount = final_revenue).
        order_amount = float(df["final_revenue"].sum()) if len(df) else 0.0
        # ── Net / "Final" revenue: drop cancelled + refunded/returned STATUSES.
        #    A bare refunded_date no longer deducts — see NET_REV_EXCLUDED_GROUPS.
        if len(df):
            keep = ~df["item_status_group"].isin(NET_REV_EXCLUDED_GROUPS)
            if "has_cancelled_date" in df.columns:
                keep &= df["has_cancelled_date"] == 0
            ndf = df[keep.to_numpy()]
            net_rev = float(ndf["final_revenue"].sum())
            net_qty = float(ndf["qty"].sum())
            net_orders = int(ndf["_oid"].nunique())
            net_lines = int(ndf["_lid"].nunique())
        else:
            net_rev = net_qty = 0.0
            net_orders = net_lines = 0
        excluded_rev = rev - net_rev
        return {
            "orders": orders, "lines": lines, "qty": qty, "rev": rev, "mrpSum": mrp_sum,
            "discount": discount, "discPct": (discount / mrp_sum * 100) if mrp_sum > 0 else 0,
            "aov": (rev / orders) if orders else 0, "asp": (rev / qty) if qty > 0 else 0,
            "aul": (qty / orders) if orders else 0,
            "delivered": delivered, "rto": rto, "cancelled": cancelled,
            "shipped": shipped, "packed": packed, "received": received, "returns": returns,
            "inTransit": shipped + packed,
            "delivRate": pc(delivered), "rtoRate": pc(rto), "cancelRate": pc(cancelled), "shippedRate": pc(shipped),
            "delCharges": float(df["delivery_charge"].sum()),
            "prepaid": int((df["payment_sources"] == "Prepaid").sum()),
            "cod": int((df["payment_sources"] == "COD").sum()),
            # ── KPI-section metrics ──
            "orders1P": _o(_seg, "1P"), "ordersB2B": _o(_seg, "B2B"), "orders3P": _o(_seg, "3P"),
            "rev1P": _r(_seg, "1P"), "revB2B": _r(_seg, "B2B"), "rev3P": _r(_seg, "3P"),
            "ordersStore": _o(_oc, "Store Purchase"), "ordersFBT": _o(_oc, "FBT"),
            "ordersAddon": _o(_oc, "BATCH ADDON"), "ordersEcomBoc": _o(_oc, "ECOM_BOC"),
            "revStore": _r(_oc, "Store Purchase"), "revFBT": _r(_oc, "FBT"),
            "revAddon": _r(_oc, "BATCH ADDON"), "revEcomBoc": _r(_oc, "ECOM_BOC"),
            "orderAmount": order_amount,
            "cancelledAmount": canc_amt, "refundAmount": refund_amt,
            "codPct": (cod_orders / orders * 100) if orders else 0,
            # ── Final (net realisable) revenue ──
            "netRevenue": net_rev,
            "netQty": net_qty,
            "netOrders": net_orders,
            "netLines": net_lines,
            "excludedRevenue": excluded_rev,
            "netRevPct": (net_rev / rev * 100) if rev else 0,
            "netAov": (net_rev / net_orders) if net_orders else 0,
            "netAsp": (net_rev / net_qty) if net_qty > 0 else 0,
        }

    # ── generic group-by ──
    def group(self, df, col, limit=None):
        if len(df) == 0 or col not in df.columns:
            return []
        g = df.groupby(col, observed=True).agg(
            orders=("_oid", "nunique"), lines=("_lid", "nunique"),
            qty=("qty", "sum"), revenue=("final_revenue", "sum"),
        ).reset_index().rename(columns={col: "name"})
        g = _enrich(g, g["revenue"].sum()).sort_values("revenue", ascending=False)
        if limit:
            g = g.head(limit)
        return _records(g)

    # ── time series ──
    def by_date(self, df, gran):
        if len(df) == 0:
            return []
        s = df["order_date"]
        if gran == "month":
            key = s.str.slice(0, 7)
        elif gran == "week":
            # Monday of each row's ISO week, via integer day arithmetic.
            #
            # This used to be pd.to_datetime(...).dt.strftime(...), which was
            # the single most expensive line in the bundle: parsing and then
            # re-formatting 1.6M date strings cost ~2.6s of the ~3.9s the
            # `date` part took. datetime64[D] is already an integer day count,
            # so the week start is one subtraction and the cast back to string
            # is done by numpy.
            #
            # Epoch day 0 (1970-01-01) was a THURSDAY, so Monday-based weekday
            # is (days + 3) % 7.
            d = s.to_numpy(dtype="datetime64[D]")
            days = d.view("int64")
            key = pd.Series((d - ((days + 3) % 7).astype("timedelta64[D]")).astype(str),
                            index=s.index)
        else:
            key = s
        g = df.assign(_k=key.to_numpy()).groupby("_k", sort=True, observed=True).agg(
            orders=("_oid", "nunique"), lines=("_lid", "nunique"),
            qty=("qty", "sum"), revenue=("final_revenue", "sum"),
        ).reset_index().rename(columns={"_k": "date"})
        return _records(g)

    # ── nested category hierarchy (no .xs(); 4 flat group-bys) ──
    # Perf: this runs on every /summary. Iterate via column lists (not the very
    # slow iterrows) and cap the tree size — this is what keeps /summary fast
    # under filters. Output shape is unchanged (orders/lines/qty/revenue/asp/
    # aov/revShare/children), so Overview + Products drill-downs keep working.
    def hierarchy(self, df, cap=25):
        if len(df) == 0 or not all(c in df.columns for c in HIER_LEVELS):
            return []

        def agg_levels(cols):
            return df.groupby(cols, observed=True).agg(
                orders=("_oid", "nunique"), lines=("_lid", "nunique"),
                qty=("qty", "sum"), revenue=("final_revenue", "sum"),
            ).reset_index()

        frames = [agg_levels(HIER_LEVELS[:i + 1]) for i in range(len(HIER_LEVELS))]
        # Index children frames by their parent-prefix tuple for O(1) lookup.
        # Normalize group keys to tuples: groupby on a single-column list yields
        # scalar keys in some pandas versions and 1-tuples in others — always
        # store (and look up) tuples so nesting doesn't silently break.
        child_index = []
        for d in range(1, len(HIER_LEVELS)):
            idx = {}
            for k, v in frames[d].groupby(HIER_LEVELS[:d], observed=True):
                idx[k if isinstance(k, tuple) else (k,)] = v
            child_index.append(idx)

        last = len(HIER_LEVELS) - 1

        def make_nodes(frame, namecol, depth, prefix):
            total = float(frame["revenue"].sum())
            frame = frame.sort_values("revenue", ascending=False).head(cap)
            names  = frame[namecol].tolist()
            orders = frame["orders"].tolist()
            lines  = frame["lines"].tolist()
            qtys   = frame["qty"].tolist()
            revs   = frame["revenue"].tolist()
            deeper = depth < last
            idx = child_index[depth] if deeper else None
            out = []
            for i in range(len(names)):
                nm = names[i]
                q  = float(qtys[i] or 0)
                rv = float(revs[i] or 0)
                od = int(orders[i] or 0)
                node = {"name": nm, "orders": od, "lines": int(lines[i] or 0),
                        "qty": q, "revenue": rv,
                        "asp": rv / q if q > 0 else 0.0,
                        "aov": rv / od if od else 0.0,
                        "revShare": rv / total * 100 if total > 0 else 0.0}
                if deeper:
                    sub = idx.get(tuple(prefix + [nm]))
                    node["children"] = make_nodes(sub, HIER_LEVELS[depth + 1], depth + 1, prefix + [nm]) if sub is not None else []
                out.append(node)
            return out
        return make_nodes(frames[0], HIER_LEVELS[0], 0, [])

    # ── SKU table (keyed by product_variant_id = SKU code) ──
    #  `source` is the channel the SKU sold through (PW_Store, B2B_DC,
    #  Amazon EasyShip, Meesho, …), or "Multiple" when it sells across more than
    #  one. The Viniculum-vs-3P leg stays available as the `oms` dimension.
    #  MRP/unit price are only carried on the Viniculum leg, so `discount` is 0
    #  for SKUs that only ever sold on a 3P marketplace.
    def sku_table(self, df, limit=500):
        if len(df) == 0 or "product_variant_id" not in df.columns:
            return []
        g = df.groupby("product_variant_id", observed=True).agg(
            orders=("_oid", "nunique"), lines=("_lid", "nunique"),
            qty=("qty", "sum"), revenue=("final_revenue", "sum"),
            product_variant_name=("product_variant_name", "first"),
            vco_sku_code=("vco_sku_code", "first"), sku_type=("sku_type", "first"),
            product_name=("product_name", "first"), parent_name=("parent_name", "first"),
            sub_cat_name=("sub_cat_name", "first"),
            sub_sub_cat_name=("sub_sub_cat_name", "first"),
            vco_brand=("vco_brand", "first"),
            source=("vco_channel_name", "first"), _srcN=("vco_channel_name", "nunique"),
            mrp=("_mrp", "first"), unit_price=("vco_unit_price", "first"),
        ).reset_index().rename(columns={"product_variant_id": "sku_code"})
        g["source"] = np.where(g["_srcN"] > 1, "Multiple", g["source"].astype("string"))
        g = g.drop(columns=["_srcN"])
        g = _enrich(g, g["revenue"].sum())
        g["discount"] = np.where(g["mrp"] > 0, (g["mrp"] - g["unit_price"]) / g["mrp"] * 100, 0.0)
        return _records(g.sort_values("revenue", ascending=False).head(limit))

    # ── pendency ──
    def pendency(self, df, table_limit=500):
        empty = {"count": 0, "avgDays": 0, "over7": 0, "over15": 0, "pendingRev": 0,
                 "pendingQty": 0, "aging": [], "byStatus": [], "byChannel": [], "byCat": [], "table": []}
        if len(df) == 0:
            return empty
        pdf = df[df["order_status_group"].isin(PENDING_STATUSES)].copy()
        if len(pdf) == 0:
            return empty
        anchor = pd.Timestamp(self.max_date) if self.max_date else pd.Timestamp.now().normalize()
        days = (anchor - pd.to_datetime(pdf["order_date"], errors="coerce")).dt.days.fillna(0).astype(int)
        pdf["pendencyDays"] = days.to_numpy()
        labels = ["0-3 days", "4-7 days", "8-15 days", "16-30 days", "30+ days"]
        buckets = pd.cut(days, bins=[-10**9, 3, 7, 15, 30, 10**9], labels=labels)
        aging = [{"name": l, "count": int((buckets == l).sum())} for l in labels]
        cols = [c for c in PENDENCY_TABLE_COLS if c in pdf.columns] + ["pendencyDays"]
        table = _records(pdf.sort_values("pendencyDays", ascending=False).head(table_limit)[cols])
        return {
            "count": int(len(pdf)), "avgDays": float(days.mean()),
            "over7": int((days > 7).sum()), "over15": int((days > 15).sum()),
            "pendingRev": float(pdf["final_revenue"].sum()), "pendingQty": float(pdf["qty"].sum()),
            "aging": aging,
            "byStatus": self.group(pdf, "order_status_group"),
            "byChannel": self.group(pdf, "vco_channel_name"),
            "byCat": self.group(pdf, "parent_name"),
            "table": table,
        }

    # ── top movers: last 30 days vs previous 30 days (within current filters) ──
    def movers(self, df, dim="parent_name", top=6):
        out = {"window": "", "up": [], "down": []}
        if not self.max_date or dim not in df.columns or len(df) == 0:
            return out
        end = pd.Timestamp(self.max_date)
        c_from = (end - pd.Timedelta(days=29)).strftime("%Y-%m-%d")
        p_to = (end - pd.Timedelta(days=30)).strftime("%Y-%m-%d")
        p_from = (end - pd.Timedelta(days=59)).strftime("%Y-%m-%d")
        od = df["order_date"]
        cg = df[od >= c_from].groupby(dim, observed=True)["final_revenue"].sum().to_dict()
        pg = df[(od >= p_from) & (od <= p_to)].groupby(dim, observed=True)["final_revenue"].sum().to_dict()
        rows = []
        for n in set(cg) | set(pg):
            c, p = float(cg.get(n, 0) or 0), float(pg.get(n, 0) or 0)
            if c == 0 and p == 0:
                continue
            delta_pct = ((c - p) / p * 100) if p > 0 else (100.0 if c > 0 else 0.0)
            rows.append({"name": str(n), "cur": c, "prev": p,
                         "deltaPct": delta_pct, "deltaAbs": c - p})
        out["window"] = f"{c_from} → {self.max_date}"
        out["up"] = sorted([r for r in rows if r["deltaAbs"] > 0], key=lambda r: r["deltaAbs"], reverse=True)[:top]
        out["down"] = sorted([r for r in rows if r["deltaAbs"] < 0], key=lambda r: r["deltaAbs"])[:top]
        return out

    # ── coupon analytics: performance + success/fail + top SKU per coupon ──
    def coupon_analysis(self, df, top=40):
        out = {"coupons": [], "couponSku": []}
        if "coupon_code" not in df.columns or len(df) == 0:
            return out
        used = df[df["coupon_code"].astype("string").fillna("Unknown").ne("Unknown")
                  & df["coupon_code"].astype("string").ne("")]
        if len(used) == 0:
            return out
        # Group on plain STRING keys, not the categorical columns. pandas 3.0
        # raises "Buffer dtype mismatch, expected 'const int8_t' but got 'short'"
        # when reindexing between two groupby results whose CategoricalIndex code
        # widths differ (int8 vs int16) — which happens for `base` vs `succ` below
        # once a filter (e.g. an order-status filter) shrinks the observed set.
        # String keys keep both indexes non-categorical, so reindex is safe.
        used = used.assign(_cc=used["coupon_code"].astype("string"),
                           _pvn=used["product_variant_name"].astype("string"))
        base = used.groupby("_cc", observed=True).agg(
            orders=("_oid", "nunique"), lines=("_lid", "nunique"),
            qty=("qty", "sum"), revenue=("final_revenue", "sum"),
        )
        succ = used[used["_succ"]].groupby("_cc", observed=True)["_oid"].nunique()
        base["successOrders"] = succ.reindex(base.index).fillna(0).astype(int)
        base["failOrders"] = (base["orders"] - base["successOrders"]).clip(lower=0)
        base["successRate"] = (base["successOrders"] / base["orders"] * 100).where(base["orders"] > 0, 0)
        base = base.reset_index().rename(columns={"_cc": "coupon"})
        base = base.sort_values("revenue", ascending=False).head(top)
        out["coupons"] = _records(base)
        # Top coupon × SKU combinations by revenue
        cs = used.groupby(["_cc", "_pvn"], observed=True).agg(
            orders=("_oid", "nunique"), qty=("qty", "sum"), revenue=("final_revenue", "sum"),
        ).reset_index().rename(columns={"_cc": "coupon", "_pvn": "sku"})
        cs = cs.sort_values("revenue", ascending=False).head(40)
        out["couponSku"] = _records(cs)
        return out

    # ── B2B customer breakdown ──
    #  Only computed when the view is scoped to a B2B channel. B2B is the leg
    #  where a named account is the unit of analysis; PW_Store is retail and the
    #  3P feed carries no customer at all, so the table would be meaningless (and
    #  a per-customer groupby over ~800k retail rows is not worth paying for on
    #  every request).
    #  Sourced from dbm so the query whitelist and this split cannot disagree —
    #  a channel added to dbm.B2B_CHANNELS counts as B2B here automatically
    #  instead of silently falling into the 3P bucket.
    # ANALYSIS list, not the SQL one — it also covers the sheet-sourced 'B2B'.
    B2B_CHANNELS = tuple(dbm.B2B_ANALYSIS_CHANNELS)
    # The own-storefront channel. Target vs Achieved splits revenue three ways:
    # this, B2B_CHANNELS, and everything else as 3P (the marketplaces).
    STORE_CHANNEL = dbm.STORE_CHANNEL
    SHOPIFY_CHANNEL = dbm.SHOPIFY_CHANNEL

    def customer_table(self, df, limit=500):
        if len(df) == 0 or "vco_customer_name" not in df.columns:
            return []
        g = df.groupby("vco_customer_name", observed=True).agg(
            orders=("_oid", "nunique"), lines=("_lid", "nunique"),
            qty=("qty", "sum"), revenue=("final_revenue", "sum"),
        ).reset_index().rename(columns={"vco_customer_name": "customer"})
        g = g[g["customer"].astype("string") != "Unknown"]
        if len(g) == 0:
            return []
        total = float(g["revenue"].sum()) or 1.0
        g["revShare"] = g["revenue"] / total * 100
        g["asp"] = np.where(g["qty"] > 0, g["revenue"] / g["qty"], 0.0)
        g["aov"] = np.where(g["orders"] > 0, g["revenue"] / g["orders"], 0.0)
        return _records(g.sort_values("revenue", ascending=False).head(limit))

    # ── target vs achieved (FY27 plan, by planning category × month) ──
    def target_achievement(self, df):
        """Monthly revenue per planning category, beside its target.

        Achievement is computed on the FILTERED rows, like every other number on
        the dashboard, so the page always answers "against the current filters".
        Revenue is `final_revenue` — the same field by.materialType sums — so the
        page reconciles with the rest of the dashboard.

        Two honesty measures baked into the payload:
          • `coverage` reports how many days of each month the filtered data
            actually holds, so a half-covered month is not read as a miss.
          • material types carrying no target (Non-Ecommerce, Pi Devices,
            Goodies/Kit, Unknown) are returned SEPARATELY rather than folded in,
            which would inflate achievement against a plan that never included
            them.
        """
        tgt = _targets.load_targets()
        months = list(_targets.FY_MONTHS)
        CR = 1e7

        achieved, untargeted, coverage = {}, {}, {}
        data_max = data_min = ""

        if len(df) and "material_type" in df.columns and "order_date" in df.columns:
            mkey = df["order_date"].str.slice(0, 7)
            # Channel split: PW_Store / B2B / Shopify / everything else as 3P.
            # Verified to reconcile exactly with the purchase_level dimension on
            # the current data (PW_Store == 1P, B2B_BOS == B2B, the marketplaces
            # == 3P), so this page and the Overview segment funnels agree.
            #
            # Shopify is broken out as its own column (7 Oct 2026, by request).
            # Its segment is '1P' (23 Nov 2026), so 1P on the Overview equals
            # store + shopify here; store + b2b + shopify + tp still sums back
            # to `achieved`.
            ch = df["vco_channel_name"].astype("string")
            bucket = np.where(ch.eq(self.STORE_CHANNEL), "store",
                     np.where(ch.isin(list(self.B2B_CHANNELS)), "b2b",
                     np.where(ch.eq(self.SHOPIFY_CHANNEL), "shopify", "tp")))
            g = (df.assign(_m=mkey.to_numpy(), _ch=bucket)
                   .groupby(["_m", "material_type", "_ch"], observed=True)["final_revenue"].sum())
            for (m, mt, b), rev in g.items():
                cat = _targets.category_for_type(str(mt))
                if cat is None:
                    untargeted[str(mt)] = untargeted.get(str(mt), 0.0) + float(rev)
                elif str(m) in months:
                    # Months outside FY27 carry no target, so they are not part
                    # of this page's grid. The date filter normally starts at
                    # 1 Apr 2026 (the FY start), so this drops nothing.
                    key = (cat, str(m))
                    slot = achieved.setdefault(key, {"total": 0.0, "store": 0.0,
                                                     "b2b": 0.0, "shopify": 0.0,
                                                     "tp": 0.0})
                    slot["total"] += float(rev)
                    slot[str(b)] += float(rev)

            # Distinct order dates present per month → how complete the window is.
            days = (df.assign(_m=mkey.to_numpy())
                      .groupby("_m", observed=True)["order_date"].nunique())
            for m, n in days.items():
                if m not in months:
                    continue
                y, mo = int(str(m)[:4]), int(str(m)[5:7])
                coverage[str(m)] = {"days": int(n),
                                    "daysInMonth": calendar.monthrange(y, mo)[1]}
            data_max = str(df["order_date"].max())
            data_min = str(df["order_date"].min())

        rows = []
        empty = {"total": 0.0, "store": 0.0, "b2b": 0.0, "shopify": 0.0, "tp": 0.0}
        for cat, types in _targets.TARGET_MAP:
            cells = []
            for m in months:
                t = tgt.get((cat, m))
                a = achieved.get((cat, m), empty)
                cells.append({
                    "month": m,
                    "target": None if t is None else float(t),
                    "achieved": round(a["total"] / CR, 4),
                    # Channel split of the SAME achieved figure: store + b2b +
                    # shopify + tp always sums back to `achieved`.
                    "store": round(a["store"] / CR, 4),
                    "b2b": round(a["b2b"] / CR, 4),
                    "shopify": round(a["shopify"] / CR, 4),
                    "tp": round(a["tp"] / CR, 4),
                })
            rows.append({"category": cat, "types": sorted(types), "cells": cells})

        return {
            "fy": _targets.FY_LABEL,
            "unit": "cr",
            "months": months,
            "rows": rows,
            "coverage": coverage,
            "dataMinDate": data_min,
            "dataMaxDate": data_max,
            "untargeted": sorted(
                ({"name": k, "achieved": round(v / CR, 4)} for k, v in untargeted.items()),
                key=lambda r: -r["achieved"]),
        }

    # ── full bundle ──
    #
    # Every filter change recomputes this, and it is the single slowest thing the
    # backend does, so it is split into two halves:
    #
    #   CORE  — the headline numbers, the trend and the breakdowns. This is
    #           everything Overview paints, and it is what the user is waiting
    #           on when they hit Apply.
    #   EXTRA — the per-row tables and the movers block. Each is read by one or
    #           two pages (SKU, Coupons, Geographic, Observations, the chat),
    #           and together they were roughly half the wait.
    #
    # `movers` sits in EXTRA deliberately even though it is not a table: at ~5s
    # on a large filter it is the single most expensive part of the bundle, and
    # Overview never reads it.
    #
    # The client asks for CORE first and pulls EXTRA in the background (see
    # api.py `parts=`). `parts=None` still returns the whole bundle, so snapshot
    # generation and the chat context are unaffected.
    CORE_PARTS  = ("meta", "options", "metrics", "by", "date", "hierarchy", "customers")
    EXTRA_PARTS = ("sku", "pendency", "couponStats", "movers")
    # Read by ONE page (Target vs Achieved), so it is not in core or extra —
    # it is computed only when that page asks for it, or when the whole bundle
    # is requested (parts=None, i.e. the static snapshot).
    ON_DEMAND_PARTS = ("targetAchievement",)
    ALL_PARTS   = CORE_PARTS + EXTRA_PARTS + ON_DEMAND_PARTS

    # Date granularities the `date` part can build. Week and month are pure
    # roll-ups of day (an order carries one order_date, so summing daily
    # order/line counts is exact, not an approximation) — the client derives
    # them from `day`, so asking for day alone saves ~2.6s of the ~3.9s this
    # part costs. groupByDate() in dataEngine.js does the rolling up.
    GRANS = ("day", "week", "month")

    def summarize(self, filters, parts=None, timings=None, dims=None, grans=None):
        """Aggregate the filtered rows into the bundle the client renders.

        `dims` narrows the `by` part to just those DIM_COLS keys. Grouping all
        20 dimensions is the most expensive thing in the bundle (~10s and 1.2MB
        of a ~17s core request) and no single page reads more than a handful,
        so each page sends the list it actually draws. None = all of them,
        which is what the snapshot generator and the chat context still want.
        """
        df = self._sub(filters)
        want = set(parts) if parts else set(self.ALL_PARTS)
        # Unknown names are dropped rather than erroring, matching _parts_from:
        # an older client asking for a retired dimension still gets a bundle.
        dim_cols = (DIM_COLS if not dims
                    else {k: v for k, v in DIM_COLS.items() if k in set(dims)} or DIM_COLS)
        out = {}

        def part(name, fn):
            """Compute one part, but only if it was asked for; time it."""
            if name not in want:
                return
            t0 = _time.time()
            out[name] = fn()
            if timings is not None:
                timings[name] = _time.time() - t0

        part("meta", lambda: {
            "filteredRows": int(len(df)), "totalRows": self.n,
            "minDate": self.min_date, "maxDate": self.max_date,
            # Distinct SKUs across ALL matching rows. sku_table() only
            # returns the top slice the table renders, so counting that
            # list would just report the cap (500) as if it were the
            # real number.
            "skuTotal": int(df["product_variant_id"].nunique()) if len(df) else 0})
        # Full value lists for the filter dropdowns — see filter_options().
        part("options", self.filter_options)
        part("metrics", lambda: self.metrics(df))
        part("by", lambda: {k: self.group(df, col, limit=(1000 if k == "coupon" else None))
                            for k, col in dim_cols.items()})
        want_grans = [g for g in self.GRANS if not grans or g in set(grans)] or list(self.GRANS)
        part("date", lambda: {g: self.by_date(df, g) for g in want_grans})
        part("hierarchy", lambda: self.hierarchy(df))
        part("sku", lambda: self.sku_table(df))
        # Present only when the view is scoped to B2B; empty otherwise, and
        # the page hides the card when it is empty.
        part("customers", lambda: (self.customer_table(df)
                                   if any(c in self.B2B_CHANNELS for c in (filters or {}).get("channels") or [])
                                   else []))
        part("pendency", lambda: self.pendency(df))
        part("movers", lambda: {
            "category": self.movers(df, "parent_name"),
            "channel": self.movers(df, "vco_channel_name"),
            "state": self.movers(df, "state"),
            "sku": self.movers(df, "product_variant_name"),
        })
        part("couponStats", lambda: self.coupon_analysis(df))
        part("targetAchievement", lambda: self.target_achievement(df))
        return out

    # ── row search: literal substring, never a regex (security review F-08) ──
    def _search(self, sub, search):
        s = str(search or "").strip().lower()[:SEARCH_MAX_LEN]
        if not s:
            return sub
        m = np.zeros(len(sub), dtype=bool)
        for c in SEARCH_COLS:
            if c in sub.columns:
                m |= sub[c].astype("string").str.lower().str.contains(s, na=False, regex=False).to_numpy()
        return sub[m]

    # ── full filtered export (CSV of ALL matching rows) ──
    def export_csv(self, filters, search=""):
        sub = self._search(self._sub(filters), search)
        sub = sub.drop(columns=ROW_INTERNAL_COLS + ROW_PII_COLS, errors="ignore")
        return sub.to_csv(index=False)

    # ── paginated raw rows ──
    def rows_page(self, filters, offset=0, limit=200, search=""):
        offset = max(0, int(offset or 0))
        limit = min(max(1, int(limit or 200)), ROWS_MAX_LIMIT)
        sub = self._search(self._sub(filters), search)
        total = int(len(sub))
        page = sub.iloc[offset:offset + limit].drop(columns=ROW_INTERNAL_COLS + ROW_PII_COLS, errors="ignore")
        return {"rows": _records(page), "total": total, "offset": offset, "limit": limit}
