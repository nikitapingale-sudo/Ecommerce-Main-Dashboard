"""B2B orders sourced from a Google Sheet instead of Trino.

TEMPORARY, BY REQUEST (18 Sep 2026). While this is enabled, every B2B channel
(B2B_DC, B2B_BOS, B2B_EI, B2B_TI) is dropped from the Trino leg and replaced by
the invoice dump in the sheet. Set B2B_FROM_SHEET=0 to go back to the database —
nothing else has to change, which is the point: the switch is one env var.

TWO THINGS THE SHEET CANNOT DO, agreed with the requester before building:

  1. NO CHANNEL COLUMN. Nothing distinguishes DC / BOS / EI / TI, so every
     sheet row lands in ONE channel called 'B2B'. The four-way split does not
     exist while this is on.

  2. THE ORDER ID IS PARTLY BLANK. By request (19 Sep 2026) the order number
     is the sheet's `Uniware Invoice Number`, not `Invoice Number`. That
     column is empty or literally '-No Value-' on 6,611 of 15,562 rows
     (42.5%), carrying Rs 129.15 L of revenue — 2.8% of the B2B total — so
     those rows FALL BACK to `Invoice Number` rather than being dropped or
     lumped into one blank order. See _order_id().

THE SKU COMES FROM COLUMN R, not column G (by request, 21 Sep 2026). Column G
('SKU') is the raw entry and is damaged on 107 rows: trailing hyphens, UUIDs cut
a character short, and a few cells holding a quoted product title instead of a
code. Column R ('Helper (SKU Code)') is the cleaned version of the same
value — 955 raw codes resolve to 939 real ones. Using R is what lets those rows
match the product catalogue and the bundle map at all. R is populated on every
row today; _sku() still falls back to G if one ever comes through empty, since a
blank SKU is worse than a dirty one.

Bundles: PMT = 'BUNDLE' rows are exploded into their components via the same
bundle map the rest of the dashboard uses, so a bundle sold to a B2B customer
counts towards the same product types as one sold retail.
"""
import csv
import datetime as dt
import gzip
import io
import os
import re
import threading
import time
import urllib.parse
import urllib.request

import dbm

# ── Source ───────────────────────────────────────────────────────────────────
SHEET_ID = os.getenv("B2B_SHEET_ID", "1gFItm-UNUDCdqLru7LtbbY1UliLp26ewXNwylDBEVSQ")
SHEET_TAB = os.getenv("B2B_SHEET_TAB", "SKU level Invoices")
# gviz export: works on any sheet shared as "anyone with the link can view", so
# the backend needs no Google credentials. The laptop has no service account and
# getting one provisioned would have blocked this for days.
SHEET_URL = (
    "https://docs.google.com/spreadsheets/d/%s/gviz/tq?tqx=out:csv&sheet=%s"
    % (SHEET_ID, urllib.parse.quote(SHEET_TAB))
)

ENABLED = os.getenv("B2B_FROM_SHEET", "1") != "0"

# Where the invoice dump is read from (17 Nov 2026, by request): the data
# team's query reads B2B from Trino's copy of this same sheet, so the dashboard
# does too. 'sheet' goes back to the gviz CSV. Both carry the same columns;
# every transform below is unchanged.
SOURCE = os.getenv("B2B_SOURCE", "trino").strip().lower()
# 21 Nov 2026, per the data team's updated query: the renamed Zoho sales table.
# Same rows and amounts as the old silver_zoho_b2b_26_27 (checked month by
# month). It has no plain customer_name column, only customer_id and
# unmasked_customer_name, so the customer id fills "Customer Name". That keeps
# the real name out of the data (report F-04).
TRINO_TABLE = "cdp.icesheet.silver_b2b_zoho_sales"
# Trino column -> the sheet header the transform reads.
_TRINO_COLUMNS = {
    "customer_id": "Customer Name",
    "datetime_of_invoice_date": "Datetime of Invoice Date",
    "invoice_number": "Invoice Number",
    "uniware_invoice_number": "Uniware Invoice Number",
    "invoice_status": "Invoice Status",
    "sku": "SKU",
    "item_name": "Item Name",
    "quantity": "Quantity",
    "total_fcy": "Total (FCY)",
    "total_amount": "Total Amount",
    "pmt": "PMT",
    "category": "Category",
    "sub_category": "Sub Category",
    "sub_sub_category": "Sub Sub Category",
    "helper_sku_code": "Helper (SKU Code)",
}


