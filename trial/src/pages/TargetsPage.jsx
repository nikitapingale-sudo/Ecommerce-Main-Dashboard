import React, { useState, useEffect, useMemo, useRef } from 'react';
import { BarChart, Bar, ResponsiveContainer, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from 'recharts';
import { Download } from 'lucide-react';
import { KPI, KPIGrid, Card, InsightBar } from '../components/UI';
import { fetchTargets, fullMoney, downloadWorkbook } from '../utils/dataEngine';

/* ── Target vs Achieved ───────────────────────────────────────────────────────
   FY27 plan (Apr 2026 → Mar 2027) from scripts/targets.csv, beside the revenue
   actually booked against each planning category.

   "Publication books" is Authored + Non Authored together; the rest map one to
   one. The mapping lives in scripts/targets.py and is shared with the 9 AM
   mailer, so the emailed figure and this page cannot drift apart.

   Two percentages, because they answer different questions:
     Achieved %  — revenue against the WHOLE month's target
     Pace %      — revenue against the target pro-rated to the days of that
                   month the current filter actually covers, i.e. "on track?"
   Both read low while recent days are still filling in — orders keep landing
   for about a week after the order date.
──────────────────────────────────────────────────────────────────────────────*/

const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const monthLabel = (m) => `${MON[Number(m.slice(5, 7)) - 1]}-${m.slice(2, 4)}`;

const cr = (v) => `₹${(Number(v) || 0).toFixed(2)} Cr`;
const pct1 = (v) => (v === null || v === undefined || !isFinite(v)) ? '—' : `${v.toFixed(1)}%`;

// Channel buckets. Categorical identity → the house palette's fixed slots, in
// order, never cycled. Shopify is its own column (7 Oct 2026); everything that
// is not the storefront, B2B or Shopify is 3P.
const CH = { store: 'var(--series-1)', b2b: 'var(--series-2)',
             shopify: 'var(--series-4)', tp: 'var(--series-3)' };
const CH_LABEL = { store: 'PW_Store', b2b: 'B2B', shopify: 'Shopify', tp: '3P' };

// A colour chip beside the column name, so the table and the stacked bars are
// read as the same three series without relying on memory.
function ChDot({ k }) {
  return <span style={{ display:'inline-block', width:7, height:7, borderRadius:2,
                        background: CH[k], marginRight:5, verticalAlign:'middle' }}/>;
}

// Status colours are reserved for meaning, and never carry it alone — every
// use below is paired with the number itself or an explicit label.
const paceColor = (p) => (p === null || !isFinite(p)) ? 'var(--text3)'
  : p >= 100 ? 'var(--st-good)' : p >= 85 ? 'var(--st-warning)' : 'var(--st-critical)';

/* Excel export ───────────────────────────────────────────────────────────────
   Exports carry NUMBERS, not the formatted "₹12.37 Cr" strings on screen, so
   the file can be summed and pivoted in Excel. Units live in the column names.
   Percentages go out as plain numbers (73.9 = 73.9%), matching how the planning
   sheet already holds them. */
const xn = (v, dp = 2) =>
  (v === null || v === undefined || !isFinite(v)) ? '' : Number(Number(v).toFixed(dp));

function ExportButton({ label = 'Excel', onClick }) {
  return (
    <button onClick={onClick} title="Download this table as an Excel file"
      style={{ display:'inline-flex', alignItems:'center', gap:6, fontSize:11.5, fontWeight:700,
               padding:'5px 11px', borderRadius:'var(--r)', background:'var(--surface2)',
               border:'1px solid var(--border)', color:'var(--text2)' }}>
      <Download size={13}/>{label}
    </button>
  );
}

// One row-builder per table, shared by the per-card buttons and "Download all",
// so a sheet can never disagree with the table it came from.
const catSheet = (rows, tot) => ([
  ...rows.map(r => ({
    'Category': r.category,
    'Material types': r.types.join(' + '),
    'Target (Cr)': xn(r.target), 'Achieved (Cr)': xn(r.achieved),
    'PW_Store (Cr)': xn(r.store), 'B2B (Cr)': xn(r.b2b),
    'Shopify (Cr)': xn(r.shopify), '3P (Cr)': xn(r.tp),
    'Gap (Cr)': xn(r.gap), 'Achieved %': xn(r.achievedPct, 1), 'Pace %': xn(r.pacePct, 1),
    'Full-year target (Cr)': xn(r.fyTarget), 'FY booked %': xn(r.fyPct, 1),
  })),
  { 'Category': 'TOTAL', 'Material types': '',
    'Target (Cr)': xn(tot.target), 'Achieved (Cr)': xn(tot.achieved),
    'PW_Store (Cr)': xn(tot.store), 'B2B (Cr)': xn(tot.b2b),
    'Shopify (Cr)': xn(tot.shopify), '3P (Cr)': xn(tot.tp),
    'Gap (Cr)': xn(tot.gap), 'Achieved %': xn(tot.achievedPct, 1), 'Pace %': xn(tot.pacePct, 1),
    'Full-year target (Cr)': xn(tot.fyTarget), 'FY booked %': xn(tot.fyPct, 1) },
]);

const monthSheet = (monthRows, catLabel) => monthRows.map(r => ({
  'Month': r.label, 'Category': catLabel, 'In date filter': r.inView ? 'Yes' : 'No',
  'Target (Cr)': xn(r.target),
  'Achieved (Cr)': r.inView ? xn(r.achieved) : '',
  'PW_Store (Cr)': r.inView ? xn(r.store) : '',
  'B2B (Cr)': r.inView ? xn(r.b2b) : '',
  'Shopify (Cr)': r.inView ? xn(r.shopify) : '',
  '3P (Cr)': r.inView ? xn(r.tp) : '',
  'Gap (Cr)': r.inView ? xn(r.gap) : '',
  'Achieved %': r.inView ? xn(r.achievedPct, 1) : '',
  'Pace %': r.inView ? xn(r.pacePct, 1) : '',
  'Days covered': r.inView ? r.days : '', 'Days in month': r.inView ? r.daysInMonth : '',
}));

function Th({ children, right }) {
  return <th style={{ textAlign: right ? 'right' : 'left', padding: '9px 12px', fontSize: 10,
                      fontWeight: 700, color: 'var(--text2)', textTransform: 'uppercase',
                      letterSpacing: '.07em', borderBottom: '1px solid var(--border)',
                      background: 'var(--surface2)', whiteSpace: 'nowrap' }}>{children}</th>;
}
function Td({ children, right, bold, color, dim }) {
  return <td style={{ textAlign: right ? 'right' : 'left', padding: '8px 12px', fontSize: 12.5,
                      fontWeight: bold ? 700 : 500, color: color || (dim ? 'var(--text2)' : 'var(--text)'),
                      fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
                      borderBottom: '1px solid var(--border)' }}>{children}</td>;
}

/* A share bar reading achieved against target. Capped at 100% wide so an
   over-achievement does not run outside the cell; the number beside it carries
   the real value. */
function ProgressCell({ pct }) {
  const w = Math.max(0, Math.min(100, pct || 0));
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 120 }}>
      <div style={{ flex: 1, height: 6, borderRadius: 3, background: 'var(--surface2)', overflow: 'hidden' }}>
        <div style={{ width: `${w}%`, height: '100%', borderRadius: 3, background: paceColor(pct) }}/>
      </div>
      <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text2)',
                     fontVariantNumeric: 'tabular-nums', minWidth: 46, textAlign: 'right' }}>
        {pct1(pct)}
      </span>
    </div>
  );
}

