"""SKUs mapped to each finance exam category, for the Batches Info page.

Two Google Sheets, both read through the gviz CSV export (works on a sheet
shared as "anyone with the link can view", so no Google credentials are needed
- same approach as b2b_sheet.py):

  Publication Marker Mapping   one row per SKU (product variant): its
                               publication marker and a business Category
  Component Inventory          current stock per SKU: column C = SKU (product
                               variant id), column E = Total Physical Stock

The mapping sheet's Category is NOT spelled like the batch master's
financeexamcategory ("UPSC" vs "UPSC Online", "State PSC" vs seven
"State PSC ... Online" categories), so CATEGORY_TO_FINCATS below is the
crosswalk. A sheet category with no entry there, and a finance category nothing
points at, simply shows no SKUs - never a guess.

Sales per SKU come from the orders dataset at COMPONENT level (bundles split
into their components), by order date; that part is done by the caller
(api.component_summary) and handed to build().

Fail-soft throughout: a sheet that cannot be read keeps its last good copy, and
with no copy at all the page just shows no SKU data.
"""
import csv
import io
import os
import threading
import time
import urllib.parse
import urllib.request

import dbm

MAPPING_SHEET_ID = os.getenv("SKU_MAPPING_SHEET_ID", "1WW_SdC-RyqPcb1Msq1QAbDpH9jdTpDQiSOb0wz9TNKk")
MAPPING_TAB = os.getenv("SKU_MAPPING_TAB", "Publication Marker Mapping")
INVENTORY_SHEET_ID = os.getenv("SKU_INVENTORY_SHEET_ID", "1N414Z4RmGoM6uxpogS7FCUcc1rcN2OBV_qQaNdtTzmw")
INVENTORY_TAB = os.getenv("SKU_INVENTORY_TAB", "Component Inventory")

TTL_SECONDS = 3600
RETRY_SECONDS = 300

# The dashboard's default view hides cancelled / refunded / returned lines.
# MIRRORS DEFAULT_LINE_STATUS_EXCLUDE in src/utils/dataEngine.js, so a SKU's
# figures here equal the Component Level Summary page at its default filters.
LINE_STATUS_EXCLUDE = [
    "Cancelled", "cancelled", "CANCELLED", "Refunded", "returned", "Returned",
    "Shipped & Returned", "RETURN", "Customer Return", "Return - Shopify",
    "RTO", "RTO - Shopify", "Lost", "lost", "rejected", "Rejected",
    "unfulfillable", "Unfulfillable", "UNFULFILLABLE",
]

# Mapping-sheet Category -> finance exam categories on the Batches page.
CATEGORY_TO_FINCATS = {
    "UPSC": ["UPSC Online"],
    "State PSC": ["State PSC UPPSC Online", "State PSC BPSC Online", "State PSC MPSC Online",
                  "State PSC MPPSC Online", "State PSC OPSC Online", "State PSC RPSC Online",
                  "State PSC WBPSC Online"],
    "CBSE": ["CBSE Board"],
    "NEET": ["NEET"],
    "JEE": ["JEE"],
    "CUET": ["CUET Science", "CUET Arts", "CUET Commerce", "CUET PG"],
    "SSC": ["SSC"],
    "State Board": ["UP State Board", "Bihar State Board", "MP State Board",
                    "Rajasthan State Board", "J&K State Board", "Jharkhand State Board"],
    "CA": ["CA Inter & Fond Online", "CA Final", "CA Final Online"],
    "Railway": ["Railways"],
    "Defence": ["Defence Online"],
    "GATE": ["GATE"],
    "UGC NET": ["UGC NET"],
    "Banking": ["Banking"],
    "CSIR-NET": ["CSIR NET"],
    "Teaching": ["Teaching"],
    "MBA": ["MBA"],
    "CLAT": ["CLAT Online"],
    "Pharma": ["Pharma"],
    "CSEET": ["CS Online"],
    "Nursing": ["Nursing"],
    "CFA": ["CFA"],
    "Judiciary": ["Judiciary"],
}
# Spelling variants seen in the sheet.
_CATEGORY_ALIASES = {"CSIR - NET": "CSIR-NET"}

_state = {"data": None, "exp": 0, "loaded_at": None}
_lock = threading.Lock()


def _fetch(sheet_id, tab):
    url = ("https://docs.google.com/spreadsheets/d/%s/gviz/tq?tqx=out:csv&sheet=%s"
           % (sheet_id, urllib.parse.quote(tab)))
    req = urllib.request.Request(url, headers={"User-Agent": "pw-dashboard/1.0"})
    with urllib.request.urlopen(req, timeout=120) as r:
        ctype = r.headers.get("Content-Type", "")
        text = r.read().decode("utf-8-sig", errors="replace")
    # A sheet that is not link-shared answers with an HTML sign-in page.
    if "csv" not in ctype.lower() or text.lstrip().startswith("<"):
        raise RuntimeError("sheet is not shared as 'anyone with the link can view'")
    return list(csv.reader(io.StringIO(text)))