def _read_trino():
    """The invoice dump from Trino, as sheet-shaped dicts (all values str)."""
    cols = list(_TRINO_COLUMNS)
    cur = dbm.trino_prod_conn().cursor()
    cur.execute("SELECT %s FROM %s WHERE helper_sku_code IS NOT NULL"
                % (", ".join(cols), TRINO_TABLE))
    out = []
    for rec in cur.fetchall():
        out.append({_TRINO_COLUMNS[c]: ("" if v is None else str(v))
                    for c, v in zip(cols, rec)})
    return out
# Only a floor for ad-hoc callers; apply_to() forces a fresh read on every
# dataset load, which is what actually governs how current the sheet is.
CACHE_TTL = int(os.getenv("B2B_SHEET_TTL", "10800"))   # 3h

# The single channel every sheet row is attributed to — see note 1 above.
SHEET_CHANNEL = "B2B"

_lock = threading.Lock()
_cache = {"rows": None, "exp": 0, "stats": {}}

# ── Truncated-read guard ─────────────────────────────────────────────────────
# On 24 Sep 2026 the 10:51 read returned 215 of 15,562 rows — the sheet is
# rewritten daily and gviz happily serves a half-written file with HTTP 200 and
# a valid header row. Nothing downstream could tell: 26,288 database B2B rows
# were replaced by 352 sheet lines, Rs 46.6 Cr vanished from the board, and it
# published. A short read is now treated exactly like a failed one — the
# database's B2B rows are kept instead.
#
# The bar is a fraction of the most rows ever seen, remembered on disk so a
# restart cannot reset it to zero and wave the next bad read through.
MIN_ROWS = int(os.getenv("B2B_SHEET_MIN_ROWS", "1000"))
MIN_SHARE = float(os.getenv("B2B_SHEET_MIN_SHARE", "0.60"))
_HWM_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                         ".b2b_sheet_hwm")


def _hwm(seen=None):
    """Most sheet rows ever read. Pass `seen` to record a new reading."""
    try:
        with open(_HWM_PATH) as fh:
            cur = int((fh.read() or "0").strip() or 0)
    except Exception:
        cur = 0
    if seen is not None and seen > cur:
        try:
            with open(_HWM_PATH, "w") as fh:
                fh.write(str(seen))
            cur = seen
        except Exception:
            pass
    return cur


_SNAP_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                          ".b2b_sheet_last_good.csv.gz")


def _snapshot_save(text):
    """Remember the last full copy of the sheet, so a bad read has somewhere
    to fall back to that is still the SHEET and not the database."""
    try:
        tmp = _SNAP_PATH + ".tmp"
        with gzip.open(tmp, "wt", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp, _SNAP_PATH)       # atomic: never a half-written cache
    except Exception as err:
        dbm.log("B2B sheet: could not save the last-good copy (%s)"
                % type(err).__name__)


def _snapshot_load():
    try:
        with gzip.open(_SNAP_PATH, "rt", encoding="utf-8") as fh:
            return fh.read()
    except Exception:
        return None


def _snapshot_age():
    try:
        return time.time() - os.path.getmtime(_SNAP_PATH)
    except Exception:
        return None


def _looks_truncated(n):
    """(is_bad, why) — is this read too short to be a real copy of the sheet?"""
    if n < MIN_ROWS:
        return True, "%s rows is below the %s-row floor" % (
            format(n, ","), format(MIN_ROWS, ","))
    high = _hwm()
    if high and n < high * MIN_SHARE:
        return True, "%s rows is %.0f%% of the %s ever seen (floor %.0f%%)" % (
            format(n, ","), 100.0 * n / high, format(high, ","), 100 * MIN_SHARE)
    return False, ""


