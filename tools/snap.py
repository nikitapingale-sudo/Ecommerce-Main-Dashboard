"""Build the static CDN snapshots the dashboard's default view is served from.

Run from the `trial` directory (refresh-and-deploy.ps1 does this):

    python ../tools/snap.py

The snapshot is what makes the dashboard survive this laptop being off: Vercel
serves public/data/*.json from its CDN, so the default view keeps working
without the backend. Only custom filters go to the live API.

It must therefore be built with EXACTLY the app's default filters — the client
(isDefaultFilters in dataEngine.js) only uses the snapshot when the filters
match, so any drift means the snapshot is silently never served, or worse,
served for a window it does not actually cover.
"""
import datetime
import json
import os
import sys
import time
import urllib.parse
import urllib.request

EXC = ['Cancelled', 'cancelled', 'CANCELLED',
       'Refunded',
       'returned', 'Returned',
       'Shipped & Returned',
       'RETURN', 'Customer Return',
       'Return - Shopify',
       'RTO', 'RTO - Shopify',
       'Lost', 'lost',
       'rejected', 'Rejected',
       'unfulfillable', 'Unfulfillable', 'UNFULFILLABLE']
yesterday = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
FILTERS = {'dateFrom': '2026-04-01', 'dateTo': yesterday, 'lineStatusesExclude': EXC}

# A bundle missing one of these renders an empty card or a blank page rather
# than erroring, so it ships silently. On 10 Sep a build whose DAU query hung
# wrote a 12-key bundle with no `dau` / `funnel` and it went live unnoticed:
# the Overview traffic card and the entire funnel page were blank. Refusing to
# write is always better than overwriting a good snapshot with a broken one.
REQUIRED = {
    'summary.json': ['meta', 'metrics', 'by', 'date', 'hierarchy', 'options',
                     'sku', 'pendency', 'couponStats', 'movers',
                     'targetAchievement', 'dau', 'funnel'],
    'components.json': ['components'],
}

OUT = os.path.join('public', 'data')

# The PW Store Funnel Analysis page was hidden on 9 Oct 2026 and its data
# FROZEN by request: a normal refresh must not republish the funnel block.
# Instead the previously published block is carried forward verbatim, so the
# page keeps the last figures it had rather than going blank or drifting.
#
# The funnel is also the slowest thing in the whole refresh — the period query
# alone ran 310s one day and 571s another — so skipping it makes every routine
# refresh markedly quicker as a side effect.
#
# Set UPDATE_FUNNEL=1 to refresh it (refresh-and-deploy.ps1 -WithFunnel does).
UPDATE_FUNNEL = os.getenv('UPDATE_FUNNEL', '0') == '1'

# -- Offline filter bundles --------------------------------------------------
#  The default view survives this laptop being off because it is a static file
#  on the CDN. Until 7 Oct 2026 ANY filter went to the live API instead, so the
#  moment the host was off or off the VPN a filtered view died with "API 404".
#
#  So the filters people actually click are pre-built here as static files too:
#  one per channel and one per purchase level, on the default date window.
#  That is the overwhelming majority of real use (pick a channel, read it).
#  Anything else still needs the live API and falls back to the unfiltered
#  snapshot with a banner.
#
#  These are FULL bundles (every part, every dimension), like summary.json, so
#  one file serves every page rather than one file per page shape.
OFFLINE_DIR = os.path.join(OUT, 'f')


def offline_key(field, value):
    """Canonical lookup key. dataEngine.js builds the identical string."""
    return '%s=%s' % (field, value)


def slugify(value):
    return ''.join(c.lower() if c.isalnum() else '-' for c in str(value)).strip('-')[:60] or 'x'