const TT = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  return (
    <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8,
                  padding: '10px 14px', fontSize: 11.5, boxShadow: 'var(--shadow2)' }}>
      <div style={{ color: 'var(--accent)', fontWeight: 700, marginBottom: 5 }}>{label}</div>
      {payload.map((p, i) => (
        <div key={i} style={{ color: 'var(--text2)', marginBottom: 2 }}>
          {p.name}: <b style={{ color: 'var(--text)' }}>{cr(p.value)}</b>
        </div>
      ))}
    </div>
  );
};

/* ── Month drill-through ──────────────────────────────────────────────────────
   One row per planning category for the clicked month: last month beside this
   month, the 1P / B2B / 3P split, the storefront's share, and where the month
   lands if the rest of it runs at the rate booked so far.

   Projection = achieved ÷ days covered × days in the month. It is a run-rate,
   not a forecast: it assumes the remaining days look like the ones already in,
   and it inherits the fact that recent days are still filling in — so early in
   a month it reads LOW rather than high.
──────────────────────────────────────────────────────────────────────────────*/
// Shared by the drill card and "Download all" so the sheet and the screen are
// built from one calculation.
function buildDrill(month, prevMonth, rows, coverage) {
  const cov = (coverage || {})[month] || {};
  const days = cov.days || 0, dim = cov.daysInMonth || 0;
  const mk = (r) => {
    const c = r.byMonth[month] || {};
    const p = prevMonth ? (r.byMonth[prevMonth] || null) : null;
    const target = c.target || 0, achieved = c.achieved || 0;
    const projected = days ? achieved / days * dim : null;
    return {
      category: r.category, types: r.types,
      prevTarget: p ? (p.target || 0) : null,
      prevAchieved: p ? (p.achieved || 0) : null,
      target, achieved,
      achPct: target ? achieved / target * 100 : null,
      store: c.store || 0, b2b: c.b2b || 0,
      shopify: c.shopify || 0, tp: c.tp || 0,
      storeShare: achieved ? (c.store || 0) / achieved * 100 : null,
      projected,
      projPct: (projected !== null && target) ? projected / target * 100 : null,
    };
  };
  const list = rows.map(mk);
  const sum = (k) => list.reduce((s, r) => s + (r[k] || 0), 0);
  const anyPrev = list.some(r => r.prevTarget !== null);
  const t = {
    target: sum('target'), achieved: sum('achieved'),
    prevTarget: anyPrev ? sum('prevTarget') : null,
    prevAchieved: anyPrev ? sum('prevAchieved') : null,
    store: sum('store'), b2b: sum('b2b'), shopify: sum('shopify'),
    tp: sum('tp'), projected: sum('projected'),
  };
  t.achPct = t.target ? t.achieved / t.target * 100 : null;
  t.storeShare = t.achieved ? t.store / t.achieved * 100 : null;
  t.projPct = t.target ? t.projected / t.target * 100 : null;
  return { list, t, days, dim };
}

