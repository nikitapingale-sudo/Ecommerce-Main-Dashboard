#!/usr/bin/env python3
# ============================================================
#  PW Orders Intelligence Hub — DBM (Trino edition)
#  File: scripts/dbm.py
#
#  PURPOSE:
#    Connects to Trino, runs the gold_dbt_store_orders query
#    (joined with your extra SQL table), applies status
#    groupings, and writes src/data.js so the dashboard always
#    has fresh data on next build/deploy.
#
#    This REPLACES the old PostgreSQL generator (scripts/dbm.js)
#    and the dummy/Excel data that used to live in src/data.js.
#
#  USAGE:
#    python scripts/dbm.py                # full refresh
#    python scripts/dbm.py --days=7       # last 7 days only
#    python scripts/dbm.py --days=30      # last 30 days
#    python scripts/dbm.py --dry-run      # query only, no file write
#    python scripts/dbm.py --verbose      # also print the SQL
#
#  PREREQUISITE:
#    pip install trino
#    (see scripts/requirements.txt)
# ============================================================

import os
import sys
import json
import math
import time
import shutil
import argparse
from datetime import datetime, date, timezone
from decimal import Decimal

from trino.dbapi import connect
from trino.auth import BasicAuthentication


# ════════════════════════════════════════════════════════════
#  1) TRINO CONNECTION   ← PASTE YOUR REAL VALUES HERE
# ════════════════════════════════════════════════════════════
#  These are intentionally left blank, exactly like the snippet
#  you shared. Fill them in inside VS Code before running.
def _load_secrets_env():
    """Load scripts/llm.env (TRINO_* / GROQ_* etc.) into os.environ if present.

    Credentials live ONLY in this gitignored file — never hardcoded in source.
    api.py also loads it; this makes `python scripts/dbm.py` work standalone too.
    """
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "llm.env")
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


def trino_prod_conn():
    # Connection settings come from env vars (see scripts/llm.env — gitignored).
    # No credentials are stored in source. Copy scripts/llm.env.example and fill in.
    _load_secrets_env()
    host     = os.getenv("TRINO_HOST", "")
    port     = int(os.getenv("TRINO_PORT", "443"))
    user     = os.getenv("TRINO_USER", "")
    password = os.getenv("TRINO_PASSWORD", "")
    catalog  = os.getenv("TRINO_CATALOG", "cdp")
    if not host or not user or not password:
        raise RuntimeError(
            "Trino credentials missing. Copy scripts/llm.env.example to scripts/llm.env "
            "and set TRINO_HOST / TRINO_USER / TRINO_PASSWORD (or export them as env vars).")

    trino_conn = connect(
        host=host,
        port=port,
        user=user,
        catalog=catalog,
        auth=BasicAuthentication(user, password),
        http_scheme="https",                # "https" (use "http" only for non-TLS)
        # Per-HTTP-request timeout. Without it a query whose connection dies
        # mid-flight (the VPN dropping, which happens here most days) hangs on a
        # socket read forever: on 10 Sep a DAU query sat for 4 hours and held a
        # /summary response open behind it. This bounds one poll of the Trino
        # REST protocol, NOT total query time — a long query still polls for as
        # long as it needs, it just cannot block on a dead socket.
        request_timeout=float(os.getenv("TRINO_REQUEST_TIMEOUT", "120")),
    )
    print("trino connection established")
    return trino_conn


# ════════════════════════════════════════════════════════════
#  2) SOURCE CONFIG   (SKU-level: Viniculum ⋈ product mapping  ∪  3P marketplace)
# ════════════════════════════════════════════════════════════
#  The dashboard's data source is the result of the curated SKU-level query in
#  build_query() below — the data team's "final query for sku_level":
#
#    leg 1 (source='Viniculum') gold_dbt_vinniculum_orders_base_fact
#                               JOIN gold_dbt_pwstore_product_mapping,
#                               restricted to B2B_DC / B2B_BOS / PW_Store
#    leg 2 (source='3P')        gold_dbt_ecom_3p_orders
#                               LEFT JOIN gold_dbt_pwstore_product_mapping
#
#  unioned together. Only the ~40 columns the dashboard consumes are selected
#  (and aliased to the names it expects) — not vc.* — so the payload stays
#  small. Both legs emit the SAME column list in the SAME order (UNION ALL),
#  with NULL/constant fills where the 3P feed has no equivalent.
VC_TABLE = "cdp.mview.gold_dbt_vinniculum_orders_base_fact"
PM_TABLE = "cdp.mview.gold_dbt_pwstore_product_mapping"
TP_TABLE = "cdp.mview.gold_dbt_ecom_3p_orders"
# Shopify storefront, added 6 Oct 2026 as its own leg. It is NOT reachable
# through leg 1: Viniculum does carry vc_channel_name='Shopify' (255,631 rows),
# but CHANNELS whitelists only B2B_* + PW_Store, so those rows never entered the
# dataset and there is no double count with this leg.
SHOPIFY_TABLE = "cdp.mview.gold_dbt_shopify_order_items"
# Variant lookup for the Shopify leg, per the data team's updated query
# (21 Nov 2026): the GOLD variants table, joined on sku_code with no type or
# deleted_at filter. Checked for November: same totals as the old silver
# lookup to within Rs 0.07 L (5 SUPERBUNDLE lines now included).
SHOPIFY_PV_TABLE = "cdp.store.gold_product_variants"
# Shopify's first counted day (data team, 14 Oct 2026). Rows before this are
# pre-launch and are not part of the channel.
SHOPIFY_DATE_FROM = "2026-07-08"

# Label shown in API /health and data.js meta.
ORDERS_TABLE = (f"({VC_TABLE} JOIN {PM_TABLE}) UNION ALL {TP_TABLE} "
                f"UNION ALL {SHOPIFY_TABLE}")

# Date window owned by the query (vc_order_date is a timestamp). The dashboard
# filters further client-side; the API `days` param is intentionally ignored
# for this source because these fixed dates define the dataset.
DATE_FROM = "2026-01-01"   # inclusive — applied to BOTH legs of the union
DATE_TO   = ""             # exclusive upper bound; "" = open-ended (up to latest data)

# Viniculum channels included. 3P marketplace channels are NOT listed here —
# they arrive through the second leg via gold_dbt_ecom_3p_orders.channel_new.
#
# B2B_CHANNELS is the single source of truth: it drives both the channel
# whitelist below AND the "Ecommerce + Third Party" payment condition in
# build_query(). Adding a B2B channel here is all that is needed — previously
# the two lists were written out separately and could drift apart.
# aggregate.py imports this for the 1P / B2B / 3P revenue split.
B2B_CHANNELS = ['B2B_DC', 'B2B_BOS', 'B2B_TI', 'B2B_EI']
STORE_CHANNEL = 'PW_Store'
SHOPIFY_CHANNEL = 'Shopify'
# Channels treated as B2B for ANALYSIS — segmentation (1P/B2B/3P) and the B2B
# customer table. Wider than B2B_CHANNELS on purpose: that list is the SQL
# source filter and must stay exactly what Trino contains, whereas 'B2B' is the
# sheet-sourced channel (see b2b_sheet.py) which never appears in the database.
# Without it a sheet-sourced row fell through to the "everything else" arm and
# was counted as 3P on Target vs Achieved, and the customer table stayed hidden.
B2B_ANALYSIS_CHANNELS = B2B_CHANNELS + ['B2B']

CHANNELS = B2B_CHANNELS + [STORE_CHANNEL]


# ════════════════════════════════════════════════════════════
#  3) STATUS GROUPING
# ════════════════════════════════════════════════════════════
#  Both maps are matched CASE-INSENSITIVELY. Viniculum already mixes casing
#  ('delivered', 'confirmed', 'Shipped complete') and the 3P marketplace leg
#  brings a third vocabulary ('Delivered', 'Cancelled', …) — matching on the
#  lower-cased value keeps all of them in the right bucket instead of dumping
#  the 3P rows into "Others".
def _mapping(pairs):
    """[(group, [raw statuses])] -> { lowercased raw status: group }."""
    return {raw.lower(): grp for grp, raws in pairs for raw in raws}


