"""Static snapshot for the Batches Info page (public/data/batches.json).

Run from the `trial` directory, after snap.py. FAIL-SOFT by design: if the
batches source is down, the previous snapshot stays and the refresh carries
on — the orders dashboard must never be held back by this page.

The snapshot is the page's unfiltered view (1 Apr -> yesterday). The page uses
it only when the live API cannot be reached.
"""
import json
import os
import sys
import urllib.request

OUT = os.path.join('public', 'data', 'batches.json')
URL = 'http://127.0.0.1:8000/api/v1/batches'


def main():
    try:
        with urllib.request.urlopen(URL, timeout=600) as r:
            data = json.loads(r.read().decode('utf-8'))
    except Exception as err:
        print(f'batches.json  SKIPPED ({type(err).__name__}) - previous snapshot kept')
        return 0
    k = data.get('kpis') or {}
    if not data.get('batches') or not k.get('enrollments'):
        print('batches.json  SKIPPED (empty response) - previous snapshot kept')
        return 0
    tmp = OUT + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, OUT)
    m = data.get('meta') or {}
    print(f"batches.json  {os.path.getsize(OUT)/1e6:.2f} MB | {m.get('dateFrom')}..{m.get('dateTo')} "
          f"| {k['enrollments']:,} enrollments, {len(data['batches']):,} batch rows  OK")
    return 0


if __name__ == '__main__':
    sys.exit(main())