def _num(v):
    """'5,702.40' -> 5702.4 ; '' -> 0.0. The sheet is formatted for humans."""
    if v is None:
        return 0.0
    s = str(v).strip().replace(",", "").replace("₹", "")
    if not s or s in ("-", "#N/A", "NULL"):
        return 0.0
    try:
        return float(s)
    except ValueError:
        return 0.0


_DATE_FORMATS = ("%d-%b-%Y", "%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y",
                 "%d-%m-%Y", "%d %b %Y", "%b %d, %Y")


def _date(v):
    """Parse the invoice date, or None. None means the row is dropped."""
    s = (v or "").strip()
    if not s:
        return None
    # gviz sometimes hands back Date(2026,8,25) for real date cells.
    m = re.match(r"^Date\((\d+),(\d+),(\d+)", s)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)) + 1, int(m.group(3))
        try:
            return dt.date(y, mo, d).isoformat()
        except ValueError:
            return None
    s = s.split(" ")[0] if " " in s and ":" in s else s
    for f in _DATE_FORMATS:
        try:
            return dt.datetime.strptime(s, f).date().isoformat()
        except ValueError:
            continue
    return None


# Placeholders the sheet uses for "no Uniware invoice was raised". '-No Value-'
# is what the source system writes; the rest are the usual spreadsheet debris.
_BLANK_IDS = {"", "-no value-", "-novalue-", "#n/a", "n/a", "na", "null", "-"}


def _order_id(s):
    """(order_number, used_fallback) — Uniware number, else Invoice Number.

    `Uniware Invoice Number` is the requested identifier, but it is absent on
    42.5% of rows. Falling back to `Invoice Number` keeps every line attached
    to a real order: without it those 6,611 rows would either vanish from the
    order count or collapse into a single phantom order worth Rs 129 L.

    Note the two columns disagree in one direction only: no Invoice Number maps
    to two Uniware numbers, but 46 Uniware numbers cover more than one Invoice
    Number — those genuinely are one order invoiced in parts, which is why the
    distinct order count drops from 1,623 to 1,577 under this scheme.
    """
    uni = (s.get("Uniware Invoice Number") or "").strip()
    if uni.lower() not in _BLANK_IDS:
        return uni, False
    return (s.get("Invoice Number") or "").strip(), True


def _sku(s):
    """(sku_code, used_fallback) — column R, falling back to column G."""
    code = (s.get("Helper (SKU Code)") or "").strip()
    if code and code.lower() not in _BLANK_IDS:
        return code, False
    return (s.get("SKU") or "").strip(), True


# Invoice payment state is NOT an order status, so it is mapped conservatively:
# everything is a live, delivered sale unless the sheet says otherwise. Nothing
# here is cancelled or returned, because the dump carries no such state — which
# also means B2B contributes nothing to the RTO/Return/refund figures while
# this source is in use.
_STATUS = {
    "closed": "Delivered",
    "paid": "Delivered",
    "partiallypaid": "Delivered",
    "open": "Delivered",
    "overdue": "Delivered",
}


def _read_sheet():
    """The invoice dump from the sheet. Returns (rows, stale-note)."""
    # If the copy that comes back is short, use the last full one we saved
    # instead. B2B must come from this dump and nothing else, so falling back
    # to the database is not an option — it would put B2B_BOS, B2B_TI and the
    # rest of the raw channel names back on the dashboard, which is exactly
    # what happened at 14:55 on 24 Sep.
    text, src, stale = None, None, ""
    try:
        req = urllib.request.Request(SHEET_URL,
                                     headers={"User-Agent": "pw-dashboard/1.0"})
        with urllib.request.urlopen(req, timeout=180) as r:
            text = r.read().decode("utf-8-sig", errors="replace")
        src = list(csv.DictReader(io.StringIO(text)))
        bad, why = _looks_truncated(len(src))
        if bad:
            stale = "read was truncated (%s)" % why
            src = None
    except Exception as err:
        stale = "read FAILED (%s: %s)" % (type(err).__name__, err)

    if src is None:
        saved = _snapshot_load()
        if saved is None:
            raise RuntimeError("B2B sheet %s and there is no saved copy to fall "
                               "back to" % stale)
        src = list(csv.DictReader(io.StringIO(saved)))
        age = _snapshot_age()
        dbm.log("B2B sheet: %s — using the last good copy instead (%s rows%s). "
                "B2B still comes from the sheet; the database's B2B rows stay out."
                % (stale, format(len(src), ","),
                   "" if age is None else ", %.1fh old" % (age / 3600.0)))
    else:
        _snapshot_save(text)
        _hwm(len(src))
    return src, stale