_ORDER_STATUS_MAP = _mapping([
    ("Cancelled",     ["closed", "Cancelled"]),
    ("Delivered",     ["delivered", "Replacement_Requested", "Return_Requested"]),
    ("Shipped",       ["Partially Shipped", "Shipped complete", "Shipped"]),
    ("Packed",        ["Packed", "Manifested"]),
    ("Received",      ["Pending", "Pick complete", "Allocated", "Part Picked", "Part Allocated",
                       "confirmed", "RECEIVED", "Cancellation_Requested", "Closed_By_System",
                       "Created", "Failed",
                       "rejected", "Rejected", "unfulfillable", "Unfulfillable", "UNFULFILLABLE"]),
    ("Return/Refund", ["Refund_Failed", "Refund_Initiated", "Refunded", "Redispatch", "Replaced",
                       "Replacement_Initiated", "Return_Failed", "Return_Initiated", "Returned"]),
    # Split out of the old combined 'RTO/Lost' (11 Sep 2026) so the order-level
    # charts match the item-level ones: an RTO (failed delivery), a Return
    # (came back after delivery) and genuinely Lost stock are three different
    # problems and are counted separately.
    #  ORDER level has no lifecycle dates to test, only the raw Viniculum
    #  status, and 'Shipped & Returned' is what an RTO looks like there — the
    #  item-level date check shows 99.7% of those lines were never delivered.
    #  So it groups as RTO, not Return. Order status therefore has no 'Return'
    #  bucket at all: distinguishing a true customer return from a failed
    #  delivery needs the delivery date, which only the item level carries.
    #  Read returns off ITEM status.
    ("RTO",           ["Rto", "RTO", "Shipped & Returned"]),
    ("Lost",          ["Lost"]),
    # ── Shopify storefront (gold_dbt_shopify_order_items.item_status) ──
    # Its own vocabulary, mapped onto the existing groups so Shopify rows sit
    # in the same buckets as every other channel on the status charts.
    # UNFULFILLED is "paid, nothing picked yet" — the Viniculum equivalent of
    # Pending, and the single biggest Shopify state, so it must not fall into
    # "Others".
    ("Received",      ["UNFULFILLED"]),
    ("Packed",        ["AWB_GENERATED"]),
    ("Shipped",       ["IN_TRANSIT", "OUT_FOR_DELIVERY", "ATTEMPTED_DELIVERY"]),
    # EXCHANGE is a replacement, which is what Replaced / Replacement_* mean
    # above. DIGITAL_NO_SHIPMENT is a digital product fulfilled without a
    # shipment — delivered, not pending.
    ("Return/Refund", ["RETURN", "EXCHANGE"]),
    ("Delivered",     ["DIGITAL_NO_SHIPMENT"]),
])

#  Input is `final_item_status`, which the SKU-level query now derives in SQL
#  (new_item_status_conditional) from the line's lifecycle dates rather than
#  from the raw vc_line_status. The first block below is those conditional
#  buckets; the rest are the legacy raw Viniculum + 3P marketplace statuses.
_ITEM_STATUS_MAP = _mapping([
    # ── conditional buckets from new_item_status_conditional ──
    ("Return/Refund", ["Refunded"]),
    # RTO and Return are separate groups (11 Sep 2026) — see the CASE in
    # build_query(). 'Return/RTO' is the retired combined value, kept here so
    # any cached bundle or snapshot written before the split still groups.
    # PW Store and Shopify are now named separately so they can be filtered
    # independently. Old names kept for backward compat with cached bundles.
    ("RTO",    ["RTO", "Rto", "Return/RTO",          # legacy / backward compat
                "RTO - PW Store", "RTO - Shopify"]),
    ("Return", ["Customer Return", "Shipped & Returned", "RETURN",  # legacy
                "Return - PW Store", "Return - Shopify"]),
    # ── raw Viniculum / 3P statuses ──
    ("Cancelled",     ["Cancellation_Requested", "Cancelled",
                       "rejected", "Rejected",
                       "unfulfillable", "Unfulfillable", "UNFULFILLABLE"]),
    # 'Closed' is its own lifecycle state, NOT a cancellation — it is not
    # deducted from Final Revenue and shows separately on the status charts.
    ("Closed",        ["Closed"]),
    ("Delivered",     ["Delivered"]),
    ("Packed",        ["Packed", "Partially Shipped", "Manifested"]),
    ("Allocated",     ["Allocated", "Part Picked", "Pick Complete", "Closed_By_System",
                       "Created", "Failed", "Received"]),
    ("Confirmed",     ["Part Allocated", "Confirmed"]),
    ("Pending",       ["Pending"]),
    ("Return/Refund", ["Refund_Failed", "Refund_Initiated", "Redispatch", "Replaced",
                       "Replacement_Initiated", "Replacement_Requested", "Return_Failed",
                       "Return_Initiated", "Return_Requested", "Returned",
                       "returned_failed"]),   # 3P spelling — distinct from Return_Failed
    # 'Rto' and 'Shipped & Returned' are handled by the RTO / Returned entries
    # above; what is left here is genuinely lost stock.
    ("Lost",          ["Lost"]),
    ("Shipped",       ["Shipped", "Shipped Complete"]),
    # ── Shopify storefront — see the order-level note above ──
    ("Pending",       ["UNFULFILLED"]),
    ("Packed",        ["AWB_GENERATED"]),
    ("Shipped",       ["IN_TRANSIT", "OUT_FOR_DELIVERY", "ATTEMPTED_DELIVERY"]),
    # RETURN / RTO are renamed in SQL to 'Return - Shopify' / 'RTO - Shopify'
    # and handled above. Legacy raw values kept here for snapshot backward compat.
    ("Return",        ["RETURN"]),
    ("Return/Refund", ["EXCHANGE"]),
    ("Delivered",     ["DIGITAL_NO_SHIPMENT"]),
])


def order_status_group(s):
    return _ORDER_STATUS_MAP.get((s or "").strip().lower(), "Others")


def item_status_group(s):
    return _ITEM_STATUS_MAP.get((s or "").strip().lower(), "Others")


