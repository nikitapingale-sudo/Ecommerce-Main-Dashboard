import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { BarChart, Bar, ResponsiveContainer, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from 'recharts';
import { Download, RotateCcw, ChevronDown, Search, X, ArrowUpDown } from 'lucide-react';
import { KPI, KPIGrid, Card, InsightBar } from '../components/UI';
import { fetchBatches, downloadWorkbook } from '../utils/dataEngine';

/* ── Batches Info ─────────────────────────────────────────────────────────────
   Online batches: enrollments and collection, from
   cdp.mview.gold_dbt_online_business joined to the batch master
   cdp.cdp_revenue.gold_batches_pw (scripts/batches.py).

   Enrollments = distinct orders; Collection = sum of `collection` — exactly the
   reference query. This page has its OWN filters (the orders filter drawer does
   not apply here) and never touches the orders dataset.
──────────────────────────────────────────────────────────────────────────── */

const OFFERING_ORDER = ['INFINITY', 'INFINITY_PRO', 'REGULAR', 'RENEW_EXTEND', 'NONE', 'OTHER', 'BLANK'];
const OFFERING_LABEL = {
  INFINITY: 'Infinity', INFINITY_PRO: 'Infinity Pro', REGULAR: 'Regular',
  RENEW_EXTEND: 'Renew / Extend', NONE: 'None', OTHER: 'Other', BLANK: 'Blank',
};
const OFFERING_COLOR = {
  INFINITY: 'var(--series-1)', INFINITY_PRO: 'var(--series-7)', REGULAR: 'var(--series-3)',
  RENEW_EXTEND: 'var(--series-4)', NONE: 'var(--series-2)', OTHER: 'var(--series-5)', BLANK: 'var(--text3)',
};
const offLabel = (o) => OFFERING_LABEL[o] || o;

const EMPTY_FILTERS = {
  dateFrom: '', dateTo: '', exams: [], finCats: [], offerings: [], batchTypes: [],
  modes: [], statuses: [], languages: [], productLinks: [], startFrom: '', startTo: '', search: '',
};

const FILTER_DEFS = [
  ['exams', 'Exam'], ['finCats', 'Finance category'], ['offerings', 'Offering'],
  ['batchTypes', 'Batch type'], ['modes', 'Mode'], ['statuses', 'Status'], ['languages', 'Language'],
  ['productLinks', 'Products attached'],
];

/* Products attached to a batch (scripts/batches.py PRODUCTS_SQL). A link row is
   [segment, packageType, status, catalogIndex, sellingPrice]. */
const SEGMENT_LABEL = { ADDON: 'Add-on', FBT: 'Bought together (FBT)', PLAN_ITEM: 'Infinity Pro plan item' };
const segLabel = (s) => SEGMENT_LABEL[s] || s;
const PLINK_TONE = {
  'Active products': ['var(--green-bg)', 'var(--green)'],
  'Invisible products only': ['var(--yellow-bg)', 'var(--text)'],
  'No products': ['var(--red-bg)', 'var(--red)'],
};
function StatusPill({ status }) {
  const on = status === 'Active';
  return (
    <span style={{ fontSize: 10.5, fontWeight: 700, padding: '1px 7px', borderRadius: 10,
                   background: on ? 'var(--green-bg)' : 'var(--surface2)', color: on ? 'var(--green)' : 'var(--text2)' }}>
      {status || '—'}
    </span>
  );
}

/* ── formatting ─────────────────────────────────────────────────────────── */
const num = (v) => (Number(v) || 0).toLocaleString('en-IN');
function money(v) {
  const n = Number(v) || 0, a = Math.abs(n);
  if (a >= 1e7) return `₹${(n / 1e7).toFixed(2)} Cr`;
  if (a >= 1e5) return `₹${(n / 1e5).toFixed(2)} L`;
  if (a >= 1e3) return `₹${(n / 1e3).toFixed(1)} K`;
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}
const rupee = (v) => `₹${Math.round(Number(v) || 0).toLocaleString('en-IN')}`;
const pct = (a, b) => (b ? (a / b) * 100 : 0);
const chg = (cur, prev) => (prev ? ((cur - prev) / prev) * 100 : null);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m) => `${MON[Number(m.slice(5, 7)) - 1]}-${m.slice(2, 4)}`;
const dayLabel = (d) => `${Number(d.slice(8, 10))} ${MON[Number(d.slice(5, 7)) - 1]}`;

/* ── dates (local, not UTC — see dataEngine.todayISO) ───────────────────── */
const iso = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
function presetRange(key, maxDate) {
  const today = new Date();
  const y = new Date(today); y.setDate(y.getDate() - 1);
  const end = maxDate && maxDate < iso(y) ? maxDate : iso(y);
  const e = new Date(`${end}T00:00:00`);
  const back = (n) => { const d = new Date(e); d.setDate(d.getDate() - n); return iso(d); };
  switch (key) {
    case 'yday':  return [end, end];
    case '7d':    return [back(6), end];
    case '30d':   return [back(29), end];
    case 'mtd':   return [`${end.slice(0, 7)}-01`, end];
    case 'lm': {
      const first = new Date(e.getFullYear(), e.getMonth() - 1, 1);
      const last = new Date(e.getFullYear(), e.getMonth(), 0);
      return [iso(first), iso(last)];
    }
    default:      return ['', ''];
  }
}
const PRESETS = [['yday', 'Yesterday'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'],
                 ['mtd', 'This month'], ['lm', 'Last month'], ['all', 'Since 1 Apr']];

function weekStart(d) {
  const dt = new Date(`${d}T00:00:00`);
  const dow = (dt.getDay() + 6) % 7;          // Monday = 0
  dt.setDate(dt.getDate() - dow);
  return iso(dt);
}

/* ── small controls ─────────────────────────────────────────────────────── */
const ctlBox = {
  display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderRadius: 'var(--r)',
  background: 'var(--surface)', border: '1px solid var(--border)', fontSize: 12, color: 'var(--text)',
};

function MultiSelect({ label, options = [], value = [], onChange, isOffering }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const shown = options.filter(o => !q || String(o).toLowerCase().includes(q.toLowerCase()));
  const toggle = (o) => onChange(value.includes(o) ? value.filter(x => x !== o) : [...value, o]);
  const summary = value.length === 0 ? 'All' : value.length === 1 ? (isOffering ? offLabel(value[0]) : value[0]) : `${value.length} selected`;
  return (
    <div ref={ref} style={{ position: 'relative', minWidth: 0 }}>
      <button onClick={() => setOpen(o => !o)} style={{ ...ctlBox, width: '100%', justifyContent: 'space-between',
        borderColor: value.length ? 'var(--accent)' : 'var(--border)', cursor: 'pointer' }}>
        <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0 }}>
          <span style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--text3)', letterSpacing: '.06em', textTransform: 'uppercase' }}>{label}</span>
          <span style={{ fontWeight: 600, color: value.length ? 'var(--accent)' : 'var(--text)', whiteSpace: 'nowrap',
                         overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 150 }}>{summary}</span>
        </span>
        <ChevronDown size={14} color="var(--text3)"/>
      </button>
      {open && (
        <div style={{ position: 'absolute', zIndex: 50, top: 'calc(100% + 4px)', left: 0, width: 260, maxWidth: '80vw',
                      background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)',
                      boxShadow: 'var(--shadow2)', padding: 8 }}>
          {options.length > 8 && (
            <input value={q} onChange={e => setQ(e.target.value)} placeholder={`Search ${label.toLowerCase()}…`} autoFocus
              style={{ width: '100%', boxSizing: 'border-box', padding: '6px 8px', marginBottom: 6, fontSize: 12,
                       border: '1px solid var(--border)', borderRadius: 7, background: 'var(--surface2)', color: 'var(--text)' }}/>
          )}
          <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
            <button onClick={() => onChange(shown)} style={linkBtn}>Select shown</button>
            <button onClick={() => onChange([])} style={linkBtn}>Clear</button>
          </div>
          <div style={{ maxHeight: 260, overflowY: 'auto' }}>
            {shown.map(o => (
              <label key={o} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 4px', fontSize: 12,
                                      cursor: 'pointer', color: 'var(--text)', borderRadius: 5 }}>
                <input type="checkbox" checked={value.includes(o)} onChange={() => toggle(o)}/>
                {isOffering && <span style={{ width: 8, height: 8, borderRadius: 2, background: OFFERING_COLOR[o] }}/>}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{isOffering ? offLabel(o) : o}</span>
              </label>
            ))}
            {!shown.length && <div style={{ fontSize: 12, color: 'var(--text3)', padding: 6 }}>No match</div>}
          </div>
        </div>
      )}
    </div>
  );
}
const linkBtn = { fontSize: 11, fontWeight: 700, color: 'var(--accent)', background: 'var(--accent-soft)',
                  border: 'none', borderRadius: 6, padding: '3px 8px', cursor: 'pointer' };