def fetch(force=False):
    """Rows in the dataset's own shape, ready to append to the Trino rows."""
    with _lock:
        if not force and _cache["rows"] is not None and _cache["exp"] > time.time():
            return _cache["rows"], _cache["stats"]

    t0 = time.time()
    csv.field_size_limit(10_000_000)

    src, stale = None, ""
    if SOURCE == "trino":
        try:
            src = _read_trino()
            bad, why = _looks_truncated(len(src))
            if bad:
                dbm.log("B2B: Trino read was short (%s) — reading the sheet instead" % why)
                src = None
        except Exception as err:
            dbm.log("B2B: Trino read FAILED (%s: %s) — reading the sheet instead"
                    % (type(err).__name__, err))
    if src is None:
        src, stale = _read_sheet()

    pmap = _pm_map({_sku(s)[0] for s in src})
    rows, stats = [], {
        "sheet_rows": len(src), "undated": 0, "bundle_rows": 0,
        "catalogued": 0, "kept": 0, "no_uniware": 0,
        "sku_fallback": 0, "stale": stale,
    }

    # On 17 Nov 2026 the sheet's "Total Amount" column came back holding the
    # Quantity on every row (B2B revenue fell to Rs 0.44 L for November) while
    # "Total (FCY)" still carried the rupee amount. When Total Amount is the
    # quantity on nearly every priced row, the column is broken: read FCY.
    priced = [s for s in src if _num(s.get("Quantity"))]
    amount_is_qty = bool(priced) and sum(
        _num(s.get("Total Amount")) == _num(s.get("Quantity")) for s in priced
    ) >= 0.95 * len(priced)
    if amount_is_qty:
        dbm.log("B2B sheet: 'Total Amount' equals 'Quantity' on %s of %s rows — "
                "the column is broken; reading revenue from 'Total (FCY)'"
                % (format(len(priced), ","), format(len(src), ",")))
    stats["amount_from_fcy"] = amount_is_qty

    for s in src:
        d = _date(s.get("Datetime of Invoice Date"))
        if d is None:
            stats["undated"] += 1
            continue                      # see note 2 — never invent a date
        inv = (s.get("Invoice Number") or "").strip()
        order_no, fell_back = _order_id(s)
        if fell_back:
            stats["no_uniware"] += 1
        sku, sku_fallback = _sku(s)
        if sku_fallback:
            stats["sku_fallback"] += 1
        qty = _num(s.get("Quantity"))
        # Revenue is Total Amount (back from Total (FCY) by request, 23 Nov
        # 2026). FCY is used only if Total Amount is broken (see above) or blank.
        if amount_is_qty:
            rev = _num(s.get("Total (FCY)"))
        else:
            rev = _num(s.get("Total Amount")) or _num(s.get("Total (FCY)"))
        pmt = (s.get("PMT") or "").strip()
        status = _STATUS.get((s.get("Invoice Status") or "").strip().lower(), "Delivered")

        base = {
            "order_date": d,
            "final_delivery_date": d,
            "refunded_date": "",
            # The LINE key stays on Invoice Number. It has to: 46 Uniware
            # numbers span several invoices, so keying lines on the order
            # number would make two real lines collide and lose one of them.
            "unique_id": "%s|%s" % (inv, sku),
            "vco_external_order_number": order_no,
            "final_order_status": status,
            "line_status": status,
            "final_item_status": status,
            "vco_customer_name": (s.get("Customer Name") or "").strip() or "Unknown",
            "vco_channel_name": SHEET_CHANNEL,
            "purchase_level": "B2B",
            "order_category": "b2b",
            "payment_sources": "Prepaid",
            "oms": "Sheet",
            "order_type": "B2B Invoice",
            "warehouse": "Unknown",
            "state": "Unknown",
            "city": "Unknown",
            "delivery_partner": "Unknown",
            "coupon_code": "",
            "vco_brand": "PW",
            "finance_exam_category": "Ecommerce",
            "order_class": "B2B",
            "has_cancelled_date": 0,
            "has_refunded_date": 0,
            "delivery_charge": 0.0,
            "mrp": 0.0,
            "vco_mrp": 0.0,
            "vco_unit_price": (rev / qty) if qty else 0.0,
            "total_amount": rev,
            "source": "B2B_SHEET",
        }

        if pmt.upper() == "BUNDLE":
            stats["bundle_rows"] += 1

        # NOT exploded here. A 1P or 3P bundle stays one row carrying the
        # BUNDLE's variant id, and the Component-Level page splits it at query
        # time via the bundle map (api._components_block). B2B used to be
        # pre-split into component rows instead, which put it at a different
        # grain from every other channel: the SKU page listed components for
        # B2B and bundles for everyone else, and 15,910 sheet rows became
        # 28,350 lines. Leaving the bundle whole lets the SAME machinery break
        # it down, so B2B is broken out exactly like 1P and 3P.
        pm = pmap.get(sku) or {}
        if pm:
            stats["catalogued"] += 1
        item = (s.get("Item Name") or "").strip()

        def pick(key, fallback):
            v = pm.get(key) or ""
            return v or (fallback or "").strip() or "Unknown"

        r = dict(base)
        r.update({
            "product_variant_id": sku,
            "product_variant_name": pick("variant_name", item),
            "product_name": pick("product_name", item),
            "vco_sku_code": pm.get("sku_code") or sku,
            "parent_name": pick("parent_name", s.get("Category")),
            "sub_cat_name": pick("sub_cat_name", s.get("Sub Category")),
            "sub_sub_cat_name": pick("sub_sub_cat_name", s.get("Sub Sub Category")),
            # Left Unknown on purpose. Dataset.attach_material_type() overwrites
            # material_type for EVERY row from the catalogue keyed on
            # product_variant_id — bundles included, via the inheritance in
            # api._effective_material_map(). Setting it from the sheet's PMT
            # here would be discarded seconds later, and reading PMT made 107
            # rows say '#N/A'.
            "material_type": "Unknown",
            "qty": qty,
            "final_revenue": rev,
        })
        rows.append(r)

    stats["kept"] = len(rows)
    stats["seconds"] = round(time.time() - t0, 1)
    with _lock:
        _cache["rows"], _cache["stats"] = rows, stats
        _cache["exp"] = time.time() + CACHE_TTL
    return rows, stats