# ════════════════════════════════════════════════════════════
#  4) SQL QUERY  — SKU LEVEL  (Viniculum ⋈ product mapping  ∪  3P marketplace)
# ════════════════════════════════════════════════════════════
#  This is the data team's "final query for sku_level". The business filters
#  are theirs, verbatim; only the output columns are mapped/aliased to the
#  names the dashboard consumes (see dataEngine.js + the status-group helpers
#  above). `days` is accepted for API compatibility but ignored — DATE_FROM /
#  DATE_TO own the window.
#
#  Two legs, UNION ALL'd. Both emit the SAME columns in the SAME order:
#
#  leg 1 — 'Viniculum'  (orders_base -> b2b_pwstore)
#    channels B2B_DC / B2B_BOS / B2B_TI / B2B_EI / PW_Store, and either
#      · PW_Store : vc_finance_category = 'Ecommerce' AND payment_mode <> 'CASH'
#      · B2B_*    : vc_finance_category = 'Ecommerce'  (any payment method —
#                   Third Party, FOC, STO, Export LUT; see build_query())
#    No status filter — order/line/item status are dashboard filters instead.
#
#  leg 2 — '3P'  (tp_orders)
#    gold_dbt_ecom_3p_orders as-is, all statuses, LEFT JOIN'd to the product
#    mapping on db_skucode so the marketplace rows pick up the same category
#    hierarchy / variant identity. The feed carries no customer, city, coupon,
#    MRP, warehouse or courier — those columns are NULL for 3P rows and land in
#    the dashboard's "Unknown" bucket.
#
#  Item status: `final_item_status` is no longer the raw vc_line_status. It is
#  new_item_status_conditional — derived in SQL from the line's lifecycle dates
#  (Refunded > Cancelled > Return/RTO > Delivered > Shipped > Packed >
#  Allocated > raw pending/confirmed/closed/returned). The raw line status is
#  still emitted as `line_status` for the Raw Data page. item_status_group()
#  above maps both vocabularies.
#
#  Column mapping (dashboard_name  <-  Viniculum  |  3P):
#    order_date                 <- CAST(vc_order_date AS date)   | CAST(order_date AS date)
#    unique_id (line id)        <- vc.id                         | order_id||'|'||db_skucode
#    vco_external_order_number  <- vc.vc_reference_order_id       | tp.order_id
#    final_order_status         <- vc.vc_order_status             | tp.order_status
#    line_status                <- vc.vc_line_status              | tp.order_status
#    final_item_status          <- new_item_status_conditional    | tp.order_status
#    parent/sub_cat/.../variant <- pm.*                           | pv.* (LEFT JOIN)
#    qty / final_revenue        <- vc_qty / vc_order_item_amount  | tp.quantity / tp.revenue
#    oms  (= query's `source`)  <- 'Viniculum'                    | '3P'
#    purchase_level             <- vc.segment                     | '3P'
#    order_class                <- segment/purchase_type CASE     | '3P Online'
#  Best-effort dimensions (no exact source column — remap if needed):
#    order_category <- vc.vc_order_source | '3P Marketplace'
#    order_type     <- vc.material_type   | NULL
#    marketplace_cat / vco_brand = channel / 'PW'
def build_query(days=0, date_from=None, date_to=None):
    """Build the SKU-level union query.

    `date_from` / `date_to` override the module-level window so the caller can
    fetch the dataset in slices (see api.run_orders_query) — the full pull is
    large enough that a single fetch outlives the network's connection limit.
    `date_to` is EXCLUSIVE; pass None/"" for an open-ended upper bound.
    """
    channels = ", ".join(f"'{c}'" for c in CHANNELS)
    b2b_channels = ", ".join(f"'{c}'" for c in B2B_CHANNELS)
    d_from = date_from or DATE_FROM
    d_to = DATE_TO if date_to is None else date_to
    # Open-ended upper bound when d_to is blank. Applied to both legs.
    vc_date_upper = f"\n          AND vc.vc_order_date < DATE '{d_to}'" if d_to else ""
    tp_date_upper = f"\n          AND tp.order_date  < DATE '{d_to}'" if d_to else ""
    sh_date_upper = (f"\n          AND DATE(p.order_created_at) < DATE '{d_to}'"
                     if d_to else "")
    cn_date_upper = (f"\n          AND CAST(c.datetime_of_credit_note_date AS date) < DATE '{d_to}'"
                     if d_to else "")

    return f"""
    WITH orders_base AS (
        SELECT vc.*,
               pm.parent_name,
               pm.sub_cat_name,
               pm.sub_sub_cat_name,
               pm.product_name,
               pm.product_variant_id   AS pm_product_variant_id,
               pm.product_variant_name AS pm_product_variant_name,
               CASE
                   WHEN vc.refunded_date   IS NOT NULL THEN 'Refunded'
                   WHEN vc.cancelled_date  IS NOT NULL THEN 'Cancelled'
                   -- RTO and customer Return are SEPARATE statuses (11 Sep 2026).
                   -- They used to collapse into one 'Return/RTO' bucket, which
                   -- hid two different business problems: an RTO is a failed
                   -- delivery (address quality, COD refusal, courier), a Return
                   -- is a dissatisfied customer.
                   --
                   -- Split on WHETHER IT WAS EVER DELIVERED, not on which date
                   -- field is set. Viniculum stamps return_date alongside
                   -- rto_date for the same event: of 28,397 lines carrying both,
                   -- 28,316 (99.7%) were never delivered. Keying off the date
                   -- fields would therefore have called ~28k RTOs "returns".
                   WHEN (vc.rto_date IS NOT NULL OR vc.return_date IS NOT NULL)
                        AND (vc.delivery_date IS NOT NULL OR vc.od_delivery_date IS NOT NULL)
                        THEN 'Customer Return'
                   WHEN vc.rto_date        IS NOT NULL OR vc.return_date      IS NOT NULL THEN 'RTO'
                   WHEN vc.delivery_date   IS NOT NULL OR vc.od_delivery_date IS NOT NULL THEN 'Delivered'
                   WHEN vc.ship_date       IS NOT NULL OR vc.shipped_date     IS NOT NULL THEN 'Shipped'
                   WHEN vc.pack_date       IS NOT NULL OR vc.packed_date      IS NOT NULL THEN 'Packed'
                   WHEN vc.allocation_date IS NOT NULL THEN 'Allocated'
                   WHEN LOWER(vc.vc_line_status) = 'pending'            THEN 'Pending'
                   WHEN LOWER(vc.vc_line_status) = 'confirmed'          THEN 'Confirmed'
                   WHEN LOWER(vc.vc_line_status) = 'closed'             THEN 'Closed'
                   WHEN LOWER(vc.vc_line_status) = 'shipped & returned' THEN 'Returned'
                   ELSE 'Confirmed'
               END AS new_item_status_conditional
        FROM {VC_TABLE} vc
        JOIN {PM_TABLE} pm
            ON vc.vc_sku_code = pm.sku_code
        WHERE vc.vc_channel_name IN ({channels})
          AND vc.vc_order_date >= DATE '{d_from}'{vc_date_upper}
          AND (
                -- 1) PW_Store: Ecommerce + payment not CASH (NULL-safe)
                (vc.vc_channel_name = 'PW_Store'
                    AND vc.vc_finance_category = 'Ecommerce'
                    AND vc.payment_mode IS DISTINCT FROM 'CASH')
                -- 2) B2B: Ecommerce, ANY payment method.
                --    The `vc_payment_method = 'Third Party'` restriction was
                --    dropped deliberately (10 Sep 2026) so Export LUT counts.
                --    Side effects, accepted knowingly: it also admits FOC
                --    (free-of-charge — ~14.6k B2B_DC orders, previously the
                --    whole of that channel, which contributed nothing before)
                --    and STO stock transfers. FOC orders carry volume but
                --    little revenue, so B2B order counts jump and AOV/ASP fall
                --    against any figure published before this date.
                OR (vc.vc_channel_name IN ({b2b_channels})
                    AND vc.vc_finance_category = 'Ecommerce')
              )
    ),

    -- B2B + PW_Store leg (Viniculum) — all statuses kept
    b2b_pwstore AS (
        SELECT
          CAST(CAST(vc_order_date AS date) AS varchar)       AS order_date,
          CAST(CAST(COALESCE(delivery_date, od_delivery_date) AS date) AS varchar) AS final_delivery_date,
          CAST(CAST(refunded_date AS date) AS varchar)       AS refunded_date,
          CAST(id AS varchar)                                AS unique_id,
          CAST(vc_reference_order_id AS varchar)             AS vco_external_order_number,
          CAST(vc_order_status AS varchar)                   AS final_order_status,
          CAST(vc_line_status AS varchar)                    AS line_status,
          CAST(CASE new_item_status_conditional
            WHEN 'Customer Return' THEN 'Return - PW Store'
            WHEN 'RTO'             THEN 'RTO - PW Store'
            ELSE new_item_status_conditional
          END AS varchar)                                    AS final_item_status,
          CAST(COALESCE(vc_customer_name, od_customer_name) AS varchar) AS vco_customer_name,
          CAST(vc_channel_name AS varchar)                   AS vco_channel_name,
          CAST('PW' AS varchar)                              AS vco_brand,
          CAST(parent_name AS varchar)                       AS parent_name,
          CAST(sub_cat_name AS varchar)                      AS sub_cat_name,
          CAST(sub_sub_cat_name AS varchar)                  AS sub_sub_cat_name,
          CAST(product_name AS varchar)                      AS product_name,
          CAST(pm_product_variant_id AS varchar)             AS product_variant_id,
          CAST(pm_product_variant_name AS varchar)           AS product_variant_name,
          CAST(vc_sku_code AS varchar)                       AS vco_sku_code,
          CAST(vc_sku_classification AS varchar)             AS sku_type,
          CAST(coupon_code AS varchar)                       AS coupon_code,
          CAST(vc_order_source AS varchar)                   AS order_category,
          CAST(vc_finance_category AS varchar)               AS finance_exam_category,
          CAST(vc_payment_method AS varchar)                 AS payment_sources,
          CAST(segment AS varchar)                           AS purchase_level,
          CAST(CASE
            WHEN segment = '3P'  THEN '3P Online'
            WHEN segment = 'B2B' THEN 'B2B'
            WHEN segment = '1P' AND (vc_purchase_type IN ('FBT','FBT_PACKAGE') OR purchase_type IN ('FBT','FBT_PACKAGE')) THEN 'FBT'
            WHEN segment = '1P' AND (vc_purchase_type = 'BATCH_ADDON' OR purchase_type = 'BATCH_ADDON') THEN 'BATCH ADDON'
            WHEN segment = '1P' AND (batch_order_id IS NULL OR TRIM(batch_order_id) = '') THEN 'Store Purchase'
            WHEN segment = '1P' AND (vc_purchase_type IS NULL OR TRIM(vc_purchase_type) = '')
                 AND (purchase_type IS NULL OR TRIM(purchase_type) = '') AND revenue_attribution = TRUE THEN 'ECOM_BOC'
            ELSE 'Other'
          END AS varchar)                                    AS order_class,
          CASE WHEN cancelled_date IS NOT NULL THEN 1 ELSE 0 END AS has_cancelled_date,
          CASE WHEN refunded_date  IS NOT NULL THEN 1 ELSE 0 END AS has_refunded_date,
          CAST(material_type AS varchar)                     AS order_type,
          CAST('Viniculum' AS varchar)                       AS oms,
          CAST(org_name AS varchar)                          AS organization,
          CAST(vc_channel_name AS varchar)                   AS marketplace_cat,
          CAST(COALESCE(vc_qty, 0)                AS double) AS qty,
          CAST(COALESCE(vc_order_item_amount, 0)  AS double) AS final_revenue,
          CAST(COALESCE(vc_mrp, 0)                AS double) AS mrp,
          CAST(COALESCE(vc_unit_price, 0)         AS double) AS vco_unit_price,
          CAST(COALESCE(vc_mrp, 0)                AS double) AS vco_mrp,
          CAST(COALESCE(vc_order_shipping_charges, 0) AS double) AS delivery_charge,
          CAST(COALESCE(vc_order_amount, 0)       AS double) AS total_amount,
          CAST(COALESCE(vc_order_shipping_charges, 0) AS double) AS vco_shipping_charges,
          CAST(vc_ship_city AS varchar)                      AS city,
          CAST(vc_ship_state AS varchar)                     AS state,
          CAST(source_warehouse AS varchar)                  AS warehouse,
          CAST(COALESCE(delivery_partner, transporter_name) AS varchar) AS delivery_partner
        FROM orders_base
    ),

    -- ── 3P SKU mapping fallback (data team's query, 24 Nov 2026) ──────────
    -- Many 3P lines arrive with no db_skucode, so they never matched a
    -- product. This maps channel + channel_sku -> WMS sku_code through the
    -- channel/store SKU sheet ('Found' rows only). Keys are LOWER+TRIM so
    -- spelling/case/space differences don't break the join. At the time it
    -- gave a product to 26,436 lines (Rs 83.96 L) that had none. Revenue
    -- totals are unchanged; only product / category attribution improves.
    sku_map_3p_base AS (
        SELECT
            LOWER(TRIM(sku.channel)) AS channel_key,
            LOWER(TRIM(sku.sku_fin)) AS sku_key,
            pv.sku_code              AS sku_code
        FROM cdp.icesheet.silver_channel_store_sku_mapping_3p sku
        LEFT JOIN (
            SELECT id, sku_code
            FROM cdp.store.silver_product_variants
            WHERE sku_code IS NOT NULL
        ) pv
            ON sku.product_variant_id = pv.id
        WHERE sku.tag = 'Found'
          AND pv.sku_code IS NOT NULL
          AND sku.sku_fin IS NOT NULL
        GROUP BY 1, 2, 3
    ),
    -- exact: channel + sku_fin (MAX guards against 2+ WMS SKUs per key)
    sku_map_3p_exact AS (
        SELECT channel_key, sku_key, MAX(sku_code) AS sku_code
        FROM sku_map_3p_base
        GROUP BY channel_key, sku_key
    ),
    -- loose: sku_fin only, for when the channel names don't line up
    sku_map_3p_any AS (
        SELECT sku_key, MAX(sku_code) AS sku_code
        FROM sku_map_3p_base
        GROUP BY sku_key
    ),

    -- 3P marketplace leg — as it is, all statuses kept
    tp_orders AS (
        SELECT
          CAST(CAST(tp.order_date AS date) AS varchar)       AS order_date,
          CAST(NULL AS varchar)                              AS final_delivery_date,
          CAST(CAST(tp.refunded_at AS date) AS varchar)      AS refunded_date,
          CAST(tp.order_id AS varchar) || '|' || CAST(tp.db_skucode AS varchar) AS unique_id,
          CAST(tp.order_id AS varchar)                       AS vco_external_order_number,
          CAST(tp.order_status AS varchar)                   AS final_order_status,
          CAST(tp.order_status AS varchar)                   AS line_status,
          CAST(tp.order_status AS varchar)                   AS final_item_status,
          CAST(NULL AS varchar)                              AS vco_customer_name,
          CAST(tp.channel_new AS varchar)                    AS vco_channel_name,
          CAST('PW' AS varchar)                              AS vco_brand,
          CAST(pv.parent_name AS varchar)                    AS parent_name,
          CAST(pv.sub_cat_name AS varchar)                   AS sub_cat_name,
          CAST(pv.sub_sub_cat_name AS varchar)               AS sub_sub_cat_name,
          CAST(COALESCE(pv.product_name, tp.product_name) AS varchar) AS product_name,
          CAST(pv.product_variant_id AS varchar)             AS product_variant_id,
          CAST(pv.product_variant_name AS varchar)           AS product_variant_name,
          -- Resolved WMS code (db_skucode, else the mapping fallback), so the
          -- SKU pages group newly mapped lines with the rest of that SKU.
          CAST(COALESCE(NULLIF(TRIM(tp.db_skucode), ''), smx.sku_code, sma.sku_code)
               AS varchar)                                   AS vco_sku_code,
          CAST(NULL AS varchar)                              AS sku_type,
          CAST(NULL AS varchar)                              AS coupon_code,
          CAST('3P Marketplace' AS varchar)                  AS order_category,
          CAST('Ecommerce' AS varchar)                       AS finance_exam_category,
          -- The 3P feed carries no payment method. Labelled rather than left
          -- NULL, which would fall into the dashboard's "Unknown" bucket and
          -- read as missing data instead of "settled by the marketplace".
          -- A Viniculum row with a genuinely absent method still reads Unknown.
          CAST('3P Payment' AS varchar)                      AS payment_sources,
          CAST('3P' AS varchar)                              AS purchase_level,
          CAST('3P Online' AS varchar)                       AS order_class,
          0                                                  AS has_cancelled_date,
          CASE WHEN tp.refunded_at IS NOT NULL THEN 1 ELSE 0 END AS has_refunded_date,
          CAST(NULL AS varchar)                              AS order_type,
          CAST('3P' AS varchar)                              AS oms,
          CAST(NULL AS varchar)                              AS organization,
          CAST(tp.channel_new AS varchar)                    AS marketplace_cat,
          CAST(COALESCE(tp.quantity, 0) AS double)           AS qty,
          CAST(COALESCE(tp.revenue, 0)  AS double)           AS final_revenue,
          CAST(0 AS double)                                  AS mrp,
          CAST(0 AS double)                                  AS vco_unit_price,
          CAST(0 AS double)                                  AS vco_mrp,
          CAST(0 AS double)                                  AS delivery_charge,
          CAST(COALESCE(tp.revenue, 0) AS double)            AS total_amount,
          CAST(0 AS double)                                  AS vco_shipping_charges,
          CAST(NULL AS varchar)                              AS city,
          CAST(NULL AS varchar)                              AS state,
          CAST(NULL AS varchar)                              AS warehouse,
          CAST(NULL AS varchar)                              AS delivery_partner
        FROM {TP_TABLE} AS tp
        -- fallback 1: channel + channel_sku = channel + sku_fin
        LEFT JOIN sku_map_3p_exact smx
            ON  LOWER(TRIM(tp.channel_new)) = smx.channel_key
            AND LOWER(TRIM(tp.channel_sku)) = smx.sku_key
        -- fallback 2: channel_sku = sku_fin only
        LEFT JOIN sku_map_3p_any sma
            ON  LOWER(TRIM(tp.channel_sku)) = sma.sku_key
        -- db_skucode first, else the mapped code (channel match preferred)
        LEFT JOIN {PM_TABLE} AS pv
            ON COALESCE(NULLIF(TRIM(tp.db_skucode), ''), smx.sku_code, sma.sku_code) = pv.sku_code
        WHERE tp.order_date >= DATE '{d_from}'{tp_date_upper}
    ),

    -- ── Shopify storefront leg (added 6 Oct 2026) ──────────────────────
    -- Columns, order and types mirror the two legs above exactly (UNION ALL).
    --
    -- The variant id comes from SHOPIFY_PV_TABLE on sku_code. All 1,780
    -- ids it yields resolve in gold_product_variants AND in the product
    -- mapping, so hierarchy, material type and the bundle component split all
    -- work for Shopify exactly as they do for PW_Store. 644 are bundles.
    --
    -- Viniculum also carries vc_channel_name='Shopify' (255,631 rows) but
    -- CHANNELS whitelists only B2B_* + PW_Store, so leg 1 never emitted them
    -- and this leg cannot double count against it.
    shopify_orders AS (
        -- DISTINCT, as the data team's query: the order-items view can repeat a line.
        SELECT DISTINCT
          -- t_order_created_at, per the data team's query. Verified identical
          -- to order_created_at on every row (0 nulls, 0 date disagreements),
          -- so the WHERE clause may keep filtering on order_created_at.
          CAST(CAST(p.t_order_created_at AS date) AS varchar) AS order_date,
          CAST(CAST(p.t_delivered_at AS date) AS varchar)    AS final_delivery_date,
          -- +330 minutes = IST. The refund timestamp is the one figure the
          -- business reads against an Indian calendar day.
          CAST(CAST(p.t_refund_at + INTERVAL '330' MINUTE AS date) AS varchar) AS refunded_date,
          CAST(p.order_name || '-' || p.line_item_id AS varchar) AS unique_id,
          CAST(p.order_name AS varchar)                      AS vco_external_order_number,
          CAST(p.item_status AS varchar)                     AS final_order_status,
          CAST(p.item_status AS varchar)                     AS line_status,
          CAST(CASE UPPER(TRIM(p.item_status))
            WHEN 'RETURN'         THEN 'Return - Shopify'
            WHEN 'RTO'            THEN 'RTO - Shopify'
            WHEN 'RTO_INITIATED'  THEN 'RTO - Shopify'
            WHEN 'RTO_DELIVERED'  THEN 'RTO - Shopify'
            ELSE p.item_status
          END AS varchar)                                    AS final_item_status,
          CAST(NULLIF(TRIM(COALESCE(p.customer_first_name, '') || ' ' ||
                           COALESCE(p.customer_last_name, '')), '') AS varchar) AS vco_customer_name,
          CAST('{SHOPIFY_CHANNEL}' AS varchar)               AS vco_channel_name,
          CAST('PW' AS varchar)                              AS vco_brand,
          CAST(m.parent_name AS varchar)                     AS parent_name,
          CAST(m.sub_cat_name AS varchar)                    AS sub_cat_name,
          CAST(m.sub_sub_cat_name AS varchar)                AS sub_sub_cat_name,
          CAST(COALESCE(m.product_name, p.product_title, pv.title) AS varchar) AS product_name,
          CAST(pv.id AS varchar)                             AS product_variant_id,
          CAST(COALESCE(m.product_variant_name, pv.title, p.line_item_name) AS varchar) AS product_variant_name,
          CAST(p.sku AS varchar)                             AS vco_sku_code,
          CAST(pv.type AS varchar)                           AS sku_type,
          CAST(NULL AS varchar)                              AS coupon_code,
          CAST(COALESCE(p.order_source, 'shopify') AS varchar) AS order_category,
          CAST(p.finance_exam_category AS varchar)           AS finance_exam_category,
          CAST(p.payment_mode AS varchar)                    AS payment_sources,
          -- Shopify is PW's own storefront, so it counts as 1P (by request,
          -- 23 Nov 2026), alongside PW_Store. It used to follow Viniculum,
          -- which labels vc_channel_name='Shopify' as segment '3P'.
          CAST('1P' AS varchar)                              AS purchase_level,
          CAST(CASE
            WHEN UPPER(TRIM(COALESCE(p.purchase_type, ''))) IN ('FBT', 'FBT_PACKAGE') THEN 'FBT'
            WHEN UPPER(TRIM(COALESCE(p.purchase_type, ''))) = 'BATCH_ADDON' THEN 'BATCH ADDON'
            ELSE 'Store Purchase'
          END AS varchar)                                    AS order_class,
          CASE WHEN p.t_cancel_at IS NOT NULL THEN 1 ELSE 0 END AS has_cancelled_date,
          CASE WHEN p.t_refund_at IS NOT NULL THEN 1 ELSE 0 END AS has_refunded_date,
          CAST(pv.product_material_type AS varchar)          AS order_type,
          CAST('Shopify' AS varchar)                         AS oms,
          CAST(p.pw_organization AS varchar)                 AS organization,
          CAST('{SHOPIFY_CHANNEL}' AS varchar)               AS marketplace_cat,
          CAST(COALESCE(TRY_CAST(p.quantity AS double), 0)   AS double) AS qty,
          CAST(COALESCE(p.net_value, 0)                      AS double) AS final_revenue,
          CAST(COALESCE(p.gross_value, 0)                    AS double) AS mrp,
          CAST(COALESCE(p.unit_price, 0)                     AS double) AS vco_unit_price,
          CAST(COALESCE(p.unit_price, 0)                     AS double) AS vco_mrp,
          CAST(COALESCE(p.pw_delivery_fee, 0)                AS double) AS delivery_charge,
          CAST(COALESCE(p.order_total_price, 0)              AS double) AS total_amount,
          CAST(COALESCE(p.pw_delivery_fee, 0)                AS double) AS vco_shipping_charges,
          CAST(p.shipping_city AS varchar)                   AS city,
          CAST(p.shipping_province_code AS varchar)          AS state,
          CAST(NULL AS varchar)                              AS warehouse,
          CAST(COALESCE(p.courier_partner, p.tracking_company) AS varchar) AS delivery_partner
        FROM {SHOPIFY_TABLE} p
        -- Final query (23 Nov 2026): one variant per SKU, LEFT joined so an
        -- order line whose SKU has no variant row is kept rather than dropped
        -- (5 lines, Rs 0.01 L at the time). The product mapping joins on the
        -- order's own SKU.
        LEFT JOIN (SELECT sku_code,
                          MAX(id)                    AS id,
                          MAX(title)                 AS title,
                          MAX(type)                  AS type,
                          MAX(product_material_type) AS product_material_type
                   FROM {SHOPIFY_PV_TABLE}
                   WHERE sku_code IS NOT NULL
                   GROUP BY sku_code) pv
               ON pv.sku_code = p.sku
        LEFT JOIN {PM_TABLE} m
               ON m.sku_code = p.sku
        WHERE DATE(p.order_created_at) >= DATE '{d_from}'{sh_date_upper}
          -- Shopify's own start. The dataset loads from 2026-01-01 in monthly
          -- slices, so without this the earlier slices would emit pre-launch
          -- rows the business does not count.
          AND DATE(p.order_created_at) >= DATE '{SHOPIFY_DATE_FROM}'
          -- Conditions exactly as the data team's query writes them (23 Nov
          -- 2026, third pass). Shopify 8 Jul - 22 Nov: Rs 9.20 Cr.
          --  * order_tags and payment_mode are never NULL in this table, so
          --    the bare forms drop nothing extra.
          --  * COALESCE keeps lines whose purchase_type is a real SQL NULL.
          --  * payment_mode is the table's own column (PREPAID / COD /
          --    ABSOLUTE_ZERO / CASH_ON_DELIVERY), not the JSON field, which
          --    held a hash. This replaces the older pw_payment_source = 'CASH'
          --    rule, which removes nothing further once this is applied.
          --  * The status cut is in SQL by request: EXCHANGE was not removed by
          --    the dashboard's own status filter, and Shopify returns / RTO no
          --    longer reach the returns views.
          AND LOWER(p.order_tags) NOT LIKE '%migrate%'
          AND COALESCE(p.purchase_type, '') <> 'PLAN_ITEM'
          AND p.payment_mode NOT IN ('ABSOLUTE_ZERO', 'CASH', 'FOC', 'CASH_ON_DELIVERY')
          AND p.item_status NOT IN ('CANCELLED', 'RETURN', 'RTO', 'EXCHANGE')
    ),

    -- B2B credit notes — deducted from B2B at SKU level.
    -- Rows carry negative final_revenue and negative qty (for Sales Returns),
    -- so Python's sku_table() / by_date() groupby-sum naturally nets them off
    -- against the corresponding B2B_DC / BOS / TI / EI (or sheet 'B2B') rows.
    -- vco_channel_name = 'B2B' keeps them inside B2B_ANALYSIS_CHANNELS so the
    -- B2B KPI metrics and Target-vs-Achieved split stay correct.
    b2b_credit_notes AS (
        SELECT
          CAST(CAST(cn.datetime_of_credit_note_date AS date) AS varchar) AS order_date,
          CAST(NULL AS varchar)                              AS final_delivery_date,
          CAST(NULL AS varchar)                              AS refunded_date,
          CAST(CAST(cn.datetime_of_credit_note_date AS varchar)
               || '|' || cn.sku_clean
               || '|' || CAST(cn.total_amount AS varchar)  AS varchar) AS unique_id,
          CAST(NULL AS varchar)                              AS vco_external_order_number,
          CAST('Credit Note' AS varchar)                    AS final_order_status,
          CAST('Credit Note' AS varchar)                    AS line_status,
          CAST('Credit Note' AS varchar)                    AS final_item_status,
          CAST(NULL AS varchar)                              AS vco_customer_name,
          CAST('B2B' AS varchar)                             AS vco_channel_name,
          CAST('PW' AS varchar)                              AS vco_brand,
          CAST(pm.parent_name AS varchar)                    AS parent_name,
          CAST(pm.sub_cat_name AS varchar)                   AS sub_cat_name,
          CAST(pm.sub_sub_cat_name AS varchar)               AS sub_sub_cat_name,
          CAST(COALESCE(pm.product_name, cn.item_name) AS varchar) AS product_name,
          CAST(cn.sku_clean AS varchar)                      AS product_variant_id,
          CAST(pm.product_variant_name AS varchar)           AS product_variant_name,
          CAST(cn.sku AS varchar)                            AS vco_sku_code,
          CAST(NULL AS varchar)                              AS sku_type,
          CAST(NULL AS varchar)                              AS coupon_code,
          CAST('B2B' AS varchar)                             AS order_category,
          CAST('Ecommerce' AS varchar)                       AS finance_exam_category,
          CAST(NULL AS varchar)                              AS payment_sources,
          CAST('B2B' AS varchar)                             AS purchase_level,
          CAST('B2B' AS varchar)                             AS order_class,
          0                                                  AS has_cancelled_date,
          0                                                  AS has_refunded_date,
          CAST(NULL AS varchar)                              AS order_type,
          CAST('CreditNote' AS varchar)                      AS oms,
          CAST(NULL AS varchar)                              AS organization,
          CAST('B2B' AS varchar)                             AS marketplace_cat,
          CAST(CASE WHEN cn.reason = 'Sales Return'
               THEN -1.0 * CAST(REPLACE(CAST(cn.quantity AS varchar), ',', '') AS double)
               ELSE 0.0 END AS double)                       AS qty,
          CAST(-1.0 * CAST(REPLACE(CAST(cn.total_amount AS varchar), ',', '') AS double) AS double) AS final_revenue,
          CAST(0 AS double)                                  AS mrp,
          CAST(0 AS double)                                  AS vco_unit_price,
          CAST(0 AS double)                                  AS vco_mrp,
          CAST(0 AS double)                                  AS delivery_charge,
          CAST(-1.0 * CAST(REPLACE(CAST(cn.total_amount AS varchar), ',', '') AS double) AS double) AS total_amount,
          CAST(0 AS double)                                  AS vco_shipping_charges,
          CAST(NULL AS varchar)                              AS city,
          CAST(NULL AS varchar)                              AS state,
          CAST(NULL AS varchar)                              AS warehouse,
          CAST(NULL AS varchar)                              AS delivery_partner
        FROM (
            SELECT
                c.*,
                COALESCE(
                    REGEXP_EXTRACT(LOWER(REPLACE(TRIM(c.sku), ' ', '')),
                                   '[0-9a-f]{{8}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{12}}'),
                    TRIM(c.sku)
                ) AS sku_clean
            -- Filters per the data team's 21 Nov query (second revision): the
            -- 'Cash Discount CN' type and '-No Value-' SKU exclusions were
            -- dropped; only item_name and the Stelcore customer remain.
            FROM cdp.icesheet.silver_b2b_zoho_credit_notes c
            -- 'Balance Transfer' added by request, 23 Nov 2026.
            WHERE c.item_name NOT IN ('Cash Discount', 'Bank Transfer', 'Balance Transfer')
              -- Per request, 21 Nov 2026: drop Stelcore Retail LLC (one Sep
              -- credit note, Rs 119.25 L). customer_name is NULL on every row
              -- of this table, so `customer_name NOT IN (...)` would have
              -- dropped ALL credit notes; the name lives in
              -- unmasked_customer_name. COALESCE keeps rows with no name.
              AND COALESCE(c.unmasked_customer_name, '') NOT IN ('Stelcore Retail LLC')
              AND CAST(c.datetime_of_credit_note_date AS date) >= DATE '{d_from}'{cn_date_upper}
        ) cn
        LEFT JOIN {PM_TABLE} pm
            ON cn.sku_clean = pm.product_variant_id
    )

    SELECT * FROM b2b_pwstore
    UNION ALL
    SELECT * FROM tp_orders
    UNION ALL
    SELECT * FROM shopify_orders
    UNION ALL
    SELECT * FROM b2b_credit_notes
    ORDER BY order_date DESC
    """