function Seg({ value, onChange, items }) {
  return (
    <div style={{ display: 'inline-flex', gap: 2, background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 8, padding: 2 }}>
      {items.map(([k, l]) => (
        <button key={k} onClick={() => onChange(k)} style={{
          padding: '4px 10px', borderRadius: 6, fontSize: 11.5, fontWeight: 600, cursor: 'pointer',
          background: value === k ? 'var(--surface)' : 'transparent', color: value === k ? 'var(--accent)' : 'var(--text2)',
          border: value === k ? '1px solid var(--border)' : '1px solid transparent' }}>{l}</button>
      ))}
    </div>
  );
}

function ExcelBtn({ onClick, label = 'Excel' }) {
  return (
    <button onClick={onClick} title="Download as an Excel file" style={{ display: 'inline-flex', alignItems: 'center', gap: 6,
      fontSize: 11.5, fontWeight: 700, padding: '5px 11px', borderRadius: 'var(--r)', background: 'var(--surface2)',
      border: '1px solid var(--border)', color: 'var(--text)', cursor: 'pointer' }}>
      <Download size={13}/>{label}
    </button>
  );
}

const th = { position: 'sticky', top: 0, background: 'var(--surface2)', color: 'var(--text2)', fontSize: 11, fontWeight: 700,
             textAlign: 'right', padding: '8px 10px', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap', zIndex: 1 };
const td = { padding: '7px 10px', borderBottom: '1px solid var(--border)', fontSize: 12, textAlign: 'right',
             whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums', color: 'var(--text)' };

/* Breakdown table: name, enrollments, collection, share, avg ticket. Rows are
   clickable to narrow the whole page to that value. */
function BreakdownTable({ rows = [], totalColl, onPick, picked = [], maxH = 320, nameLabel = 'Name', fmtName = (x) => x, dots }) {
  return (
    <div style={{ maxHeight: maxH, overflow: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr>
          <th style={{ ...th, textAlign: 'left' }}>{nameLabel}</th>
          <th style={th}>Enrollments</th><th style={th}>Collection</th><th style={th}>Share</th>
          <th style={th}>Avg ticket</th><th style={th}>Batches</th>
        </tr></thead>
        <tbody>
          {rows.map(r => {
            const share = pct(r.collection, totalColl);
            const on = picked.includes(r.name);
            return (
              <tr key={r.name} onClick={onPick ? () => onPick(r.name) : undefined}
                  title={onPick ? (on ? 'Click to remove this filter' : 'Click to filter the page to this') : undefined}
                  style={{ cursor: onPick ? 'pointer' : 'default', background: on ? 'var(--accent-soft)' : 'transparent' }}>
                <td style={{ ...td, textAlign: 'left', fontWeight: 600, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {dots && <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, marginRight: 6, background: OFFERING_COLOR[r.name] }}/>}
                  {fmtName(r.name)}
                </td>
                <td style={td}>{num(r.enrollments)}</td>
                <td style={{ ...td, fontWeight: 700 }} title={rupee(r.collection)}>{money(r.collection)}</td>
                <td style={td}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 44, height: 5, background: 'var(--surface2)', borderRadius: 3, overflow: 'hidden' }}>
                      <span style={{ display: 'block', height: '100%', width: `${Math.min(100, share)}%`, background: 'var(--accent)' }}/>
                    </span>
                    {share.toFixed(1)}%
                  </span>
                </td>
                <td style={td}>{rupee(r.enrollments ? r.collection / r.enrollments : 0)}</td>
                <td style={td}>{num(r.batches)}</td>
              </tr>
            );
          })}
          {!rows.length && <tr><td colSpan={6} style={{ ...td, textAlign: 'center', color: 'var(--text3)' }}>No data for these filters</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function ChartTip({ active, payload, label, metric }) {
  if (!active || !payload || !payload.length) return null;
  const total = payload.reduce((s, p) => s + (Number(p.value) || 0), 0);
  const f = metric === 'collection' ? money : num;
  return (
    <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px',
                  boxShadow: 'var(--shadow2)', fontSize: 11.5, color: 'var(--text)', minWidth: 170 }}>
      <div style={{ fontWeight: 700, marginBottom: 4 }}>{label}</div>
      {[...payload].reverse().filter(p => p.value).map(p => (
        <div key={p.dataKey} style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
          <span><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: p.color, marginRight: 5 }}/>{offLabel(p.dataKey)}</span>
          <b>{f(p.value)}</b>
        </div>
      ))}
      <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid var(--border)', marginTop: 4, paddingTop: 4 }}>
        <span>Total</span><b>{f(total)}</b>
      </div>
    </div>
  );
}

/* ── page ───────────────────────────────────────────────────────────────── */
export default function BatchesPage() {
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [searchText, setSearchText] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [metric, setMetric] = useState('collection');
  const [grain, setGrain] = useState('day');
  const [matrixMetric, setMatrixMetric] = useState('collection');
  const reqId = useRef(0);

  // Debounce the batch search box so typing does not fire a request per key.
  useEffect(() => {
    const t = setTimeout(() => setFilters(f => (f.search === searchText ? f : { ...f, search: searchText })), 450);
    return () => clearTimeout(t);
  }, [searchText]);

  const load = useCallback((flt) => {
    const my = ++reqId.current;
    setLoading(true); setError(null);
    fetchBatches(flt)
      .then(d => { if (my === reqId.current) { setData(d); setLoading(false); } })
      .catch(e => { if (my === reqId.current) { setError(e.message || String(e)); setLoading(false); } });
  }, []);
  useEffect(() => { load(filters); }, [filters, load]);

  const set = (k, v) => setFilters(f => ({ ...f, [k]: v }));
  const togglePick = (k) => (name) => setFilters(f => {
    const cur = f[k] || [];
    return { ...f, [k]: cur.includes(name) ? cur.filter(x => x !== name) : [...cur, name] };
  });
  const reset = () => { setSearchText(''); setFilters(EMPTY_FILTERS); };
  const activeCount = FILTER_DEFS.filter(([k]) => filters[k].length).length
    + (filters.dateFrom || filters.dateTo ? 1 : 0) + (filters.startFrom || filters.startTo ? 1 : 0) + (filters.search ? 1 : 0);

  const meta = data?.meta || {};
  const k = data?.kpis || {};
  const by = data?.by || {};
  const options = data?.options || {};
  const offerings = meta.offeringOrder || OFFERING_ORDER;

  /* trend series at the chosen grain */
  const trend = useMemo(() => {
    const series = data?.series || [];
    const bucket = (d) => grain === 'month' ? d.slice(0, 7) : grain === 'week' ? weekStart(d) : d;
    const map = new Map();
    series.forEach(r => {
      const key = bucket(r.date);
      const row = map.get(key) || { key };
      Object.entries(r.o || {}).forEach(([off, [o, c]]) => {
        row[off] = (row[off] || 0) + (metric === 'collection' ? c : o);
      });
      map.set(key, row);
    });
    return [...map.values()].sort((a, b) => a.key.localeCompare(b.key)).map(r => ({
      ...r, label: grain === 'month' ? monthLabel(r.key) : grain === 'week' ? `w/c ${dayLabel(r.key)}` : dayLabel(r.key),
    }));
  }, [data, grain, metric]);
  const presentOfferings = offerings.filter(o => trend.some(r => r[o]));

  /* exam x month matrix */
  const matrix = useMemo(() => {
    const rows = data?.examMonth || [];
    const months = [...new Set(rows.map(r => r.month))].sort();
    const exams = new Map();
    rows.forEach(r => {
      const e = exams.get(r.exam) || { exam: r.exam, total: 0, m: {} };
      const v = matrixMetric === 'collection' ? r.collection : r.enrollments;
      e.m[r.month] = v; e.total += v;
      exams.set(r.exam, e);
    });
    const list = [...exams.values()].sort((a, b) => b.total - a.total);
    let max = 0;
    list.forEach(e => months.forEach(m => { max = Math.max(max, e.m[m] || 0); }));
    return { months, list, max };
  }, [data, matrixMetric]);

  /* insights */
  const insights = useMemo(() => {
    if (!data || !k.collection) return [];
    const out = [];
    const ex = by.exam?.[0];
    if (ex && (by.exam || []).length > 1) out.push({ icon: '🎯', value: `${ex.name} ${pct(ex.collection, k.collection).toFixed(0)}%`, label: 'of collection is the top exam' });
    const b = data.batches?.[0];
    if (b) out.push({ icon: '🏆', value: money(b.collection), label: `top batch: ${b.batch.length > 34 ? `${b.batch.slice(0, 34)}…` : b.batch}` });
    const inf = (by.offering || []).filter(r => r.name === 'INFINITY' || r.name === 'INFINITY_PRO')
      .reduce((s, r) => s + r.collection, 0);
    if (inf) out.push({ icon: '♾️', value: `${pct(inf, k.collection).toFixed(0)}%`, label: 'from Infinity + Infinity Pro' });
    const paid = (by.mode || []).find(r => r.name === 'paid');
    if (paid && pct(paid.enrollments, k.enrollments) < 99.5) out.push({ icon: '💳', value: `${pct(paid.enrollments, k.enrollments).toFixed(0)}%`, label: 'of enrollments in paid batches' });
    const top10 = (data.batches || []).slice(0, 10).reduce((s, r) => s + r.collection, 0);
    if (data.batches?.length > 10) out.push({ icon: '📦', value: `${pct(top10, k.collection).toFixed(0)}%`, label: 'of collection from the top 10 batches' });
    if (k.prev) {
      const c = chg(k.collection, k.prev.collection);
      if (c !== null) out.push({ icon: c >= 0 ? '📈' : '📉', tone: c >= 0 ? 'good' : 'bad',
        value: `${c >= 0 ? '+' : ''}${c.toFixed(1)}%`, label: 'collection vs the previous period' });
    }
    return out;
  }, [data, k, by]);

  if (!data && loading) {
    return <Centered title="Loading batches from Trino…" sub="First load takes about 20 seconds; filters after that are quick." spinner/>;
  }
  if (!data && error) {
    return <Centered title="Could not load batches" sub={error} action={() => load(filters)}/>;
  }

  const prev = k.prev;
  const prevLabel = prev ? `vs ${dayLabel(prev.dateFrom)} – ${dayLabel(prev.dateTo)}` : 'no earlier period in range';
  const sparkBy = (field) => (data.series || []).slice(-30).map(r => r[field]);

  const exportBatches = () => {
    const rows = (data.batches || []).map(b => {
      const r = {
        'Exam': b.exam, 'Finance exam category': b.finCat, 'Batch ID': b.batchId, 'Batch': b.batch,
        'Batch type': b.batchType, 'Status': b.status, 'Mode': b.mode, 'Language': b.language,
        'Created on': b.created, 'Start date': b.start, 'End date': b.end,
        'First sale': b.firstSale, 'Last sale': b.lastSale,
      };
      if (data.products?.available) {
        r['Products attached'] = b.pl;
        r['Active products'] = b.pa || 0;
        r['Invisible products'] = b.pi || 0;
        r['Last product linking'] = b.ll || '';
      }
      OFFERING_ORDER.forEach(o => {
        const [en, co] = b.o[o] || [0, 0];
        r[`${offLabel(o)} enrollments`] = en;
        r[`${offLabel(o)} collection (Rs)`] = Math.round(co);
      });
      r['Total enrollments'] = b.enrollments;
      r['Total collection (Rs)'] = Math.round(b.collection);
      r['Avg ticket (Rs)'] = b.enrollments ? Math.round(b.collection / b.enrollments) : 0;
      return r;
    });
    const brk = (list) => (list || []).map(r => ({ Name: r.name, Enrollments: r.enrollments,
      'Collection (Rs)': Math.round(r.collection), Batches: r.batches }));
    const daily = (data.series || []).map(r => {
      const o = { Date: r.date };
      OFFERING_ORDER.forEach(x => { o[`${offLabel(x)} enrollments`] = (r.o[x] || [0])[0]; o[`${offLabel(x)} collection (Rs)`] = Math.round((r.o[x] || [0, 0])[1]); });
      o['Total enrollments'] = r.enrollments; o['Total collection (Rs)'] = Math.round(r.collection);
      return o;
    });
    // One row per batch x attached product; a batch with nothing attached
    // still gets a row, so "no products" is visible in the sheet too.
    const links = data.products?.links || {}, catalog = data.products?.catalog || [];
    const seen = new Set();
    const prodRows = [];
    if (data.products?.available) {
      (data.batches || []).forEach(b => {
        if (seen.has(b.batchId)) return;
        seen.add(b.batchId);
        const base = { 'Batch ID': b.batchId, 'Batch': b.batch, 'Exam': b.exam, 'Batch status': b.status, 'Products attached': b.pl };
        const list = links[b.batchId] || [];
        if (!list.length) { prodRows.push({ ...base, 'Segment': '', 'Package type': '', 'Link status': '', 'Product': '', 'Product variant ID': '', 'Selling price (Rs)': '' }); return; }
        list.forEach(([seg, type, st, ix, sp]) => prodRows.push({ ...base, 'Segment': segLabel(seg), 'Package type': type,
          'Link status': st, 'Product': catalog[ix]?.[0] || '', 'Product variant ID': catalog[ix]?.[1] || '', 'Selling price (Rs)': sp ?? '' }));
      });
    }
    // SKUs per finance category in view, with sales and stock.
    const skuRows = [];
    if (data.skus?.available) {
      [...new Set((data.batches || []).map(b => b.finCat))].forEach(fc => {
        (data.skus.finCats?.[fc] || []).forEach(cat => (data.skus.cats?.[cat] || []).forEach(s => skuRows.push({
          'Finance exam category': fc, 'Mapping sheet category': cat, 'Publication marker': s[3], 'SKU': s[0],
          'SKU code': s[1], 'Product variant ID': s[2], 'Qty sold': s[4], 'Revenue (Rs)': Math.round(s[5]),
          'Inventory available': s[6] ?? '' })));
      });
    }
    downloadWorkbook({
      Batches: rows, 'Category SKUs': skuRows, 'Batch products': prodRows, Daily: daily, Exam: brk(by.exam), 'Finance category': brk(by.finCat),
      Offering: brk(by.offering), 'Batch type': brk(by.batchType), Mode: brk(by.mode), Language: brk(by.language),
      'Products attached': brk(by.productLink),
    }, `batches_${meta.dateFrom}_to_${meta.dateTo}`);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, opacity: loading ? 0.6 : 1, transition: 'opacity .2s' }}>
      {/* ── Filters ── */}
      <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r2)', padding: '12px 14px',
                    boxShadow: 'var(--shadow)', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 10, fontWeight: 800, color: 'var(--text3)', letterSpacing: '.08em', textTransform: 'uppercase' }}>Enrollment date</span>
          {/* Empty filter = the default window; show its real dates, not a blank box. */}
          <input type="date" value={filters.dateFrom || meta.dateFrom || ''} min={meta.minDate} max={meta.maxDate}
            onChange={e => set('dateFrom', e.target.value)} style={{ ...ctlBox, padding: '5px 8px' }}/>
          <span style={{ color: 'var(--text3)', fontSize: 12 }}>→</span>
          <input type="date" value={filters.dateTo || meta.dateTo || ''} min={meta.minDate} max={meta.maxDate}
            onChange={e => set('dateTo', e.target.value)} style={{ ...ctlBox, padding: '5px 8px' }}/>
          {PRESETS.map(([key, l]) => {
            const [a, b] = presetRange(key, meta.maxDate);
            const on = filters.dateFrom === a && filters.dateTo === b;
            return (
              <button key={key} onClick={() => setFilters(f => ({ ...f, dateFrom: a, dateTo: b }))} style={{
                fontSize: 11.5, fontWeight: 600, padding: '5px 10px', borderRadius: 20, cursor: 'pointer',
                border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`,
                background: on ? 'var(--accent-soft)' : 'var(--surface2)', color: on ? 'var(--accent)' : 'var(--text2)' }}>{l}</button>
            );
          })}
          <div style={{ flex: 1 }}/>
          <div style={{ ...ctlBox, padding: '5px 9px', minWidth: 220 }}>
            <Search size={14} color="var(--text3)"/>
            <input value={searchText} onChange={e => setSearchText(e.target.value)} placeholder="Search batch name or ID"
              style={{ border: 'none', outline: 'none', background: 'transparent', fontSize: 12, color: 'var(--text)', flex: 1, minWidth: 0 }}/>
            {searchText && <X size={14} color="var(--text3)" style={{ cursor: 'pointer' }} onClick={() => setSearchText('')}/>}
          </div>
          <button onClick={reset} disabled={!activeCount} style={{ ...ctlBox, cursor: activeCount ? 'pointer' : 'default',
            opacity: activeCount ? 1 : 0.5, fontWeight: 700, color: 'var(--accent)' }}>
            <RotateCcw size={13}/>Reset{activeCount ? ` (${activeCount})` : ''}
          </button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}>
          {FILTER_DEFS.map(([key, l]) => (
            <MultiSelect key={key} label={l} options={options[key] || []} value={filters[key]} onChange={v => set(key, v)} isOffering={key === 'offerings'}/>
          ))}
          <div style={{ ...ctlBox, flexDirection: 'column', alignItems: 'flex-start', gap: 2, padding: '4px 8px' }}>
            <span style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--text3)', letterSpacing: '.06em', textTransform: 'uppercase' }}>Batch start date</span>
            <div style={{ display: 'flex', gap: 4, alignItems: 'center', width: '100%' }}>
              <input type="date" value={filters.startFrom} onChange={e => set('startFrom', e.target.value)}
                style={{ border: 'none', background: 'transparent', color: 'var(--text)', fontSize: 11, width: '50%', minWidth: 0 }}/>
              <span style={{ color: 'var(--text3)', fontSize: 11 }}>–</span>
              <input type="date" value={filters.startTo} onChange={e => set('startTo', e.target.value)}
                style={{ border: 'none', background: 'transparent', color: 'var(--text)', fontSize: 11, width: '50%', minWidth: 0 }}/>
            </div>
          </div>
        </div>
        <div style={{ fontSize: 11, color: 'var(--text3)' }}>
          Showing <b style={{ color: 'var(--text2)' }}>{dayLabel(meta.dateFrom || '2026-04-01')} {meta.dateFrom?.slice(0, 4)}</b> to{' '}
          <b style={{ color: 'var(--text2)' }}>{meta.dateTo ? `${dayLabel(meta.dateTo)} ${meta.dateTo.slice(0, 4)}` : '—'}</b>
          {' '}· data from {meta.minDate} to {meta.maxDate}{meta.loadedAt ? ` · loaded from Trino at ${meta.loadedAt.slice(11, 16)}` : ''}
          {loading && <b style={{ color: 'var(--accent)' }}> · updating…</b>}
        </div>
      </div>

      {data._stale && (
        <div style={{ padding: '10px 13px', borderRadius: 'var(--r)', background: 'var(--yellow-bg)', border: '1px solid var(--yellow)', fontSize: 12, color: 'var(--text)' }}>
          <b>Showing the last published batch data.</b> The live backend could not be reached
          {data._stale.applied ? '.' : <>, so your filters are <b>not</b> applied — these are the full figures.</>}
          <span style={{ color: 'var(--text3)' }}> ({data._stale.why})</span>
        </div>
      )}
      {error && data && (
        <div style={{ padding: '10px 13px', borderRadius: 'var(--r)', background: 'var(--red-bg)', border: '1px solid var(--red)', fontSize: 12 }}>
          <b>Could not apply the latest filters.</b> {error} — the figures below are from the previous view.
        </div>
      )}

      {/* ── KPIs ── */}
      <KPIGrid>
        <KPI label="Enrollments" icon="🎓" color="#4f46e5" value={num(k.enrollments)} exact={num(k.enrollments)}
          trend={prev ? chg(k.enrollments, prev.enrollments) : null} sub={prevLabel} spark={sparkBy('enrollments')}/>
        <KPI label="Collection" icon="💰" color="#16a34a" value={money(k.collection)} exact={rupee(k.collection)}
          trend={prev ? chg(k.collection, prev.collection) : null} sub={prevLabel} spark={sparkBy('collection')}/>
        <KPI label="Avg collection / enrollment" icon="🧾" color="#0891b2" value={rupee(k.avgTicket)}
          trend={prev ? chg(k.avgTicket, prev.avgTicket) : null} sub={prev ? `was ${rupee(prev.avgTicket)}` : ''}/>
        <KPI label="Batches with enrollments" icon="📚" color="#7c3aed" value={num(k.batches)}
          sub={`${num(k.exams)} exams · ${money(k.batches ? k.collection / k.batches : 0)} per batch`}/>
        <KPI label={`Last day${k.lastDay?.date ? ` (${dayLabel(k.lastDay.date)})` : ''}`} icon="📅" color="#ea580c"
          value={num(k.lastDay?.enrollments)} sub={`${money(k.lastDay?.collection)} collected`}/>
      </KPIGrid>

      <InsightBar items={insights}/>

      {/* ── Trend ── */}
      <Card title={`${metric === 'collection' ? 'Collection' : 'Enrollments'} by offering`}
        subtitle="Stacked by business offering · hover a bar for the split" height={300}
        right={<div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Seg value={metric} onChange={setMetric} items={[['collection', 'Collection'], ['enrollments', 'Enrollments']]}/>
          <Seg value={grain} onChange={setGrain} items={[['day', 'Day'], ['week', 'Week'], ['month', 'Month']]}/>
        </div>}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={trend} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false}/>
            <XAxis dataKey="label" tick={{ fontSize: 10.5, fill: 'var(--text3)' }} tickLine={false} axisLine={false} minTickGap={14}/>
            <YAxis tick={{ fontSize: 10.5, fill: 'var(--text3)' }} tickLine={false} axisLine={false} width={64}
              tickFormatter={v => metric === 'collection' ? money(v) : num(v)}/>
            <Tooltip content={<ChartTip metric={metric}/>} cursor={{ fill: 'var(--surface2)' }}/>
            <Legend formatter={v => <span style={{ fontSize: 11, color: 'var(--text2)' }}>{offLabel(v)}</span>} iconType="square" iconSize={9}/>
            {presentOfferings.map(o => <Bar isAnimationActive={false} key={o} dataKey={o} stackId="a" fill={OFFERING_COLOR[o]} maxBarSize={42}/>)}
          </BarChart>
        </ResponsiveContainer>
      </Card>

      {/* ── Offering + Exam ── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 460px), 1fr))', gap: 14 }}>
        <Card title="Business offering" subtitle="Click a row to filter the page" height="auto">
          <OfferingStrip rows={by.offering || []} total={k.collection}/>
          <BreakdownTable rows={by.offering} totalColl={k.collection} nameLabel="Offering" fmtName={offLabel} dots
            onPick={togglePick('offerings')} picked={filters.offerings}/>
        </Card>
        <Card title="Exam" subtitle={`${(by.exam || []).length} exams · click a row to filter`} height="auto">
          <BreakdownTable rows={by.exam} totalColl={k.collection} nameLabel="Exam" maxH={360}
            onPick={togglePick('exams')} picked={filters.exams}/>
        </Card>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 460px), 1fr))', gap: 14 }}>
        <Card title="Finance exam category" subtitle="Click a row to filter" height="auto">
          <BreakdownTable rows={by.finCat} totalColl={k.collection} nameLabel="Category" maxH={340}
            onPick={togglePick('finCats')} picked={filters.finCats}/>
        </Card>
        <Card title="Batch type" subtitle="From the batch master · click a row to filter" height="auto">
          <BreakdownTable rows={by.batchType} totalColl={k.collection} nameLabel="Batch type" maxH={340}
            onPick={togglePick('batchTypes')} picked={filters.batchTypes}/>
        </Card>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: 14 }}>
        <Card title="Mode" subtitle="Free / paid batch" height="auto">
          <BreakdownTable rows={by.mode} totalColl={k.collection} nameLabel="Mode" maxH={240}
            onPick={togglePick('modes')} picked={filters.modes}/>
        </Card>
        <Card title="Language" height="auto">
          <BreakdownTable rows={by.language} totalColl={k.collection} nameLabel="Language" maxH={240}
            onPick={togglePick('languages')} picked={filters.languages}/>
        </Card>
        <Card title="Batch status" height="auto">
          <BreakdownTable rows={by.status} totalColl={k.collection} nameLabel="Status" maxH={240}
            onPick={togglePick('statuses')} picked={filters.statuses}/>
        </Card>
      </div>

      {/* ── Products attached to batches ── */}
      <ProductsSection data={data} total={k.collection} picked={filters.productLinks} onPick={togglePick('productLinks')}/>

      {/* ── Exam x Month ── */}
      <Card title="Exam × month" subtitle="Darker = higher · click an exam to filter" height="auto"
        right={<Seg value={matrixMetric} onChange={setMatrixMetric} items={[['collection', 'Collection'], ['enrollments', 'Enrollments']]}/>}>
        <div style={{ maxHeight: 420, overflow: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={{ ...th, textAlign: 'left', left: 0, zIndex: 2 }}>Exam</th>
              {matrix.months.map(m => <th key={m} style={th}>{monthLabel(m)}</th>)}
              <th style={th}>Total</th>
            </tr></thead>
            <tbody>
              {matrix.list.map(e => (
                <tr key={e.exam} onClick={() => togglePick('exams')(e.exam)} style={{ cursor: 'pointer' }}>
                  <td style={{ ...td, textAlign: 'left', fontWeight: 600, position: 'sticky', left: 0, background: 'var(--surface)' }}>{e.exam}</td>
                  {matrix.months.map(m => {
                    const v = e.m[m] || 0;
                    const a = matrix.max ? Math.sqrt(v / matrix.max) : 0;
                    return (
                      <td key={m} style={{ ...td, background: v ? `color-mix(in srgb, var(--accent) ${Math.round(a * 55)}%, transparent)` : 'transparent' }}
                          title={matrixMetric === 'collection' ? rupee(v) : num(v)}>
                        {v ? (matrixMetric === 'collection' ? money(v) : num(v)) : '—'}
                      </td>
                    );
                  })}
                  <td style={{ ...td, fontWeight: 700 }}>{matrixMetric === 'collection' ? money(e.total) : num(e.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {/* ── Batch table ── */}
      <BatchTable batches={data.batches || []} total={k.collection} onExport={exportBatches} products={data.products} skus={data.skus}/>

      <div style={{ fontSize: 11, color: 'var(--text3)', lineHeight: 1.5, padding: '0 2px 8px' }}>
        <b>How these numbers are built:</b> enrollments are distinct orders and collection is the sum of
        <code> collection</code> in <code>gold_dbt_online_business</code>, by the date each order converted, from 1 Apr 2026.
        Batch type, status, mode, language and dates come from the batch master (<code>gold_batches_pw</code>).
        An empty business offering is shown as <i>Blank</i>. Today is left out by default because it is still filling in.
        {' '}<b>Products attached</b> covers active batches only and joins on batch ID: add-ons (<code>gold_batch_addons</code>),
        bought-together books (<code>gold_packages</code>) and Infinity Pro plan items (<code>gold_batch_plans</code>).
        Links marked Inactive are left out by the source query, so a link is either <i>Active</i> or <i>Invisible</i>.
        {' '}The <b>SKU</b> column lists the SKUs mapped to the batch's finance category in the Publication Marker Mapping sheet,
        so every batch of one category shows the same list. Qty sold and revenue are component-level sales by order date for the
        dates selected above (cancelled, refunded and returned lines left out); inventory is Total Physical Stock from the Component Inventory sheet.
      </div>
    </div>
  );
}

/* ── Products attached to batches ───────────────────────────────────────────
   Which batches have store products linked (and whether the link is Active or
   Invisible), which have none, and which products are linked most. Everything
   here follows the page filters, because it is built from the batches in view. */
function ProductsSection({ data, total, picked, onPick }) {
  const [q, setQ] = useState('');
  const P = data.products;
  const stats = useMemo(() => {
    if (!P?.available) return null;
    const links = P.links || {}, catalog = P.catalog || [];
    // The batch table has one row per exam x category x batch; roll up to batch.
    const per = new Map();
    (data.batches || []).forEach(b => {
      const r = per.get(b.batchId) || { enrollments: 0, collection: 0 };
      r.enrollments += b.enrollments; r.collection += b.collection;
      per.set(b.batchId, r);
    });
    const segs = new Map(), prods = new Map();
    Object.entries(links).forEach(([bid, list]) => {
      const m = per.get(bid);
      if (!m) return;
      const segSeen = new Set(), prodSeen = new Map();
      list.forEach(([seg, , st, ix, sp]) => {
        const s = segs.get(seg) || { name: seg, batches: 0, active: 0, invisible: 0, enrollments: 0, collection: 0 };
        if (st === 'Active') s.active += 1; else s.invisible += 1;
        if (!segSeen.has(seg)) { segSeen.add(seg); s.batches += 1; s.enrollments += m.enrollments; s.collection += m.collection; }
        segs.set(seg, s);
        const p = prods.get(ix) || { ix, name: catalog[ix]?.[0] || '', id: catalog[ix]?.[1] || '', segs: new Set(),
                                     active: 0, invisible: 0, enrollments: 0, sp };
        p.segs.add(seg);
        // A product can sit on one batch through two segments: count the batch
        // once, as Active if any of its links is.
        const was = prodSeen.get(ix);
        if (was === undefined) { prodSeen.set(ix, st === 'Active'); p.enrollments += m.enrollments; }
        else if (!was && st === 'Active') prodSeen.set(ix, true);
        prods.set(ix, p);
      });
      prodSeen.forEach((isActive, ix) => { const p = prods.get(ix); if (isActive) p.active += 1; else p.invisible += 1; });
    });
    return {
      segs: [...segs.values()].sort((a, b) => b.batches - a.batches),
      prods: [...prods.values()].sort((a, b) => (b.active + b.invisible) - (a.active + a.invisible)),
      batchCount: per.size,
    };
  }, [data, P]);

  if (!P) return null;                       // older snapshot without this block
  if (!P.available) {
    return (
      <Card title="Products attached to batches" height="auto">
        <div style={{ fontSize: 12, color: 'var(--text3)', padding: '6px 2px' }}>
          Product linking could not be loaded from Trino on the last refresh, so it is shown as <b>Unknown</b> rather than guessed.
          Enrollment and collection figures are not affected.
        </div>
      </Card>
    );
  }

  const rows = data.by?.productLink || [];
  const get = (n) => rows.find(r => r.name === n) || { batches: 0, enrollments: 0, collection: 0 };
  const act = get('Active products'), inv = get('Invisible products only'), none = get('No products');
  const ql = q.trim().toLowerCase();
  const shown = (stats?.prods || []).filter(p => !ql || `${p.name} ${p.id}`.toLowerCase().includes(ql));
  const Tile = ({ label, row, tone, name }) => {
    const on = picked.includes(name);
    return (
      <button onClick={() => onPick(name)} title={on ? 'Click to remove this filter' : 'Click to filter the page to these batches'}
        style={{ flex: '1 1 150px', textAlign: 'left', padding: '10px 12px', borderRadius: 'var(--r)', cursor: 'pointer',
                 background: tone[0], border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`, color: 'var(--text)' }}>
        <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--text2)' }}>{label}</div>
        <div style={{ fontSize: 22, fontWeight: 800, color: tone[1], lineHeight: 1.2 }}>{num(row.batches)}</div>
        <div style={{ fontSize: 11, color: 'var(--text2)' }}>
          batches · {pct(row.collection, total).toFixed(1)}% of collection · {num(row.enrollments)} enrollments
        </div>
      </button>
    );
  };
  const exportProducts = () => downloadWorkbook({
    Products: shown.map(p => ({ Product: p.name, 'Product variant ID': p.id, 'Attached as': [...p.segs].map(segLabel).join(', '),
      'Selling price (Rs)': p.sp ?? '', 'Batches (active link)': p.active, 'Batches (invisible link)': p.invisible,
      'Enrollments in those batches': p.enrollments })),
    Segments: (stats?.segs || []).map(s => ({ Segment: segLabel(s.name), Batches: s.batches, 'Active links': s.active,
      'Invisible links': s.invisible, 'Enrollments': s.enrollments, 'Collection (Rs)': Math.round(s.collection) })),
  }, 'batch_products');

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 460px), 1fr))', gap: 14 }}>
      <Card title="Products attached to batches" height="auto"
        subtitle="Batches with enrollments in this view · click a tile or row to filter the page">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
          <Tile label="With active products" row={act} tone={PLINK_TONE['Active products']} name="Active products"/>
          <Tile label="Invisible products only" row={inv} tone={PLINK_TONE['Invisible products only']} name="Invisible products only"/>
          <Tile label="No products attached" row={none} tone={PLINK_TONE['No products']} name="No products"/>
        </div>
        <BreakdownTable rows={rows} totalColl={total} nameLabel="Products attached" maxH={200} onPick={onPick} picked={picked}/>
        <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--text3)', letterSpacing: '.06em', textTransform: 'uppercase', margin: '12px 0 4px' }}>
          How the products are attached
        </div>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>
            <th style={{ ...th, textAlign: 'left' }}>Segment</th><th style={th}>Batches</th>
            <th style={th}>Active links</th><th style={th}>Invisible links</th><th style={th}>Enrollments</th>
          </tr></thead>
          <tbody>
            {(stats?.segs || []).map(s => (
              <tr key={s.name}>
                <td style={{ ...td, textAlign: 'left', fontWeight: 600 }}>{segLabel(s.name)}</td>
                <td style={td}>{num(s.batches)}</td><td style={td}>{num(s.active)}</td>
                <td style={td}>{num(s.invisible)}</td><td style={td}>{num(s.enrollments)}</td>
              </tr>
            ))}
            {!(stats?.segs || []).length && <tr><td colSpan={5} style={{ ...td, textAlign: 'center', color: 'var(--text3)' }}>No products attached to the batches in view</td></tr>}
          </tbody>
        </table>
        <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 8 }}>
          Across all {num(P.activeBatches)} active batches in the master, {num(P.activeBatchesWithProducts)} have a product attached.
          {P.refreshed ? ` Batch master last updated ${P.refreshed}.` : ''}
        </div>
      </Card>

      <Card title="Most attached products" height="auto"
        subtitle={`${num(shown.length)} products linked to the batches in view`}
        right={<div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ ...ctlBox, padding: '5px 9px' }}>
            <Search size={13} color="var(--text3)"/>
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Find a product"
              style={{ border: 'none', outline: 'none', background: 'transparent', fontSize: 12, color: 'var(--text)', width: 130 }}/>
          </div>
          <ExcelBtn onClick={exportProducts}/>
        </div>}>
        <div style={{ maxHeight: 470, overflow: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={{ ...th, textAlign: 'left' }}>Product</th><th style={{ ...th, textAlign: 'left' }}>Attached as</th>
              <th style={th}>Price</th><th style={th} title="Batches where this product's link is Active">Active</th>
              <th style={th} title="Batches where this product's link is Invisible">Invisible</th>
              <th style={th} title="Enrollments in the batches this product is attached to">Enrollments</th>
            </tr></thead>
            <tbody>
              {shown.slice(0, 200).map(p => (
                <tr key={p.ix}>
                  <td style={{ ...td, textAlign: 'left', fontWeight: 600, maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis' }} title={`${p.name}\n${p.id}`}>{p.name || p.id}</td>
                  <td style={{ ...td, textAlign: 'left' }}>{[...p.segs].map(segLabel).join(', ')}</td>
                  <td style={td}>{p.sp == null ? '—' : rupee(p.sp)}</td>
                  <td style={{ ...td, fontWeight: 700 }}>{num(p.active)}</td>
                  <td style={{ ...td, color: p.invisible ? 'var(--text)' : 'var(--text3)' }}>{p.invisible ? num(p.invisible) : '—'}</td>
                  <td style={td}>{num(p.enrollments)}</td>
                </tr>
              ))}
              {!shown.length && <tr><td colSpan={6} style={{ ...td, textAlign: 'center', color: 'var(--text3)' }}>No products for these filters</td></tr>}
            </tbody>
          </table>
        </div>
        {shown.length > 200 && <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6 }}>Showing the top 200 — search or use Excel for the full list.</div>}
      </Card>
    </div>
  );
}