_pm_cache = {"map": None, "exp": 0, "ids": None}


def _pm_map(ids):
    """variant_id -> catalogue attributes, from the table 1P and 3P join.

    B2B used to take its product hierarchy from the sheet's own Category /
    Sub Category / Sub Sub Category columns while 1P and 3P took theirs from
    gold_dbt_pwstore_product_mapping. Same catalogue, two sources, so the same
    product could sit under different parents depending on the channel — and
    651 sheet rows (Rs 91.18 L) carried a literal '#N/A' category the database
    classified perfectly well.

    Column R is a product_variant_id, and all 939 of them resolve here, so the
    sheet's own columns are now only a fallback for a variant the catalogue
    has never heard of.
    """
    ids = sorted(i for i in ids if i)
    if (_pm_cache["map"] is not None and _pm_cache["exp"] > time.time()
            and _pm_cache["ids"] == len(ids)):
        return _pm_cache["map"]
    out = {}
    if ids:
        try:
            conn = dbm.trino_prod_conn()
            try:
                cur = conn.cursor()
                in_list = ", ".join("'%s'" % i.replace("'", "''") for i in ids)
                cur.execute("""
                    SELECT CAST(product_variant_id  AS varchar),
                           CAST(sku_code            AS varchar),
                           CAST(product_name        AS varchar),
                           CAST(product_variant_name AS varchar),
                           CAST(parent_name         AS varchar),
                           CAST(sub_cat_name        AS varchar),
                           CAST(sub_sub_cat_name    AS varchar)
                    FROM %s
                    WHERE product_variant_id IN (%s)
                """ % (dbm.PM_TABLE, in_list))
                for rec in cur.fetchall():
                    vid = (rec[0] or "").strip()
                    if vid and vid not in out:   # one row per variant is enough
                        out[vid] = {
                            "sku_code": (rec[1] or "").strip(),
                            "product_name": (rec[2] or "").strip(),
                            "variant_name": (rec[3] or "").strip(),
                            "parent_name": (rec[4] or "").strip(),
                            "sub_cat_name": (rec[5] or "").strip(),
                            "sub_sub_cat_name": (rec[6] or "").strip(),
                        }
            finally:
                try:
                    conn.close()
                except Exception:
                    pass
        except Exception as err:
            # Fail soft to the sheet's own columns rather than losing the rows.
            dbm.log("B2B sheet: product catalogue unavailable (%s) — falling "
                    "back to the sheet's own Category columns"
                    % type(err).__name__)
    # NEVER cache an empty result. Caching one meant a single failed catalogue
    # query poisoned the next 3 hours of loads: the empty map was returned
    # without re-querying and without logging, so every B2B row silently fell
    # back to the sheet's own Category column and '#N/A' reappeared on the
    # board (Rs 0.21 Cr of it on 30 Sep) with nothing in the log to say why.
    if out:
        _pm_cache.update({"map": out, "exp": time.time() + CACHE_TTL,
                          "ids": len(ids)})
    else:
        _pm_cache.update({"map": None, "exp": 0, "ids": None})
        dbm.log("B2B sheet: product catalogue returned NOTHING for %s variant "
                "ids — B2B will fall back to the sheet's own Category columns "
                "(expect '#N/A' to reappear) until the next load succeeds"
                % format(len(ids), ","))
    return out