# ════════════════════════════════════════════════════════════
#  4b) BUNDLE → COMPONENT MAPPING  (for Component-Level Summary)
# ════════════════════════════════════════════════════════════
#  A product the customer buys (product_variant_id) may be a BUNDLE made of
#  several component SKUs. This query returns one row per (bundle, component)
#  with the share each component takes of the bundle's MRP (mrp_ratio) and how
#  many units of the component sit inside one bundle (quantity_bundle). SIMPLE
#  products map to themselves (ratio 1, qty 1).
#
#  The dashboard loads this small table once and, to build the Component-Level
#  Summary, splits each sold SKU's qty/revenue across its components:
#     component_qty   = sku_qty     * quantity_bundle
#     component_sales = sku_revenue * mrp_ratio
#  Because the mrp_ratios of a bundle sum to 1, component sales sum back to the
#  SKU's revenue — so no double counting.
#  Source tables are the GOLD product-variant + bundle-mapping models (the
#  silver ones are superseded), scoped to the PW store org only. Each component
#  also carries its study-material type (product_material_type), surfaced on the
#  Component-Level page.
# ── Material type per component-level SKU ────────────────────────────────────
#  Read straight from Trino. This REPLACED a link-shared Google Sheet whose
#  "Simple" tab silently stopped returning rows on 2026-09-04 — the CSV parsed
#  to zero entries, so every order fell back to "Unknown", the Material Type
#  filter emptied out, and Target vs Achieved lost its category mapping. A
#  source that can be renamed or unshared by anyone with edit access is not a
#  safe dependency for a dashboard.
#
#  `type = 'SIMPLE'` gives the component-level SKUs, which is the same grain the
#  sheet's "Simple" tab provided — so the bundle-inheritance step in
#  api._effective_material_map() still applies unchanged: a bundle takes the
#  material type of its largest component by MRP share.
MATERIAL_ID_COL    = "id"
MATERIAL_TYPE_COL  = "product_material_type"