const drillSheet = (month, prevMonth, rows, coverage) => {
  const { list, t, days, dim } = buildDrill(month, prevMonth, rows, coverage);
  const pl = prevMonth ? monthLabel(prevMonth) : 'Prev';
  const ml = monthLabel(month);
  const row = (r, name, types) => ({
    'Product material type': name, 'Material types': types,
    [`${pl} target (Cr)`]: r.prevTarget === null ? '' : xn(r.prevTarget),
    [`${pl} achieved (Cr)`]: r.prevAchieved === null ? '' : xn(r.prevAchieved),
    [`${ml} target (Cr)`]: xn(r.target), [`${ml} achieved (Cr)`]: xn(r.achieved),
    '% achievement': xn(r.achPct, 1),
    '1P PW_Store (Cr)': xn(r.store), 'B2B (Cr)': xn(r.b2b),
    'Shopify (Cr)': xn(r.shopify), '3P (Cr)': xn(r.tp),
    'PW_Store share %': xn(r.storeShare, 1),
    [`Projected ${dim}-day (Cr)`]: r.projected === null ? '' : xn(r.projected),
    'Projection % vs target': xn(r.projPct, 1),
    'Days covered': days, 'Days in month': dim,
  });
  return [...list.map(r => row(r, r.category, r.types.join(' + '))), row(t, 'TOTAL', '')];
};