def _col(header, name, default):
    want = name.strip().lower()
    for i, h in enumerate(header):
        if h.strip().lower() == want:
            return i
    return default


def _num(v):
    s = str(v or "").replace(",", "").strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _load_mapping():
    rows = _fetch(MAPPING_SHEET_ID, MAPPING_TAB)
    if len(rows) < 2:
        raise RuntimeError("mapping tab is empty")
    h = rows[0]
    # "Category" appears twice in the tab; the business mapping is the FIRST
    # (column B), next to Publication Marker. _col returns the first match.
    i_mark, i_cat = _col(h, "Publication Marker", 0), _col(h, "Category", 1)
    i_name, i_id, i_code = (_col(h, "Product Variant Name", 4), _col(h, "Product Variant ID", 5),
                            _col(h, "SKU Code", 6))
    out, seen = {}, set()
    width = max(i_mark, i_cat, i_name, i_id, i_code)
    for r in rows[1:]:
        if len(r) <= width:
            continue
        vid = r[i_id].strip()
        cat = r[i_cat].strip()
        cat = _CATEGORY_ALIASES.get(cat, cat)
        if not vid or not cat or vid in seen:
            continue
        seen.add(vid)
        out.setdefault(cat, []).append(
            {"id": vid, "name": r[i_name].strip(), "code": r[i_code].strip(), "marker": r[i_mark].strip()})
    if not out:
        raise RuntimeError("mapping tab has no usable rows")
    return out


def _load_inventory():
    rows = _fetch(INVENTORY_SHEET_ID, INVENTORY_TAB)
    # The tab has banner rows above its header; find the header by its labels
    # and fall back to the stated columns (C = SKU, E = Total Physical Stock).
    i_sku, i_stock, start = 2, 4, 0
    for n, r in enumerate(rows[:10]):
        low = [c.strip().lower() for c in r]
        if "sku" in low and "total physical stock" in low:
            i_sku, i_stock, start = low.index("sku"), low.index("total physical stock"), n + 1
            break
    stock = {}
    for r in rows[start:]:
        if len(r) <= max(i_sku, i_stock):
            continue
        sku, val = r[i_sku].strip(), _num(r[i_stock])
        # The tab lists some SKUs twice with the same stock; keep the first so
        # stock is never double counted.
        if sku and val is not None and sku not in stock:
            stock[sku] = val
    if not stock:
        raise RuntimeError("inventory tab has no usable rows")
    return stock


def get():
    """{'mapping': {sheetCategory: [sku...]}, 'stock': {variantId: qty}} or None."""
    with _lock:
        if _state["data"] is not None and _state["exp"] > time.time():
            return _state["data"]
        prev = _state["data"] or {}
        data, ok = dict(prev), True
        for key, loader in (("mapping", _load_mapping), ("stock", _load_inventory)):
            try:
                data[key] = loader()
            except Exception as err:
                ok = False
                dbm.log(f"Batch SKUs: {key} sheet read FAILED ({type(err).__name__}: {err})"
                        + (" - keeping the last good copy" if key in prev else ""))
        if "mapping" not in data:
            _state.update(exp=time.time() + RETRY_SECONDS)
            return None
        data.setdefault("stock", {})
        _state.update(data=data, exp=time.time() + (TTL_SECONDS if ok else RETRY_SECONDS),
                      loaded_at=time.strftime("%Y-%m-%dT%H:%M:%S"))
        if ok:
            dbm.log(f"Batch SKUs: {sum(len(v) for v in data['mapping'].values()):,} mapped SKUs in "
                    f"{len(data['mapping'])} categories, stock for {len(data['stock']):,} SKUs")
        return data


def build(component_rows, date_from, date_to):
    """The `skus` block of the /batches response.

    cats     {sheetCategory: [[name, skuCode, variantId, marker, qty, revenue, stock], ...]}
             stock is None when the SKU is not on the inventory sheet (unknown,
             which is different from zero).
    finCats  {financeCategory: [sheetCategory, ...]}
    """
    data = get()
    if not data:
        return {"available": False}
    sales = {str(r["component_product_variant_id"]): (r["qty_component"], r["sales_component"])
             for r in component_rows}
    stock = data["stock"]
    cats = {}
    for cat, skus in data["mapping"].items():
        rows = []
        for s in skus:
            q, rev = sales.get(s["id"], (0, 0))
            st = stock.get(s["id"])
            rows.append([s["name"], s["code"], s["id"], s["marker"], round(float(q or 0), 2),
                         round(float(rev or 0), 2), None if st is None else round(st, 2)])
        rows.sort(key=lambda r: -r[5])
        cats[cat] = rows
    fin = {}
    for cat, fcs in CATEGORY_TO_FINCATS.items():
        if cat in cats:
            for fc in fcs:
                fin.setdefault(fc, []).append(cat)
    return {"available": True, "cats": cats, "finCats": fin,
            "dateFrom": date_from, "dateTo": date_to, "loadedAt": _state["loaded_at"],
            "unmappedCategories": sorted(c for c in cats if c not in CATEGORY_TO_FINCATS)}