# ── Spelling variants that mean the same product type ────────────────────────
#  The catalogue carries the same category under two spellings — 2,012 SKUs as
#  "Modules" and 374 as "Module" (seen 2026-09-04). Left alone they show up as
#  two separate rows in the Material Type filter, the Product Type tables and
#  the Component page, and split the category's revenue in two.
#
#  Normalised here, at the point the catalogue is read, so EVERY consumer sees
#  one value: the filter, the order-level material_type column, the component
#  breakdown and the daily report alike. Add new variants here rather than
#  patching them per page.
MATERIAL_TYPE_ALIASES = {
    "module": "Modules",
}


def canonical_material_type(value):
    """Fold known spelling variants onto one name. Anything unknown passes through."""
    if value is None:
        return None
    v = str(value).strip()
    if not v:
        return None
    return MATERIAL_TYPE_ALIASES.get(v.lower(), v)


def _org_list():
    """The organization_id IN (...) clause body. ONE definition — see ORG_IDS."""
    return ", ".join(f"'{o}'" for o in ORG_IDS)


def build_material_query():
    """Component-level SKU -> product_material_type, for the whole catalogue."""
    return f"""
        SELECT id, title, product_material_type, created_at
        FROM {PV_TABLE}
        WHERE type = 'SIMPLE'
          AND organization_id IN ({_org_list()})
    """