function MonthDrill({ month, prevMonth, rows, coverage, onClose }) {
  const { list, t, days, dim } = buildDrill(month, prevMonth, rows, coverage);

  const Row = ({ r, total }) => (
    <tr style={total ? { background: 'var(--surface2)' } : undefined}>
      <Td bold={total}>
        {total ? 'TOTAL' : r.category}
        {!total && <div style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 500 }}>{r.types.join(' + ')}</div>}
      </Td>
      <Td right dim>{r.prevTarget === null ? '—' : cr(r.prevTarget)}</Td>
      <Td right dim>{r.prevAchieved === null ? '—' : cr(r.prevAchieved)}</Td>
      <Td right dim={!total} bold={total}>{cr(r.target)}</Td>
      <Td right bold>{cr(r.achieved)}</Td>
      <Td right bold color={paceColor(r.achPct)}>{pct1(r.achPct)}</Td>
      <Td right dim={!total} bold={total}>{cr(r.store)}</Td>
      <Td right dim={!total} bold={total}>{cr(r.b2b)}</Td>
      <Td right dim={!total} bold={total}>{cr(r.shopify)}</Td>
      <Td right dim={!total} bold={total}>{cr(r.tp)}</Td>
      <Td right bold>{pct1(r.storeShare)}</Td>
      <Td right dim={!total} bold={total}>{r.projected === null ? '—' : cr(r.projected)}</Td>
      <Td right bold color={paceColor(r.projPct)}>{pct1(r.projPct)}</Td>
    </tr>
  );

  return (
    <Card height="auto"
      title={`🔍 ${monthLabel(month)} — category detail`}
      subtitle={`${days} of ${dim} days covered${prevMonth ? ` · previous month: ${monthLabel(prevMonth)}` : ' · no previous month in FY27'} · ₹ crore`}
      right={
        <div style={{ display: 'flex', gap: 8 }}>
          <ExportButton onClick={() => downloadWorkbook(
            { [`${monthLabel(month)} detail`]: drillSheet(month, prevMonth, rows, coverage) },
            `PW_target_vs_achieved_${month}_detail`)}/>
          <button onClick={onClose} style={{ fontSize: 11.5, fontWeight: 700, padding: '5px 11px',
                  borderRadius: 'var(--r)', background: 'var(--surface2)',
                  border: '1px solid var(--border)', color: 'var(--text2)' }}>Close ✕</button>
        </div>
      }>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 1080 }}>
          <thead>
            <tr>
              <Th>Product material type</Th>
              <Th right>{prevMonth ? `${monthLabel(prevMonth)} target` : 'Prev target'}</Th>
              <Th right>{prevMonth ? `${monthLabel(prevMonth)} achieved` : 'Prev achieved'}</Th>
              <Th right>{monthLabel(month)} target</Th>
              <Th right>{monthLabel(month)} achieved</Th>
              <Th right>% achievement</Th>
              <Th right><ChDot k="store"/> 1P (PW_Store)</Th>
              <Th right><ChDot k="b2b"/> B2B</Th>
              <Th right><ChDot k="shopify"/> Shopify</Th>
              <Th right><ChDot k="tp"/> 3P</Th>
              <Th right>PW_Store share</Th>
              <Th right>Projected ({dim}-day)</Th>
              <Th right>Projection % vs target</Th>
            </tr>
          </thead>
          <tbody>
            {list.map(r => <Row key={r.category} r={r}/>)}
            <Row r={t} total/>
          </tbody>
        </table>
      </div>
      <div style={{ fontSize: 10.5, color: 'var(--text3)', marginTop: 8 }}>
        Projected = achieved ÷ {days} days covered × {dim} days in the month — a run-rate, not a forecast.
        It assumes the rest of the month matches what is already booked, and orders keep arriving for about
        a week after the order date, so a projection taken mid-month understates rather than overstates.
      </div>
    </Card>
  );
}

