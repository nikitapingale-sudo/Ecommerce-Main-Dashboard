#!/usr/bin/env python3
# ============================================================
#  PW Orders — revenue targets, shared by the dashboard API and
#  the 9 AM daily mailer.
#  File: scripts/targets.py
#
#  This module is the ONE definition of
#    (a) which material types roll into which planning category, and
#    (b) how targets.csv is read.
#  Both daily_report.py and api.py import from here. They used to each
#  carry their own copy, which is exactly how an emailed figure and a
#  dashboard figure drift apart without anyone noticing.
# ============================================================

import io
import os
import csv as _csv

HERE = os.path.dirname(os.path.abspath(__file__))
TARGETS_FILE = os.path.join(HERE, "targets.csv")

# ── Target categories → the materialType values that roll into them ──────────
# "Publication books" is Authored + Non Authored together. Material types not
# listed here (Non-Ecommerce, Pi Devices, Goodies/Kit, Unknown) carry no target,
# so they are reported separately rather than silently inflating an achievement.
TARGET_MAP = [
    ("Publication books", {"Authored", "Non Authored"}),
    # The catalogue carries both "Modules" and "Module" (2,012 vs 374 SKUs).
    # dbm.canonical_material_type now folds the singular onto the plural before
    # anything reads it, so "Module" should never arrive here — it stays listed
    # as a belt-and-braces guard in case a future path bypasses that step.
    ("Modules",           {"Modules", "Module"}),
    ("Kids Books",        {"Kids/Primary Books"}),
    ("Experiment kit",    {"Experiment Kits"}),
    ("Merchandise",       {"PW Merchandise"}),
    ("Stationery",        {"PW Stationery"}),
]

# Every material type that carries a target, for splitting out the ones that don't.
TARGETED_TYPES = set().union(*(t for _, t in TARGET_MAP))

# Financial year the targets file covers: FY27 = Apr 2026 → Mar 2027.
FY_LABEL = "FY27"
FY_MONTHS = ["2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09",
             "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03"]


def load_targets():
    """{(category, 'YYYY-MM'): crores}. Missing file just means no targets."""
    if not os.path.exists(TARGETS_FILE):
        return {}
    out = {}
    # Lines starting with "/" are comments in this file.
    lines = [ln for ln in io.open(TARGETS_FILE, encoding="utf-8-sig")
             if not ln.lstrip().startswith("/")]
    for row in _csv.DictReader(lines):
        try:
            out[(row["category"].strip(), row["month"].strip())] = float(row["target_cr"])
        except (KeyError, ValueError, TypeError):
            continue
    return out


def category_for_type(material_type):
    """Planning category a material type rolls into, or None if it carries no target."""
    for cat, types in TARGET_MAP:
        if material_type in types:
            return cat
    return None