PV_TABLE         = "cdp.store.gold_product_variants"
BUNDLE_MAP_TABLE = "cdp.store.gold_bundle_product_variant_mappings"
# ── The storefront organizations. SINGLE SOURCE — every query that filters on
#    organization_id builds its IN (...) list from here via _org_list().
#
#    Both orgs must be listed everywhere. The bundle mapping used to carry only
#    the first while the material-type query carried both, and that one-line
#    disagreement meant every MedEd (MBBS/BDS) combo set had NO component rows:
#    the Component page showed them as a single opaque line with no sku/type/
#    status, and since a bundle takes its material type from its components,
#    they all fell into "Unknown" — 34 components, ~Rs 1.09 Cr, 0.9% of revenue,
#    at an ASP of Rs 994 (book combos, not cheap oddments). Adding the second
#    org covers 28 of the 29 unmapped ids; the 29th is an order line carrying no
#    product_variant_id at all, which nothing can classify.
#
#    Add a new org HERE and every query picks it up. Do not inline the ids.
ORG_IDS = ['5eb393ee95fab7468a79d189', '63b52963e72e8b00186c11f3']


# ── Daily Active Users on the PW Store storefront ────────────────────────────
#  Site traffic, NOT orders — it comes from the page-view stream, so it is the
#  one figure on the dashboard that does not respond to the order filters
#  (channel, category, status…). Only the DATE range applies to it.
#  Distinct user_pseudo_id per day; the source column is aliased page_view but
#  it is a user count, so everything downstream calls it users.
DAU_TABLE     = "pw_bq.silver_dbt_pw_page_view"
DAU_DATE_FROM = "2026-04-01"      # no page-view history requested before this