export default function TargetsPage({ data, filters }) {
  const [ta, setTa] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [cat, setCat] = useState('All categories');
  const [drillMonth, setDrillMonth] = useState(null);
  const reqId = useRef(0);
  const drillRef = useRef(null);

  // Clicking a month scrolls its detail into view — the table it was clicked
  // from can be long enough to push the card off screen otherwise.
  useEffect(() => {
    if (drillMonth && drillRef.current) {
      drillRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [drillMonth]);

  useEffect(() => {
    const my = ++reqId.current;
    setLoading(true); setError(null);
    fetchTargets(filters)
      .then(res => { if (my === reqId.current) { setTa(res); setLoading(false); } })
      .catch(err => { if (my === reqId.current) { setError(err.message || String(err)); setLoading(false); } });
  }, [filters]);

  const view = useMemo(() => {
    if (!ta) return null;
    const cov = ta.coverage || {};
    // Only months the current filter actually reaches are scored. Scoring a
    // month with no data in view would report a 0% miss against a live target.
    const inView = ta.months.filter(m => (cov[m]?.days || 0) > 0);
    const frac = (m) => {
      const c = cov[m];
      if (!c || !c.daysInMonth) return 0;
      return Math.min(1, c.days / c.daysInMonth);
    };
    const partial = inView.filter(m => frac(m) < 1);

    const rows = ta.rows.map(r => {
      const byMonth = Object.fromEntries(r.cells.map(c => [c.month, c]));
      let target = 0, achieved = 0, prorated = 0, store = 0, b2b = 0, shopify = 0, tp = 0;
      inView.forEach(m => {
        const c = byMonth[m] || {};
        target   += c.target || 0;
        achieved += c.achieved || 0;
        store    += c.store || 0;
        b2b      += c.b2b || 0;
        shopify  += c.shopify || 0;
        tp       += c.tp || 0;
        prorated += (c.target || 0) * frac(m);
      });
      const fyTarget = r.cells.reduce((s, c) => s + (c.target || 0), 0);
      return {
        category: r.category, types: r.types, byMonth,
        target, achieved, prorated, fyTarget, store, b2b, shopify, tp,
        achievedPct: target ? achieved / target * 100 : null,
        pacePct: prorated ? achieved / prorated * 100 : null,
        gap: achieved - target,
        fyPct: fyTarget ? achieved / fyTarget * 100 : null,
      };
    });

    const tot = rows.reduce((a, r) => ({
      target: a.target + r.target, achieved: a.achieved + r.achieved,
      prorated: a.prorated + r.prorated, fyTarget: a.fyTarget + r.fyTarget,
      store: a.store + r.store, b2b: a.b2b + r.b2b,
      shopify: a.shopify + r.shopify, tp: a.tp + r.tp,
    }), { target: 0, achieved: 0, prorated: 0, fyTarget: 0,
          store: 0, b2b: 0, shopify: 0, tp: 0 });
    tot.achievedPct = tot.target ? tot.achieved / tot.target * 100 : null;
    tot.pacePct = tot.prorated ? tot.achieved / tot.prorated * 100 : null;
    tot.gap = tot.achieved - tot.target;
    tot.fyPct = tot.fyTarget ? tot.achieved / tot.fyTarget * 100 : null;

    // Month rows for the selected category (or every category summed).
    const picked = cat === 'All categories' ? rows : rows.filter(r => r.category === cat);
    const monthRows = ta.months.map(m => {
      const sum = (k) => picked.reduce((s, r) => s + (r.byMonth[m]?.[k] || 0), 0);
      const target = sum('target'), achieved = sum('achieved');
      const f = frac(m);
      const prorated = target * f;
      return {
        month: m, label: monthLabel(m), target, achieved,
        store: sum('store'), b2b: sum('b2b'), shopify: sum('shopify'), tp: sum('tp'),
        inView: (cov[m]?.days || 0) > 0,
        days: cov[m]?.days || 0, daysInMonth: cov[m]?.daysInMonth || 0, frac: f,
        achievedPct: target ? achieved / target * 100 : null,
        pacePct: prorated ? achieved / prorated * 100 : null,
        gap: achieved - target,
      };
    });

    return { rows, tot, monthRows, inView, partial, coverage: cov, months: ta.months,
             maxDate: ta.dataMaxDate, fy: ta.fy };
  }, [ta, cat]);

  if (loading) return <Msg title="Loading the FY27 plan…" spinner/>;
  if (error)   return <Msg title="Could not load targets" sub={error} tone="error"/>;
  if (!view || !view.rows.length) return <Msg title="No targets configured" sub="scripts/targets.csv is missing or empty."/>;

  const { rows, tot, monthRows, inView, partial } = view;
  const chartRows = monthRows.filter(r => r.inView);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <InsightBar items={[
        { icon: '🎯', value: cr(tot.fyTarget), label: `${view.fy} full-year target` },
        { icon: '📈', value: pct1(tot.fyPct), label: 'of the full year booked so far' },
        { icon: tot.pacePct >= 100 ? '✅' : '⚠️', value: pct1(tot.pacePct),
          label: 'pace against the months in view', tone: tot.pacePct >= 100 ? 'good' : 'bad' },
      ]}/>

      {/* Where the achieved figure came from. Same three series as the table
          and the stacked bars, with the share each carries. */}
      <Card title="📡 Achieved by channel" height="auto"
            subtitle={`PW_Store + B2B + 3P = the ${cr(tot.achieved)} achieved. 3P is every marketplace channel — everything that is not the storefront or B2B.`}
            right={
              /* One workbook, one sheet per table on the page — including the
                 open month drill-through, if there is one. */
              <ExportButton label="Download all tables" onClick={() => {
                const sheets = {
                  'By category': catSheet(rows, tot),
                  'Month by month': monthSheet(monthRows, cat),
                  'Achieved by channel': [
                    { 'Channel': 'PW_Store', 'Achieved (Cr)': xn(tot.store),
                      '% of achieved': xn(tot.achieved ? tot.store / tot.achieved * 100 : null, 1) },
                    { 'Channel': 'B2B', 'Achieved (Cr)': xn(tot.b2b),
                      '% of achieved': xn(tot.achieved ? tot.b2b / tot.achieved * 100 : null, 1) },
                    { 'Channel': 'Shopify', 'Achieved (Cr)': xn(tot.shopify),
                      '% of achieved': xn(tot.achieved ? tot.shopify / tot.achieved * 100 : null, 1) },
                    { 'Channel': '3P', 'Achieved (Cr)': xn(tot.tp),
                      '% of achieved': xn(tot.achieved ? tot.tp / tot.achieved * 100 : null, 1) },
                    { 'Channel': 'TOTAL', 'Achieved (Cr)': xn(tot.achieved), '% of achieved': 100 },
                  ],
                };
                if (drillMonth) {
                  const i = view.months.indexOf(drillMonth);
                  sheets[`${monthLabel(drillMonth)} detail`] =
                    drillSheet(drillMonth, i > 0 ? view.months[i - 1] : null, rows, view.coverage);
                }
                downloadWorkbook(sheets, `PW_target_vs_achieved_${view.fy}`);
              }}/>
            }>
        <div style={{ display: 'flex', height: 14, borderRadius: 7, overflow: 'hidden', gap: 2, marginBottom: 10 }}>
          {['store', 'b2b', 'shopify', 'tp'].map(k => (
            tot[k] > 0 && <div key={k} title={`${CH_LABEL[k]} ${cr(tot[k])}`}
              style={{ width: `${tot.achieved ? tot[k] / tot.achieved * 100 : 0}%`, background: CH[k] }}/>
          ))}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18 }}>
          {['store', 'b2b', 'shopify', 'tp'].map(k => (
            <div key={k} style={{ minWidth: 130 }}>
              <div style={{ fontSize: 11, color: 'var(--text3)', fontWeight: 700 }}>
                <ChDot k={k}/>{CH_LABEL[k]}
              </div>
              <div style={{ fontFamily: 'var(--serif)', fontSize: 19, fontWeight: 800, color: 'var(--text)' }}>
                {cr(tot[k])}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text3)' }}>
                {pct1(tot.achieved ? tot[k] / tot.achieved * 100 : null)} of achieved
              </div>
            </div>
          ))}
        </div>
      </Card>

      <KPIGrid>
        <KPI icon="🎯" label="Target (months in view)" value={cr(tot.target)}
             sub={inView.length ? `${monthLabel(inView[0])} → ${monthLabel(inView[inView.length - 1])}` : '—'}
             color="var(--series-7)" exact={fullMoney(tot.target * 1e7)}/>
        <KPI icon="💰" label="Achieved" value={cr(tot.achieved)}
             sub="revenue on the current filters" color="var(--series-3)"
             exact={fullMoney(tot.achieved * 1e7)}/>
        <KPI icon="📊" label="Achieved %" value={pct1(tot.achievedPct)}
             sub="against the whole of those months" color="var(--series-1)"/>
        <KPI icon="⚖️" label="Gap" value={cr(tot.gap)}
             sub={tot.gap >= 0 ? 'ahead of target' : 'behind target'}
             color={tot.gap >= 0 ? 'var(--st-good)' : 'var(--st-critical)'}
             exact={fullMoney(Math.abs(tot.gap) * 1e7)}/>
      </KPIGrid>

      {!!partial.length && (
        <div style={{ fontSize: 11.5, color: 'var(--text2)', background: 'var(--yellow-bg)',
                      border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: '9px 12px' }}>
          <b>{partial.map(monthLabel).join(', ')} {partial.length > 1 ? 'are' : 'is'} only part-covered
          by the current date filter</b> — Achieved % compares part of a month against a whole month's
          target, so read the Pace column for those rows. Recent days also keep filling in for about a
          week after the order date, which holds both figures down.
        </div>
      )}

      {/* ── By category ── */}
      <Card title="🎯 Target vs Achieved — by category" height="auto"
            subtitle={`${view.fy} plan · ₹ crore · months in view: ${inView.map(monthLabel).join(', ') || 'none'}`}
            right={<ExportButton onClick={() => downloadWorkbook(
              { 'By category': catSheet(rows, tot) }, 'PW_target_vs_achieved_by_category')}/>}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 640 }}>
            <thead>
              <tr>
                <Th>Category</Th>
                <Th right>Target</Th>
                <Th right>Achieved</Th>
                <Th right><ChDot k="store"/> PW_Store</Th>
                <Th right><ChDot k="b2b"/> B2B</Th>
                <Th right><ChDot k="shopify"/> Shopify</Th>
                <Th right><ChDot k="tp"/> 3P</Th>
                <Th right>Gap</Th>
                <Th>Achieved %</Th>
                <Th right>Pace %</Th>
                <Th right>Full-year target</Th>
                <Th right>FY booked %</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.category}>
                  <Td>
                    {r.category}
                    <div style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 500 }}>{r.types.join(' + ')}</div>
                  </Td>
                  <Td right dim>{cr(r.target)}</Td>
                  <Td right bold>{cr(r.achieved)}</Td>
                  <Td right dim>{cr(r.store)}</Td>
                  <Td right dim>{cr(r.b2b)}</Td>
                  <Td right dim>{cr(r.shopify)}</Td>
                  <Td right dim>{cr(r.tp)}</Td>
                  <Td right color={r.gap >= 0 ? 'var(--st-good)' : 'var(--st-critical)'}>
                    {r.gap >= 0 ? '+' : ''}{r.gap.toFixed(2)}
                  </Td>
                  <td style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)' }}>
                    <ProgressCell pct={r.achievedPct}/>
                  </td>
                  <Td right bold color={paceColor(r.pacePct)}>{pct1(r.pacePct)}</Td>
                  <Td right dim>{cr(r.fyTarget)}</Td>
                  <Td right dim>{pct1(r.fyPct)}</Td>
                </tr>
              ))}
              <tr style={{ background: 'var(--surface2)' }}>
                <Td bold>TOTAL</Td>
                <Td right bold>{cr(tot.target)}</Td>
                <Td right bold>{cr(tot.achieved)}</Td>
                <Td right bold>{cr(tot.store)}</Td>
                <Td right bold>{cr(tot.b2b)}</Td>
                <Td right bold>{cr(tot.shopify)}</Td>
                <Td right bold>{cr(tot.tp)}</Td>
                <Td right bold color={tot.gap >= 0 ? 'var(--st-good)' : 'var(--st-critical)'}>
                  {tot.gap >= 0 ? '+' : ''}{tot.gap.toFixed(2)}
                </Td>
                <td style={{ padding: '8px 12px' }}><ProgressCell pct={tot.achievedPct}/></td>
                <Td right bold color={paceColor(tot.pacePct)}>{pct1(tot.pacePct)}</Td>
                <Td right bold>{cr(tot.fyTarget)}</Td>
                <Td right bold>{pct1(tot.fyPct)}</Td>
              </tr>
            </tbody>
          </table>
        </div>
      </Card>

      {/* ── Month by month ── */}
      <Card title="📅 Month by month" height="auto"
            subtitle="Target and achieved per month, ₹ crore. Click a month — a bar or a row — for the full category breakdown. Months outside the date filter are greyed."
            right={
              <div style={{ display:'flex', gap:8, alignItems:'center', flexWrap:'wrap' }}>
                {/* A select rather than a tab strip: seven category names do not
                    fit across a phone, and a tab row does not wrap. */}
                <select value={cat} onChange={e => setCat(e.target.value)}
                  style={{ padding:'6px 10px', borderRadius:'var(--r)', border:'1px solid var(--border)',
                           background:'var(--surface)', color:'var(--text)', fontSize:12, fontWeight:600,
                           maxWidth:'100%' }}>
                  {['All categories', ...rows.map(r => r.category)].map(o => <option key={o} value={o}>{o}</option>)}
                </select>
                {/* Exports the months for whichever category is selected, so the
                    file matches what is on screen rather than always "All". */}
                <ExportButton onClick={() => downloadWorkbook(
                  { 'Month by month': monthSheet(monthRows, cat) },
                  `PW_target_vs_achieved_monthly_${cat.replace(/\s+/g, '_')}`)}/>
              </div>
            }>
        {/* Both series are the same measure in the same unit, so they share one
            axis. Never a second y-scale for the percentage — that lives in the
            table below, where it can be read exactly. */}
        <div style={{ height: 260, marginBottom: 6 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chartRows} margin={{ top: 6, right: 8, left: 0, bottom: 0 }} barGap={2}
                      style={{ cursor: 'pointer' }}
                      onClick={(s) => {
                        const hit = chartRows.find(r => r.label === s?.activeLabel);
                        if (hit) setDrillMonth(drillMonth === hit.month ? null : hit.month);
                      }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--grid)" vertical={false}/>
              <XAxis dataKey="label" tick={{ fontSize: 11, fill: 'var(--text3)' }} tickLine={false} axisLine={false}/>
              <YAxis tick={{ fontSize: 11, fill: 'var(--text3)' }} tickLine={false} axisLine={false}
                     width={44} tickFormatter={v => `${v}`}/>
              <Tooltip content={<TT/>} cursor={{ fill: 'var(--surface2)', opacity: .5 }}/>
              <Legend wrapperStyle={{ fontSize: 11 }}/>
              <Bar isAnimationActive={false} dataKey="target" name="Target" fill="var(--text3)" radius={[4,4,0,0]} maxBarSize={26}/>
              {/* Achieved is one bar split by channel, so its height still reads
                  against the target beside it. 2px surface gaps between the
                  segments keep the boundaries legible; only the top segment is
                  rounded so the stack still sits flat on the baseline. */}
              <Bar isAnimationActive={false} dataKey="store" name="PW_Store" stackId="a" fill={CH.store} maxBarSize={26}
                   stroke="var(--surface)" strokeWidth={2}/>
              <Bar isAnimationActive={false} dataKey="b2b"   name="B2B"      stackId="a" fill={CH.b2b}   maxBarSize={26}
                   stroke="var(--surface)" strokeWidth={2}/>
              <Bar isAnimationActive={false} dataKey="shopify" name="Shopify" stackId="a" fill={CH.shopify} maxBarSize={26}
                   stroke="var(--surface)" strokeWidth={2}/>
              <Bar isAnimationActive={false} dataKey="tp"    name="3P"       stackId="a" fill={CH.tp}    maxBarSize={26}
                   radius={[4,4,0,0]} stroke="var(--surface)" strokeWidth={2}/>
            </BarChart>
          </ResponsiveContainer>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 560 }}>
            <thead>
              <tr>
                <Th>Month</Th>
                <Th right>Target</Th>
                <Th right>Achieved</Th>
                <Th right><ChDot k="store"/> PW_Store</Th>
                <Th right><ChDot k="b2b"/> B2B</Th>
                <Th right><ChDot k="shopify"/> Shopify</Th>
                <Th right><ChDot k="tp"/> 3P</Th>
                <Th right>Gap</Th>
                <Th>Achieved %</Th>
                <Th right>Pace %</Th>
                <Th right>Days covered</Th>
              </tr>
            </thead>
            <tbody>
              {monthRows.map(r => (
                <tr key={r.month}
                    onClick={() => r.inView && setDrillMonth(drillMonth === r.month ? null : r.month)}
                    title={r.inView ? `See every category for ${r.label}` : undefined}
                    style={{ opacity: r.inView ? 1 : .45,
                             cursor: r.inView ? 'pointer' : 'default',
                             background: drillMonth === r.month ? 'var(--accent-soft)' : undefined }}>
                  <Td bold>{r.label}</Td>
                  <Td right dim>{cr(r.target)}</Td>
                  <Td right bold>{r.inView ? cr(r.achieved) : '—'}</Td>
                  <Td right dim>{r.inView ? cr(r.store) : '—'}</Td>
                  <Td right dim>{r.inView ? cr(r.b2b) : '—'}</Td>
                  <Td right dim>{r.inView ? cr(r.tp) : '—'}</Td>
                  <Td right color={!r.inView ? 'var(--text3)' : r.gap >= 0 ? 'var(--st-good)' : 'var(--st-critical)'}>
                    {r.inView ? `${r.gap >= 0 ? '+' : ''}${r.gap.toFixed(2)}` : '—'}
                  </Td>
                  <td style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)' }}>
                    {r.inView ? <ProgressCell pct={r.achievedPct}/>
                              : <span style={{ fontSize: 11.5, color: 'var(--text3)' }}>not in the date filter</span>}
                  </td>
                  <Td right bold color={r.inView ? paceColor(r.pacePct) : 'var(--text3)'}>
                    {r.inView ? pct1(r.pacePct) : '—'}
                  </Td>
                  <Td right dim>{r.inView ? `${r.days} / ${r.daysInMonth}` : '—'}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {/* Month drill-through — every category for the clicked month. */}
      {drillMonth && (
        <div ref={drillRef}>
          <MonthDrill
            month={drillMonth}
            /* Previous month only if it is inside FY27 — Apr-26 has none, and a
               blank column is honest where a zero would read as "sold nothing". */
            prevMonth={(() => {
              const i = view.months.indexOf(drillMonth);
              return i > 0 ? view.months[i - 1] : null;
            })()}
            rows={rows}
            coverage={view.coverage}
            onClose={() => setDrillMonth(null)}
          />
        </div>
      )}
    </div>
  );
}

function Msg({ title, sub, spinner, tone }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                  height: '100%', textAlign: 'center', color: 'var(--text3)', gap: 10 }}>
      {spinner && <div className="spin" style={{ width: 28, height: 28, border: '3px solid var(--border)',
                        borderTopColor: 'var(--accent)', borderRadius: '50%' }}/>}
      <div style={{ fontSize: 15, fontWeight: 700, color: tone === 'error' ? 'var(--red)' : 'var(--text)' }}>{title}</div>
      {sub && <div style={{ fontSize: 12, maxWidth: 520 }}>{sub}</div>}
    </div>
  );
}