function OfferingStrip({ rows, total }) {
  if (!total) return null;
  const ordered = OFFERING_ORDER.map(o => rows.find(r => r.name === o)).filter(Boolean);
  return (
    <div style={{ display: 'flex', height: 12, borderRadius: 6, overflow: 'hidden', marginBottom: 10, background: 'var(--surface2)' }}>
      {ordered.map(r => (
        <div key={r.name} title={`${offLabel(r.name)}: ${money(r.collection)} (${pct(r.collection, total).toFixed(1)}%)`}
             style={{ width: `${pct(r.collection, total)}%`, background: OFFERING_COLOR[r.name] }}/>
      ))}
    </div>
  );
}

function Centered({ title, sub, spinner, action }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: 320,
                  gap: 10, textAlign: 'center', color: 'var(--text3)' }}>
      {spinner && <div style={{ width: 30, height: 30, border: '3px solid var(--border)', borderTopColor: 'var(--accent)',
                                borderRadius: '50%', animation: 'pwspin .8s linear infinite' }}/>}
      <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text)' }}>{title}</div>
      {sub && <div style={{ fontSize: 12, maxWidth: 520 }}>{sub}</div>}
      {action && <button onClick={action} style={{ padding: '7px 16px', borderRadius: 8, background: 'var(--accent)', color: '#fff',
                                                    border: 'none', fontWeight: 700, cursor: 'pointer' }}>Retry</button>}
      <style>{'@keyframes pwspin { to { transform: rotate(360deg); } }'}</style>
    </div>
  );
}