def build_offline(fetch_bundle, fetch_components, channels, levels):
    """Write one static bundle per channel / purchase level, plus a manifest.

    Never fatal: on failure the dashboard simply falls back to the unfiltered
    snapshot for that filter, which is what it did before these existed.
    """
    os.makedirs(OFFLINE_DIR, exist_ok=True)
    manifest, written, skipped, total = {}, 0, 0, 0
    jobs = ([('channels', c) for c in channels] +
            [('purchaseLevels', l) for l in levels])
    for field, value in jobs:
        flt = dict(FILTERS)
        flt[field] = [value]
        try:
            raw = fetch_bundle(flt)
            b = json.loads(raw)
        except Exception as err:
            print('    %-22s SKIPPED (%s)' % (value, type(err).__name__)); skipped += 1; continue
        if not b.get('metrics') or not b.get('meta'):
            print('    %-22s SKIPPED (incomplete bundle)' % value); skipped += 1; continue
        stem = '%s-%s' % ('ch' if field == 'channels' else 'pl', slugify(value))
        fname = stem + '.json'
        with open(os.path.join(OFFLINE_DIR, fname), 'w', encoding='utf-8') as f:
            json.dump(b, f, ensure_ascii=False, separators=(',', ':'))
        entry = {'summary': fname}
        total += len(raw); written += 1
        # The Component-Level page has its OWN endpoint, so a summary bundle
        # does not answer it. Without this the page was the one place a filter
        # still died with an API error when the host was off.
        try:
            craw = fetch_components(flt)
            cb = json.loads(craw)
            if cb.get('components'):
                cname = stem + '-components.json'
                with open(os.path.join(OFFLINE_DIR, cname), 'w', encoding='utf-8') as f:
                    json.dump(cb, f, ensure_ascii=False, separators=(',', ':'))
                entry['components'] = cname
                total += len(craw)
        except Exception as err:
            print('    %-22s components SKIPPED (%s)' % (value, type(err).__name__))
        manifest[offline_key(field, value)] = entry
    with open(os.path.join(OFFLINE_DIR, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump({'builtAt': datetime.datetime.now().isoformat(timespec='seconds'),
                   'window': {'dateFrom': FILTERS['dateFrom'], 'dateTo': FILTERS['dateTo']},
                   'files': manifest}, f, ensure_ascii=False, separators=(',', ':'))
    print('    %d bundles, %.1f MB total, %d skipped' % (written, total / 1e6, skipped))
    return written, skipped




def funnel_problem(b):
    """Why this bundle's funnel is not publishable, or '' if it is fine.

    Presence of the `funnel` key is NOT enough. When the period-distinct query
    has not landed, the block falls back to SUMMING the daily rows, which
    counts a returning visitor once per day and drags end-to-end conversion
    from ~3.95% down to ~2.77%. That bundle looks complete — every key is
    there — so only checking keys published the wrong conversion rate on
    15 Sep. Check the basis, not the shape.
    """
    fn = b.get('funnel')
    if not fn:
        return 'funnel missing'
    if fn.get('periodPending'):
        return 'funnel still on the summed-daily fallback (periodPending)'
    cvr = (fn.get('rates') or {}).get('overallCvr')
    if not cvr:
        return 'funnel has no conversion rate'
    # The fallback basis lands near 2.8%, the real one near 3.9%. A floor well
    # below the true value but above any plausible fallback catches a silent
    # regression to summed-daily without pinning the number itself.
    if cvr < 3.0:
        return f'conversion {cvr}% looks like the summed-daily basis (expected ~3.9%)'
    return ''


def main():
    if not os.path.isdir(OUT):
        print(f'ERROR: {OUT} not found — run this from the `trial` directory.')
        return 1
    print('building snapshots for window 2026-04-01 ->', yesterday)
    bad = []
    for endpoint, fname in (('summary', 'summary.json'), ('components', 'components.json')):
        qs = urllib.parse.urlencode({'filters': json.dumps(FILTERS)})
        url = f'http://127.0.0.1:8000/api/v1/{endpoint}?{qs}'
        t0 = time.time()
        # The period query can still be in flight when the bundle is built; it
        # lands within a couple of minutes, so retry rather than give up.
        for attempt in range(1, 6):
            try:
                with urllib.request.urlopen(url, timeout=1800) as r:
                    raw = r.read()
            except Exception as err:
                print(f'  {fname:16s} FAILED: {type(err).__name__}: {err}')
                raw = None
                break
            if fname != 'summary.json' or not UPDATE_FUNNEL:
                break
            why = funnel_problem(json.loads(raw))
            if not why:
                break
            if attempt == 5:
                print(f'  {fname:16s} {why} — giving up after {attempt} attempts')
                break
            print(f'  {fname:16s} {why} — retrying in 45s ({attempt}/5)')
            time.sleep(45)
        if raw is None:
            bad.append((fname, ['<request failed>']))
            continue
        b = json.loads(raw)
        if fname == 'summary.json' and not UPDATE_FUNNEL:
            # Carry the last published funnel forward, so the frozen page keeps
            # working. If there is no previous snapshot (first ever build) the
            # fresh block is kept — better a funnel than none.
            try:
                with open(os.path.join(OUT, fname), encoding='utf-8') as f:
                    prev = (json.load(f) or {}).get('funnel')
                if prev:
                    b['funnel'] = prev
                    print('  %-16s funnel FROZEN (carried forward from the '
                          'previous snapshot)' % '')
            except Exception:
                pass
        missing = [k for k in REQUIRED.get(fname, []) if k not in b]
        if fname == 'summary.json' and UPDATE_FUNNEL:
            why = funnel_problem(b)
            if why:
                missing = missing + [why]
        day = (b.get('date') or {}).get('day') or []
        extra = f" | days {day[0]['date']}..{day[-1]['date']}" if day else ''
        status = 'OK' if not missing else f'INCOMPLETE missing={missing}'
        print(f'  {fname:16s} {time.time()-t0:6.1f}s  {len(raw)/1e6:.2f} MB  '
              f'keys={len(b)}{extra}  {status}')
        if missing:
            bad.append((fname, missing))
            continue
        with open(os.path.join(OUT, fname), 'w', encoding='utf-8') as f:
            json.dump(b, f, ensure_ascii=False, separators=(',', ':'))

    if bad:
        print('\nREFUSED TO WRITE — the previous snapshot is left in place:')
        for fname, missing in bad:
            print(f'  {fname}: {missing}')
        return 1
    # Offline filter bundles -- best effort, never blocks the main publish.
    try:
        with open(os.path.join(OUT, 'summary.json'), encoding='utf-8') as f:
            opts = (json.load(f).get('options') or {})
        channels = [c for c in (opts.get('channels') or []) if c]
        levels = [l for l in (opts.get('purchaseLevels') or []) if l]

        def fetch_bundle(flt):
            qs = urllib.parse.urlencode({'filters': json.dumps(flt)})
            with urllib.request.urlopen(
                    'http://127.0.0.1:8000/api/v1/summary?%s' % qs, timeout=1800) as r:
                return r.read()

        def fetch_components(flt):
            qs = urllib.parse.urlencode({'filters': json.dumps(flt)})
            with urllib.request.urlopen(
                    'http://127.0.0.1:8000/api/v1/components?%s' % qs, timeout=1800) as r:
                return r.read()

        print('  offline filter bundles (%d channels + %d levels)...'
              % (len(channels), len(levels)))
        build_offline(fetch_bundle, fetch_components, channels, levels)
    except Exception as err:
        print('  offline filter bundles SKIPPED (%s: %s)' % (type(err).__name__, err))


    print('\nall snapshots written and complete.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