# Shopify storefront traffic, added 9 Oct 2026. A SEPARATE GA stream from the
# PW Store one above — different table, different identity column — so the two
# are queried apart and summed per day. COALESCE(user_id, user_pseudo_id)
# follows the query the data team supplied: a signed-in visitor is counted by
# their real id, and only an anonymous one falls back to the cookie id.
#
# The two streams cannot be de-duplicated against each other: a person who
# visited both storefronts on the same day is one user in each and two in the
# sum. Both are reported separately on the card for exactly that reason.
SHOPIFY_DAU_TABLE = "shopify_bq.silver_dbt_ga_pwst_page_viewed"


def build_shopify_dau_query():
    return f"""
        SELECT DATE(event_datetime) AS dt,
               COUNT(DISTINCT COALESCE(user_id, user_pseudo_id)) AS users
        FROM {SHOPIFY_DAU_TABLE}
        WHERE DATE(event_datetime) >= DATE '{DAU_DATE_FROM}'
        GROUP BY 1
        ORDER BY 1
    """


def build_dau_query():
    return f"""
        SELECT DATE(event_datetime) AS dt,
               COUNT(DISTINCT user_pseudo_id) AS users
        FROM {DAU_TABLE}
        WHERE DATE(event_datetime) >= DATE '{DAU_DATE_FROM}'
          AND org_type = 'pw'
          AND business_unit = 'pw_store'
        GROUP BY 1
        ORDER BY 1
    """


# ── PW Store behavioural funnel ──────────────────────────────────────────────
#  One row per day, distinct users at each stage of the storefront journey.
#  Same source family as DAU (page-view stream), so the same caveat applies: it
#  is traffic, not orders, and carries no channel or product dimension.
#
#  Runs from DAU_DATE_FROM rather than the 20 Aug in the original query, so the
#  funnel covers the same period as everything else on the dashboard. That costs
#  ~137s against ~16s for a fortnight — fine, because it is cached for 6h and
#  refreshed on a background thread, never on a request.
#
#  The stage tables carry no org/business_unit column except the page-view one,
#  which is filtered exactly as the DAU query filters it.
FUNNEL_STAGES = [
    # TOP OF FUNNEL = the HOMEPAGE, not every page view.
    # Counting all page views put 14.1M at the top against Metabase's 7.4M,
    # because product-listing, cart, login and order pages are all page views
    # too — that halved the conversion rate. page_type='homepage' reproduces
    # Metabase's "Homepage" stage to within 0.7%.
    ("pv",          "silver_dbt_pw_page_view",
     "AND org_type = 'pw' AND business_unit = 'pw_store' AND page_type = 'homepage'"),
    ("plp",         "silver_dbt_pwst_product_listing",      ""),
    ("pdp",         "silver_dbt_pwst_product_description",  ""),
    ("atc",         "silver_dbt_pwst_add_to_bag",           ""),
    ("buy_now",     "silver_dbt_pwst_buy_now",              ""),
    ("place_order", "silver_dbt_pwst_place_order",          ""),
    ("proceed_pay", "silver_dbt_pwst_proceed_pay",          ""),
    ("txn_fail",    "silver_dbt_pwst_transaction_failed",   ""),
    ("txn_success", "silver_dbt_pwst_transaction_success",  ""),
]


def build_funnel_query():
    unions = "\n    UNION ALL ".join(
        f"SELECT DATE(event_datetime) AS dt, user_pseudo_id, '{stage}' AS stage\n"
        f"    FROM pw_bq.{table}\n"
        f"    WHERE DATE(event_datetime) >= DATE '{DAU_DATE_FROM}' {extra}"
        for stage, table, extra in FUNNEL_STAGES)
    return f"""
    WITH e AS (
    {unions}
    )
    SELECT
        dt,
        COUNT(DISTINCT IF(stage = 'pv',          user_pseudo_id)) AS page_view_users,
        COUNT(DISTINCT IF(stage = 'plp',         user_pseudo_id)) AS plp_users,
        COUNT(DISTINCT IF(stage = 'pdp',         user_pseudo_id)) AS pdp_users,
        COUNT(DISTINCT IF(stage = 'atc',         user_pseudo_id)) AS atc_users,
        COUNT(DISTINCT IF(stage = 'buy_now',     user_pseudo_id)) AS buy_now_users,
        COUNT(DISTINCT IF(stage = 'place_order', user_pseudo_id)) AS place_order_users,
        COUNT(DISTINCT IF(stage = 'proceed_pay', user_pseudo_id)) AS proceed_pay_users,
        COUNT(DISTINCT IF(stage = 'txn_fail',    user_pseudo_id)) AS failed_txn_users,
        COUNT(DISTINCT IF(stage = 'txn_success', user_pseudo_id)) AS success_txn_users
    FROM e
    GROUP BY 1
    ORDER BY 1
    """