/* ── Batch-level table (the reference query's layout) ───────────────────── */
const PAGE = 50;
/* SKUs mapped to a finance exam category (scripts/batch_skus.py). A row is
   [name, skuCode, variantId, publicationMarker, qtySold, revenue, stock];
   stock is null when the SKU is not on the inventory sheet. */
function skusForFinCat(skus, finCat) {
  if (!skus?.available) return [];
  const out = [];
  (skus.finCats?.[finCat] || []).forEach(c => (skus.cats?.[c] || []).forEach(r => out.push(r)));
  return out.sort((a, b) => b[5] - a[5]);
}

function SkuPanel({ b, skus }) {
  const [q, setQ] = useState('');
  const [sort, setSort] = useState({ i: 5, dir: -1 });
  const all = useMemo(() => skusForFinCat(skus, b.finCat), [skus, b.finCat]);
  const ql = q.trim().toLowerCase();
  const rows = useMemo(() => {
    const list = ql ? all.filter(r => `${r[0]} ${r[1]} ${r[2]} ${r[3]}`.toLowerCase().includes(ql)) : all;
    return [...list].sort((x, y) => {
      const a = x[sort.i], c = y[sort.i];
      if (typeof a === 'string' || typeof c === 'string') return String(a || '').localeCompare(String(c || '')) * sort.dir;
      return ((a ?? -1) - (c ?? -1)) * sort.dir;
    });
  }, [all, ql, sort]);
  const tot = rows.reduce((s, r) => ({ q: s.q + r[4], r: s.r + r[5], st: s.st + (r[6] || 0) }), { q: 0, r: 0, st: 0 });
  const sold = rows.filter(r => r[4] > 0).length;
  const Hd = ({ i, children, left }) => (
    <th onClick={() => setSort(s => ({ i, dir: s.i === i ? -s.dir : (left ? 1 : -1) }))}
        style={{ ...th, position: 'sticky', top: 0, textAlign: left ? 'left' : 'right', cursor: 'pointer',
                 color: sort.i === i ? 'var(--accent)' : 'var(--text2)' }}>{children}</th>
  );
  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text)' }}>
          {num(all.length)} SKUs mapped to {b.finCat}
          <span style={{ fontWeight: 400, color: 'var(--text3)' }}>
            {' '}· {(skus.finCats?.[b.finCat] || []).join(', ')} in the mapping sheet · {num(sold)} sold
            {' '}· sales by order date {skus.dateFrom} → {skus.dateTo}, component level
          </span>
        </div>
        <div style={{ flex: 1 }}/>
        <div style={{ ...ctlBox, padding: '4px 8px' }}>
          <Search size={13} color="var(--text3)"/>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Find a SKU"
            style={{ border: 'none', outline: 'none', background: 'transparent', fontSize: 12, color: 'var(--text)', width: 140 }}/>
        </div>
      </div>
      <div style={{ maxHeight: 340, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 8, background: 'var(--surface)' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>
            <Hd i={0} left>SKU</Hd><Hd i={3} left>Publication marker</Hd>
            <Hd i={4}>Qty sold</Hd><Hd i={5}>Revenue</Hd><Hd i={6}>Inventory available</Hd>
          </tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r[2]}>
                <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', maxWidth: 520 }} title={r[2]}>
                  <span style={{ fontWeight: 600 }}>{r[0] || r[2]}</span>
                  <div style={{ fontSize: 10, color: 'var(--text3)' }}>{r[1] || r[2]}</div>
                </td>
                <td style={{ ...td, textAlign: 'left' }}>{r[3] || '—'}</td>
                <td style={{ ...td, color: r[4] ? 'var(--text)' : 'var(--text3)' }}>{r[4] ? num(Math.round(r[4])) : '—'}</td>
                <td style={{ ...td, fontWeight: 700, color: r[5] ? 'var(--text)' : 'var(--text3)' }} title={rupee(r[5])}>{r[5] ? money(r[5]) : '—'}</td>
                <td style={{ ...td, color: r[6] == null ? 'var(--text3)' : r[6] > 0 ? 'var(--text)' : 'var(--red)', fontWeight: r[6] === 0 ? 700 : 400 }}
                    title={r[6] == null ? 'Not on the inventory sheet' : undefined}>
                  {r[6] == null ? '—' : num(Math.round(r[6]))}
                </td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={5} style={{ ...td, textAlign: 'center', color: 'var(--text3)' }}>No SKUs match</td></tr>}
          </tbody>
          {rows.length > 0 && (
            <tfoot><tr>
              <td style={{ ...td, textAlign: 'left', fontWeight: 800, position: 'sticky', bottom: 0, background: 'var(--surface2)' }} colSpan={2}>Total · {num(rows.length)} SKUs</td>
              <td style={{ ...td, fontWeight: 800, position: 'sticky', bottom: 0, background: 'var(--surface2)' }}>{num(Math.round(tot.q))}</td>
              <td style={{ ...td, fontWeight: 800, position: 'sticky', bottom: 0, background: 'var(--surface2)' }} title={rupee(tot.r)}>{money(tot.r)}</td>
              <td style={{ ...td, fontWeight: 800, position: 'sticky', bottom: 0, background: 'var(--surface2)' }}>{num(Math.round(tot.st))}</td>
            </tr></tfoot>
          )}
        </table>
      </div>
    </div>
  );
}