def apply_to(rows):
    """Drop Trino's B2B rows and append the sheet's. Returns (rows, note)."""
    if not ENABLED:
        return rows, ""
    try:
        # force=True on purpose. The sheet had its own 3h cache and the dataset
        # has its own 3h TTL — two independent timers that drift, so a dataset
        # rebuilt just before the sheet cache expired would serve sheet data up
        # to ~6h old. A dataset load IS the 3-hourly event, so re-read the sheet
        # every time one happens: freshness of the two can then never disagree.
        # Costs ~3-7s against a ~6min dataset load.
        sheet_rows, st = fetch(force=True)
    except Exception as err:
        # Only reachable when the sheet is unreadable AND no saved copy exists,
        # i.e. a first run that never saw a good read. Zero B2B would be worse
        # than raw channel names, so the database's rows stay this once — and
        # the log says so loudly, because the board will show B2B_BOS et al.
        dbm.log("B2B sheet: UNUSABLE and no saved copy (%s: %s) — falling back "
                "to the database's B2B rows, so raw channel names (B2B_BOS, "
                "B2B_TI, ...) WILL appear until a good read lands"
                % (type(err).__name__, err))
        return rows, ""

    b2b = set(dbm.B2B_CHANNELS)
    kept = [r for r in rows if str(r.get("vco_channel_name") or "") not in b2b]
    dropped = len(rows) - len(kept)
    note = ("B2B from " + ("TRINO" if SOURCE == "trino" else "SHEET") + ": %s source rows -> %s usable (%s dropped for no date, "
            "%s bundle rows left whole for the component breakdown, "
            "%s matched the product catalogue, %s rows fell back to Invoice Number "
            "for want of a Uniware one, %s fell back to column G for the SKU); "
            "replaced %s database B2B rows in %ss"
            % (format(st["sheet_rows"], ","), format(st["kept"], ","),
               format(st["undated"], ","), format(st["bundle_rows"], ","),
               format(st.get("catalogued", 0), ","), format(st.get("no_uniware", 0), ","),
               format(st.get("sku_fallback", 0), ","),
               format(dropped, ","), st.get("seconds")))
    if st.get("stale"):
        note += " [LAST-GOOD COPY: %s]" % st["stale"]
    dbm.log(note)
    return kept + sheet_rows, note