def build_funnel_period_query(date_from, date_to):
    """Distinct users per stage across a WHOLE window — the funnel's real totals.

    Summing the daily rows instead counts a visitor once per day they came back,
    which inflated the top of the funnel roughly 3x and pushed conversion down
    to a third of its true value. A funnel is a question about PEOPLE, so the
    user must be deduplicated across the period, and that cannot be recovered
    from daily counts after the fact — it needs its own query.

    Cheap enough (~25s over five months) to run per window and cache.
    """
    unions = "\n    UNION ALL ".join(
        f"SELECT user_pseudo_id, '{stage}' AS stage\n"
        f"    FROM pw_bq.{table}\n"
        f"    WHERE DATE(event_datetime) BETWEEN DATE '{date_from}' AND DATE '{date_to}' {extra}"
        for stage, table, extra in FUNNEL_STAGES)
    cols = ",\n        ".join(
        f"COUNT(DISTINCT IF(stage = '{stage}', user_pseudo_id)) AS {col}"
        for stage, col in (
            ("pv", "page_view_users"), ("plp", "plp_users"), ("pdp", "pdp_users"),
            ("atc", "atc_users"), ("buy_now", "buy_now_users"),
            ("place_order", "place_order_users"), ("proceed_pay", "proceed_pay_users"),
            ("txn_fail", "failed_txn_users"), ("txn_success", "success_txn_users")))
    return f"""
    WITH e AS (
    {unions}
    )
    SELECT
        {cols}
    FROM e
    """


def build_bundle_mapping_query():
    return f"""
    WITH filtered_products AS (
        SELECT id, title, price, status, type, organization_id, sku_code, product_material_type
        FROM {PV_TABLE}
        WHERE organization_id IN ({_org_list()})
          AND type <> 'SUPERBUNDLE'
    ),
    bundle_components AS (
        SELECT bundle_product_variant_id, component_product_variant_id, quantity
        FROM {BUNDLE_MAP_TABLE}
        WHERE deleted_at IS NULL
    ),
    bundle_child_mapping AS (
        -- bundle -> each component
        SELECT
            bc.bundle_product_variant_id           AS product_variant_id,
            bc.component_product_variant_id,
            comp.title                             AS title_component,
            bc.quantity                            AS quantity_bundle,
            (comp.price * bc.quantity)             AS component_mrp,
            SUM(comp.price * bc.quantity)
                OVER (PARTITION BY bc.bundle_product_variant_id) AS bundle_mrp,
            comp.status,
            comp.type                              AS product_type,
            comp.sku_code,
            comp.product_material_type
        FROM bundle_components bc
        JOIN filtered_products comp   ON bc.component_product_variant_id = comp.id
        JOIN filtered_products bundle ON bc.bundle_product_variant_id   = bundle.id

        UNION ALL

        -- simple product -> itself (qty 1, ratio 1)
        SELECT
            fp.id    AS product_variant_id,
            fp.id    AS component_product_variant_id,
            fp.title AS title_component,
            1        AS quantity_bundle,
            fp.price AS component_mrp,
            fp.price AS bundle_mrp,
            fp.status,
            fp.type  AS product_type,
            fp.sku_code,
            fp.product_material_type
        FROM filtered_products fp
        WHERE fp.type = 'SIMPLE'
    )
    SELECT
        product_variant_id,
        component_product_variant_id,
        title_component,
        quantity_bundle,
        -- NULL (not 0) when the bundle has no usable MRP: the caller coalesces a
        -- missing ratio to 1.0, i.e. the component keeps the line's full value.
        -- Returning 0.0 here would silently zero that revenue instead.
        CASE WHEN bundle_mrp IS NULL OR bundle_mrp = 0 THEN NULL
             ELSE CAST(component_mrp AS DOUBLE) / bundle_mrp END AS mrp_ratio,
        sku_code             AS component_sku_code,
        product_type         AS component_product_type,
        status               AS component_status,
        product_material_type AS component_product_material_type
    FROM bundle_child_mapping
    """


# ════════════════════════════════════════════════════════════
#  5) HELPERS
# ════════════════════════════════════════════════════════════
def log(msg):
    print(f"[DBM {datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')}Z] {msg}")


def sanitize(v):
    """Make a value JSON-safe and consistent with what the dashboard expects."""
    if v is None:
        return None
    if isinstance(v, float):
        return None if math.isnan(v) or math.isinf(v) else v
    if isinstance(v, Decimal):
        f = float(v)
        return None if math.isnan(f) or math.isinf(f) else f
    if isinstance(v, (datetime, date)):
        return v.isoformat()
    return v


def transform_row(row):
    row = {k: sanitize(v) for k, v in row.items()}
    row["order_status_group"] = order_status_group(row.get("final_order_status"))
    row["item_status_group"] = item_status_group(row.get("final_item_status"))
    return row


def write_data_file(rows, root, source_label, days_label):
    out_path = os.path.join(root, "src", "data.js")
    backup_path = os.path.join(root, "src", "data.backup.js")

    if os.path.exists(out_path):
        shutil.copyfile(out_path, backup_path)
        log("Backed up existing data.js -> data.backup.js")

    now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f') + "Z"
    meta = {
        "generatedAt": now,
        "rowCount": len(rows),
        "source": source_label,
        "engine": "trino",
        "daysFilter": days_label,
    }

    # null (not NaN) for missing values — valid JS *and* valid JSON.
    data_json = json.dumps(rows, ensure_ascii=False)
    meta_json = json.dumps(meta, ensure_ascii=False)

    content = "\n".join([
        f"// Auto-generated by DBM (Trino) — {now}",
        f"// Rows: {len(rows)} | Source: {source_label}",
        "// DO NOT EDIT MANUALLY",
        f"export const DATA = {data_json};",
        f"export const META = {meta_json};",
        "",
    ])

    with open(out_path, "w", encoding="utf-8") as f:
        f.write(content)

    kb = os.path.getsize(out_path) / 1024
    log(f"Written src/data.js ({kb:.1f} KB, {len(rows)} rows)")


# ════════════════════════════════════════════════════════════
#  6) MAIN
# ════════════════════════════════════════════════════════════
def main():
    parser = argparse.ArgumentParser(description="PW Dashboard — Trino data refresh")
    parser.add_argument("--days", type=int, default=0, help="only last N days (0 = all)")
    parser.add_argument("--dry-run", action="store_true", help="query only, do not write file")
    parser.add_argument("--verbose", action="store_true", help="print the SQL query")
    args = parser.parse_args()

    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    source_label = ORDERS_TABLE

    log(f"Starting — days={args.days or 'all'}, dryRun={args.dry_run}, engine=trino")

    sql = build_query(args.days)
    if args.verbose:
        log("Query:\n" + sql)
    log(f"Source: {ORDERS_TABLE}  window {DATE_FROM} .. {DATE_TO}")

    try:
        log("Connecting to Trino...")
        conn = trino_prod_conn()
        cur = conn.cursor()

        log("Running query...")
        t0 = time.time()
        cur.execute(sql)
        records = cur.fetchall()
        columns = [c[0] for c in cur.description]
        elapsed = time.time() - t0
        log(f"Query complete — {len(records)} rows in {elapsed:.2f}s")

        rows = [transform_row(dict(zip(columns, rec))) for rec in records]
        log(f"Transformed {len(rows)} rows (added status groups)")

        if args.dry_run:
            log("DRY RUN — skipping file write. Sample row:")
            print(json.dumps(rows[0] if rows else {}, indent=2, ensure_ascii=False))
        else:
            write_data_file(rows, root, source_label,
                            args.days if args.days else "all")
    except Exception as err:
        log(f"ERROR: {err}")
        if args.verbose:
            raise
        sys.exit(1)
    finally:
        try:
            conn.close()
        except Exception:
            pass

    log("DBM complete.")


if __name__ == "__main__":
    main()