function BatchTable({ batches, total, onExport, products, skus }) {
  const [openSku, setOpenSku] = useState(null);   // row key whose SKU list is expanded
  const hasSkus = !!skus?.available;
  const skuCount = useMemo(() => {
    const m = {};
    if (hasSkus) Object.entries(skus.finCats || {}).forEach(([fc, cats]) => {
      m[fc] = cats.reduce((s, c) => s + (skus.cats?.[c]?.length || 0), 0);
    });
    return m;
  }, [skus, hasSkus]);
  const [sort, setSort] = useState({ key: 'collection', dir: -1 });
  const [page, setPage] = useState(0);
  const [split, setSplit] = useState(true);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(null);      // row key whose product list is expanded
  useEffect(() => { setPage(0); setOpen(null); setOpenSku(null); }, [batches, sort, q]);
  const hasProducts = !!products?.available;
  const links = products?.links || {}, catalog = products?.catalog || [];

  const offCols = OFFERING_ORDER.filter(o => batches.some(b => b.o[o]));
  const rows = useMemo(() => {
    const ql = q.trim().toLowerCase();
    const list = ql ? batches.filter(b => `${b.batch} ${b.batchId} ${b.exam} ${b.finCat}`.toLowerCase().includes(ql)) : batches;
    const val = (b) => {
      if (sort.key.startsWith('o:')) { const [o, i] = sort.key.slice(2).split('|'); return (b.o[o] || [0, 0])[Number(i)]; }
      if (sort.key === 'avg') return b.enrollments ? b.collection / b.enrollments : 0;
      if (sort.key === 'products') return (b.pa || 0) * 1000 + (b.pi || 0);
      if (sort.key === 'skus') return skuCount[b.finCat] || 0;
      return b[sort.key];
    };
    return [...list].sort((a, b) => {
      const x = val(a), y = val(b);
      if (typeof x === 'number' || typeof y === 'number') return ((x || 0) - (y || 0)) * sort.dir;
      return String(x || '').localeCompare(String(y || '')) * sort.dir;
    });
  }, [batches, sort, q, skuCount]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const shown = rows.slice(page * PAGE, page * PAGE + PAGE);

  const H = ({ k, children, left, title }) => (
    <th style={{ ...th, textAlign: left ? 'left' : 'right', cursor: 'pointer' }} title={title || 'Sort'}
        onClick={() => setSort(s => ({ key: k, dir: s.key === k ? -s.dir : (left ? 1 : -1) }))}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: sort.key === k ? 'var(--accent)' : undefined }}>
        {children}<ArrowUpDown size={10} opacity={sort.key === k ? 1 : 0.4}/>
      </span>
    </th>
  );

  return (
    <Card title="Batch-wise enrollments & collection" height="auto"
      subtitle={`${num(rows.length)} rows (exam × category × batch) · sorted by ${sort.key === 'collection' ? 'collection' : 'your choice'} · click a header to sort`}
      right={<div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ ...ctlBox, padding: '5px 9px' }}>
          <Search size={13} color="var(--text3)"/>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Find in table"
            style={{ border: 'none', outline: 'none', background: 'transparent', fontSize: 12, color: 'var(--text)', width: 130 }}/>
        </div>
        <Seg value={split ? 'split' : 'total'} onChange={v => setSplit(v === 'split')} items={[['split', 'By offering'], ['total', 'Totals only']]}/>
        <ExcelBtn onClick={onExport} label="Excel (all sheets)"/>
      </div>}>
      <div style={{ maxHeight: 560, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr>
            <H k="batch" left>Batch</H>
            {hasSkus && <H k="skus" title="SKUs mapped to this batch's finance category · click a cell to list them with qty sold, revenue and inventory">SKU</H>}
            {hasProducts && <H k="products" title="Products attached to this batch · click a cell to list them">Products</H>}
            {split && offCols.map(o => (
              <React.Fragment key={o}>
                <H k={`o:${o}|0`} title={`${offLabel(o)} enrollments`}>{offLabel(o)} enr.</H>
                <H k={`o:${o}|1`} title={`${offLabel(o)} collection`}>{offLabel(o)} coll.</H>
              </React.Fragment>
            ))}
            <H k="enrollments">Enrollments</H>
            <H k="collection">Collection</H>
            <H k="avg">Avg ticket</H>
            <th style={th}>Share</th>
            <H k="exam" left>Exam</H>
            <H k="finCat" left>Finance category</H>
            <H k="batchType" left>Type</H>
            <H k="mode" left>Mode</H>
            <H k="status" left>Status</H>
            <H k="language" left>Language</H>
            <H k="start" left>Start</H>
            <H k="end" left>End</H>
          </tr></thead>
          <tbody>
            {shown.map((b, i) => {
              const rowKey = `${b.batchId}|${b.exam}|${b.finCat}|${i}`;
              const list = links[b.batchId] || [];
              const isOpen = open === rowKey;
              return (
              <React.Fragment key={rowKey}>
              <tr>
                <td style={{ ...td, textAlign: 'left', fontWeight: 600, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }}
                    title={`${b.batch}\nID ${b.batchId}\nCreated ${b.created || '—'} · sales ${b.firstSale} → ${b.lastSale}`}>
                  {b.batch}
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>{b.batchId}</div>
                </td>
                {hasSkus && (
                  <td style={td}>
                    {skuCount[b.finCat] ? (
                      <button onClick={() => setOpenSku(openSku === rowKey ? null : rowKey)}
                        title={`Show the SKUs mapped to ${b.finCat} with qty sold, revenue and inventory`}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 700, padding: '2px 8px',
                                 borderRadius: 10, cursor: 'pointer', border: '1px solid var(--border)',
                                 background: openSku === rowKey ? 'var(--accent)' : 'var(--accent-soft)',
                                 color: openSku === rowKey ? '#fff' : 'var(--accent)' }}>
                        {num(skuCount[b.finCat])} SKUs
                        <ChevronDown size={11} style={{ transform: openSku === rowKey ? 'rotate(180deg)' : 'none' }}/>
                      </button>
                    ) : (
                      <span style={{ fontSize: 11, color: 'var(--text3)' }} title="No SKUs are mapped to this finance category in the mapping sheet">—</span>
                    )}
                  </td>
                )}
                {hasProducts && (
                  <td style={td}>
                    {list.length ? (
                      <button onClick={() => setOpen(isOpen ? null : rowKey)} title="Show the products attached to this batch"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 700, padding: '2px 8px',
                                 borderRadius: 10, cursor: 'pointer', border: '1px solid var(--border)',
                                 background: b.pa ? 'var(--green-bg)' : 'var(--yellow-bg)', color: b.pa ? 'var(--green)' : 'var(--text)' }}>
                        {b.pa ? `${b.pa} active` : ''}{b.pa && b.pi ? ' · ' : ''}{b.pi ? `${b.pi} invisible` : ''}
                        <ChevronDown size={11} style={{ transform: isOpen ? 'rotate(180deg)' : 'none' }}/>
                      </button>
                    ) : (
                      <span style={{ fontSize: 11, fontWeight: 700, color: b.pl === 'No products' ? 'var(--red)' : 'var(--text3)' }}>
                        {b.pl === 'No products' ? 'None' : (b.pl || '—')}
                      </span>
                    )}
                  </td>
                )}
                {split && offCols.map(o => {
                  const [en, co] = b.o[o] || [0, 0];
                  return (
                    <React.Fragment key={o}>
                      <td style={{ ...td, color: en ? 'var(--text)' : 'var(--text3)' }}>{en ? num(en) : '—'}</td>
                      <td style={{ ...td, color: co ? 'var(--text)' : 'var(--text3)' }} title={rupee(co)}>{co ? money(co) : '—'}</td>
                    </React.Fragment>
                  );
                })}
                <td style={{ ...td, fontWeight: 700 }}>{num(b.enrollments)}</td>
                <td style={{ ...td, fontWeight: 700 }} title={rupee(b.collection)}>{money(b.collection)}</td>
                <td style={td}>{rupee(b.enrollments ? b.collection / b.enrollments : 0)}</td>
                <td style={td}>{pct(b.collection, total).toFixed(2)}%</td>
                <td style={{ ...td, textAlign: 'left' }}>{b.exam}</td>
                <td style={{ ...td, textAlign: 'left' }}>{b.finCat}</td>
                <td style={{ ...td, textAlign: 'left' }}>{b.batchType}</td>
                <td style={{ ...td, textAlign: 'left' }}>
                  <span style={{ fontSize: 10.5, fontWeight: 700, padding: '1px 7px', borderRadius: 10,
                                 background: b.mode === 'paid' ? 'var(--green-bg)' : 'var(--surface2)',
                                 color: b.mode === 'paid' ? 'var(--green)' : 'var(--text2)' }}>{b.mode}</span>
                </td>
                <td style={{ ...td, textAlign: 'left', color: b.status === 'Active' ? 'var(--text)' : 'var(--text3)' }}>{b.status}</td>
                <td style={{ ...td, textAlign: 'left' }}>{b.language}</td>
                <td style={{ ...td, textAlign: 'left' }}>{b.start || '—'}</td>
                <td style={{ ...td, textAlign: 'left' }}>{b.end || '—'}</td>
              </tr>
              {openSku === rowKey && (
                <tr>
                  <td colSpan={40} style={{ padding: '10px 14px', background: 'var(--surface2)', borderBottom: '1px solid var(--border)' }}>
                    {/* The table scrolls sideways; keep the panel inside the visible width. */}
                    <div style={{ position: 'sticky', left: 14, width: 'min(1100px, calc(100vw - 420px))', minWidth: 520 }}>
                      <SkuPanel b={b} skus={skus}/>
                    </div>
                  </td>
                </tr>
              )}
              {isOpen && (
                <tr>
                  <td colSpan={40} style={{ padding: '10px 14px', background: 'var(--surface2)', borderBottom: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11.5, fontWeight: 700, marginBottom: 6, color: 'var(--text)' }}>
                      {list.length} product{list.length === 1 ? '' : 's'} attached to {b.batch}
                      <span style={{ fontWeight: 400, color: 'var(--text3)' }}>
                        {b.ll ? ` · last linked ${b.ll}` : ''}{b.av ? ` · add-ons ${b.av === 'true' ? 'visible' : 'hidden'} on the batch` : ''}
                      </span>
                    </div>
                    <table style={{ borderCollapse: 'collapse', minWidth: 560 }}>
                      <thead><tr>
                        {['Product', 'Attached as', 'Package type', 'Status'].map(h => (
                          <th key={h} style={{ ...th, position: 'static', textAlign: 'left', background: 'transparent' }}>{h}</th>))}
                        <th style={{ ...th, position: 'static', background: 'transparent' }}>Price</th>
                      </tr></thead>
                      <tbody>
                        {list.map(([seg, type, st, ix, sp], j) => (
                          <tr key={j}>
                            <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', maxWidth: 520 }} title={catalog[ix]?.[1]}>{catalog[ix]?.[0] || catalog[ix]?.[1]}</td>
                            <td style={{ ...td, textAlign: 'left' }}>{segLabel(seg)}</td>
                            <td style={{ ...td, textAlign: 'left' }}>{type || '—'}</td>
                            <td style={{ ...td, textAlign: 'left' }}><StatusPill status={st}/></td>
                            <td style={td}>{sp == null ? '—' : rupee(sp)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
              </React.Fragment>
              );
            })}
            {!shown.length && <tr><td colSpan={30} style={{ ...td, textAlign: 'center', color: 'var(--text3)' }}>No batches for these filters</td></tr>}
          </tbody>
        </table>
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, fontSize: 12, color: 'var(--text2)', flexWrap: 'wrap', gap: 8 }}>
        <span>{rows.length ? `${num(page * PAGE + 1)}–${num(Math.min(rows.length, (page + 1) * PAGE))} of ${num(rows.length)}` : '0 rows'}</span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button disabled={page === 0} onClick={() => setPage(0)} style={pgBtn(page === 0)}>« First</button>
          <button disabled={page === 0} onClick={() => setPage(p => p - 1)} style={pgBtn(page === 0)}>‹ Prev</button>
          <span style={{ padding: '4px 6px' }}>Page {page + 1} / {pages}</span>
          <button disabled={page >= pages - 1} onClick={() => setPage(p => p + 1)} style={pgBtn(page >= pages - 1)}>Next ›</button>
          <button disabled={page >= pages - 1} onClick={() => setPage(pages - 1)} style={pgBtn(page >= pages - 1)}>Last »</button>
        </div>
      </div>
    </Card>
  );
}
const pgBtn = (dis) => ({ padding: '4px 10px', borderRadius: 7, fontSize: 11.5, fontWeight: 600, cursor: dis ? 'default' : 'pointer',
                          border: '1px solid var(--border)', background: 'var(--surface2)', color: dis ? 'var(--text3)' : 'var(--text)' });
