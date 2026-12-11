import React, { useMemo, useState } from 'react';
import { LineChart, Line, ResponsiveContainer, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts';
import { Download } from 'lucide-react';
import { KPI, KPIGrid, Card, InsightBar } from '../components/UI';
import { downloadWorkbook } from '../utils/dataEngine';

/* ── PW Store Funnel Analysis ─────────────────────────────────────────────────
   Behavioural funnel from the storefront event stream: page view → listing →
   product page → intent (add-to-bag or buy-now) → place order → proceed to pay
   → successful transaction.

   This is TRAFFIC, not orders. It has no channel or product dimension, so the
   only dashboard filter that applies is the date range — stated on the page so
   nobody reads a filtered Overview and assumes the funnel narrowed with it.

   Totals are DISTINCT USERS across the whole window — a visitor who returns on
   five days counts once, which is what a funnel is asking. That figure comes
   from its own deduplicated query; it cannot be derived by summing daily counts
   (doing so inflated the top of the funnel ~3x and reported conversion at a
   third of its true value). The daily series is per-day distinct users, which
   is the right unit for the trend chart only.
──────────────────────────────────────────────────────────────────────────────*/

const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const shortDate = (s) => (typeof s === 'string' && s.length >= 10)
  ? `${Number(s.slice(8, 10))}-${MON[Number(s.slice(5, 7)) - 1]}` : s;

const n0 = (v) => Math.round(Number(v) || 0).toLocaleString('en-IN');
const pct2 = (v) => (v === null || v === undefined || !isFinite(v)) ? '—' : `${Number(v).toFixed(2)}%`;

// The journey, in order. `of` names the stage a step is measured against, which
// is what makes the drop-off column meaningful rather than decorative.
const STEPS = [
  { key: 'page_view_users',   label: 'Homepage',           of: null },
  { key: 'plp_users',         label: 'Product listing',    of: 'page_view_users' },
  { key: 'pdp_users',         label: 'Product page',       of: 'plp_users' },
  { key: 'intent',            label: 'Intent (bag / buy)', of: 'pdp_users' },
  { key: 'place_order_users', label: 'Place order',        of: 'intent' },
  { key: 'proceed_pay_users', label: 'Proceed to pay',     of: 'place_order_users' },
  { key: 'success_txn_users', label: 'Payment success',    of: 'proceed_pay_users' },
];

// Drop-off severity is a JUDGEMENT, so it uses the reserved status tokens and
// always ships with the number beside it, never colour alone.
const dropTone = (keptPct) =>
  keptPct === null ? 'var(--text3)'
    : keptPct >= 60 ? 'var(--st-good)'
    : keptPct >= 30 ? 'var(--st-warning)'
    : keptPct >= 12 ? 'var(--st-serious)' : 'var(--st-critical)';

/* ── The funnel shape ─────────────────────────────────────────────────────────
   A tapering ribbon, left to right: the band's HEIGHT is the stage's share of
   homepage users, so the narrowing is the drop-off rather than a decoration.

   Scale is strictly linear. The last stage is 1.4% of the first, so its band is
   genuinely a sliver — that is the point of the picture, and stretching it (a
   sqrt or "equal-step" funnel) would flatter the numbers. A 3px floor keeps the
   ribbon continuous so the shape stays readable; the labels and the table below
   carry the exact values.

   Colour is one hue fading as the funnel narrows — the house ordinal ramp,
   which the design system reserves for ordered magnitude like this. It rides
   along with height rather than encoding anything new. */
function FunnelShape({ steps }) {
  const [hover, setHover] = useState(null);
  const W = 1000, H = 250, PAD_T = 46, PAD_B = 34;
  const plotH = H - PAD_T - PAD_B;
  const cy = PAD_T + plotH / 2;
  const n = steps.length;
  const bandW = W / n;
  const maxV = steps[0]?.value || 1;
  const hAt = (v) => Math.max(3, (v / maxV) * plotH);

  return (
    <div style={{ position:'relative' }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none"
           style={{ display:'block', overflow:'visible' }}>
        {steps.map((s, i) => {
          const next = steps[i + 1] || s;         // last band runs flat
          const hL = hAt(s.value), hR = hAt(next.value);
          const x0 = i * bandW, x1 = x0 + bandW;
          // Fades from solid to light across the journey.
          const op = 1 - (i / Math.max(1, n - 1)) * 0.62;
          const on = hover === i;
          return (
            <g key={s.key} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              {/* 1px surface gap between bands keeps the boundaries legible. */}
              <polygon
                points={`${x0 + 0.5},${cy - hL / 2} ${x1 - 0.5},${cy - hR / 2} ${x1 - 0.5},${cy + hR / 2} ${x0 + 0.5},${cy + hL / 2}`}
                fill="var(--ord-4)" fillOpacity={on ? Math.min(1, op + 0.18) : op}/>
              {/* Full-height hit target — the sliver bands are too thin to hover. */}
              <rect x={x0} y={PAD_T} width={bandW} height={plotH} fill="transparent"/>
              <text x={x0 + bandW / 2} y={18} textAnchor="middle"
                    style={{ fontSize:11, fontWeight:700, fill:'var(--text2)' }}>{s.label}</text>
              <text x={x0 + bandW / 2} y={33} textAnchor="middle"
                    style={{ fontSize:11.5, fontWeight:800, fill:'var(--text)',
                             fontVariantNumeric:'tabular-nums' }}>{n0(s.value)}</text>
              <text x={x0 + bandW / 2} y={H - 14} textAnchor="middle"
                    style={{ fontSize:10.5, fontWeight:700, fill:'var(--text3)' }}>
                {s.ofTop === null ? '' : `${s.ofTop.toFixed(1)}% of homepage`}
              </text>
              {/* Step-to-step retention, printed on the joint it describes. */}
              {s.ofPrev !== null && (
                <text x={x0 + 3} y={cy - hL / 2 - 7} textAnchor="start"
                      style={{ fontSize:10.5, fontWeight:800, fill: dropTone(s.ofPrev) }}>
                  {`▼ ${s.ofPrev.toFixed(1)}%`}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {hover !== null && steps[hover] && (
        <div style={{ position:'absolute', top:0, left:`${(hover + 0.5) / n * 100}%`,
                      transform:'translateX(-50%)', pointerEvents:'none',
                      background:'var(--surface)', border:'1px solid var(--border)',
                      borderRadius:8, boxShadow:'var(--shadow2)', padding:'8px 11px',
                      fontSize:11.5, whiteSpace:'nowrap', zIndex:5 }}>
          <div style={{ fontWeight:700, color:'var(--accent)', marginBottom:3 }}>{steps[hover].label}</div>
          <div style={{ color:'var(--text2)' }}>Users: <b style={{ color:'var(--text)' }}>{n0(steps[hover].value)}</b></div>
          {steps[hover].ofPrev !== null && (
            <div style={{ color:'var(--text2)' }}>Kept from previous:{' '}
              <b style={{ color:dropTone(steps[hover].ofPrev) }}>{pct2(steps[hover].ofPrev)}</b></div>
          )}
          {steps[hover].lost !== null && (
            <div style={{ color:'var(--text2)' }}>Lost here: <b style={{ color:'var(--text)' }}>−{n0(steps[hover].lost)}</b></div>
          )}
          <div style={{ color:'var(--text2)' }}>Share of homepage: <b style={{ color:'var(--text)' }}>{pct2(steps[hover].ofTop)}</b></div>
        </div>
      )}
    </div>
  );
}

const TT = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  return (
    <div style={{ background:'var(--surface)', border:'1px solid var(--border)', borderRadius:8,
                  padding:'10px 13px', fontSize:11.5, boxShadow:'var(--shadow2)' }}>
      <div style={{ color:'var(--accent)', fontWeight:700, marginBottom:4 }}>{shortDate(label)}</div>
      {payload.map((p, i) => (
        <div key={i} style={{ color:'var(--text2)' }}>
          {p.name}: <b style={{ color:'var(--text)' }}>{Number(p.value).toFixed(2)}%</b>
        </div>
      ))}
    </div>
  );
};

function Th({ children, right }) {
  return <th style={{ textAlign: right ? 'right' : 'left', padding:'9px 12px', fontSize:10,
                      fontWeight:700, color:'var(--text2)', textTransform:'uppercase',
                      letterSpacing:'.07em', background:'var(--surface2)', whiteSpace:'nowrap',
                      borderBottom:'1px solid var(--border)' }}>{children}</th>;
}
function Td({ children, right, bold, color, dim }) {
  return <td style={{ textAlign: right ? 'right' : 'left', padding:'8px 12px', fontSize:12.5,
                      fontWeight: bold ? 700 : 500,
                      color: color || (dim ? 'var(--text2)' : 'var(--text)'),
                      fontVariantNumeric:'tabular-nums', whiteSpace:'nowrap',
                      borderBottom:'1px solid var(--border)' }}>{children}</td>;
}

export default function FunnelPage({ data }) {
  const f = data.funnel || null;
  const [showAllDays, setShowAllDays] = useState(false);

  const view = useMemo(() => {
    if (!f) return null;
    const t = { ...f.totals, intent: f.intent };
    const top = t.page_view_users || 0;
    const steps = STEPS.map(s => {
      const value = t[s.key] || 0;
      const prev = s.of ? (t[s.of] || 0) : null;
      return {
        ...s, value,
        ofPrev: prev ? (value / prev * 100) : null,   // kept from the step before
        ofTop: top ? (value / top * 100) : null,      // share of all page views
        lost: prev ? prev - value : null,
      };
    });
    // Daily series with the overall conversion recomputed per day.
    const series = f.series.map(r => {
      const intent = (r.atc_users || 0) + (r.buy_now_users || 0);
      return {
        ...r, intent,
        cvr: r.page_view_users ? r.success_txn_users / r.page_view_users * 100 : 0,
        failRate: (r.failed_txn_users + r.success_txn_users)
          ? r.failed_txn_users / (r.failed_txn_users + r.success_txn_users) * 100 : 0,
      };
    });
    // The single worst step — what to fix first.
    const worst = steps.filter(s => s.ofPrev !== null)
      .reduce((a, b) => (a === null || b.ofPrev < a.ofPrev ? b : a), null);
    return { t, steps, series, worst };
  }, [f]);

  if (!f || !view) {
    return (
      <div style={{ display:'flex', flexDirection:'column', alignItems:'center',
                    justifyContent:'center', height:'100%', gap:10, color:'var(--text3)' }}>
        <div className="spin" style={{ width:28, height:28, border:'3px solid var(--border)',
                    borderTopColor:'var(--accent)', borderRadius:'50%' }}/>
        <div style={{ fontSize:15, fontWeight:700, color:'var(--text)' }}>Building the funnel…</div>
        <div style={{ fontSize:12, maxWidth:520, textAlign:'center' }}>
          It reads nine event tables and takes a couple of minutes the first time after a
          restart. It refreshes itself every 6 hours after that — reopen this page shortly.
        </div>
      </div>
    );
  }

  const { t, steps, series, worst } = view;
  const rates = f.rates || {};
  const dayRows = showAllDays ? [...series].reverse() : [...series].reverse().slice(0, 14);

  const exportSheets = () => downloadWorkbook({
    'Funnel by day': series.map(r => ({
      'Date': r.date,
      'Homepage users': r.page_view_users, 'PLP users': r.plp_users, 'PDP users': r.pdp_users,
      'Add to bag': r.atc_users, 'Buy now': r.buy_now_users, 'Intent (bag+buy)': r.intent,
      'Place order': r.place_order_users, 'Proceed to pay': r.proceed_pay_users,
      'Txn success': r.success_txn_users, 'Txn failed': r.failed_txn_users,
      'Overall CVR %': Number(r.cvr.toFixed(2)),
      'Txn fail rate %': Number(r.failRate.toFixed(2)),
    })),
    'Funnel stages': steps.map(s => ({
      'Stage': s.label, 'Users': s.value,
      'Kept from previous %': s.ofPrev === null ? '' : Number(s.ofPrev.toFixed(2)),
      'Share of homepage users %': s.ofTop === null ? '' : Number(s.ofTop.toFixed(2)),
      'Lost at this step': s.lost === null ? '' : s.lost,
    })),
  }, `PW_store_funnel_${f.from}_to_${f.to}`);

  return (
    <div style={{ display:'flex', flexDirection:'column', gap:16 }}>
      <InsightBar items={[
        { icon:'🎯', value: pct2(rates.overallCvr), label:'homepage → payment success' },
        worst && { icon:'🚧', value: pct2(worst.ofPrev),
                   label:`weakest step — ${worst.label.toLowerCase()}`, tone:'bad' },
        { icon:'💳', value: pct2(rates.txnFailRate), label:'of attempted payments fail',
          tone: (rates.txnFailRate || 0) > 25 ? 'bad' : 'neutral' },
        { icon:'📆', value: f.days, label:`days · ${shortDate(f.from)} → ${shortDate(f.to)}` },
      ]}/>

      {f.periodPending && (
        <div style={{ fontSize:11.5, padding:'9px 12px', borderRadius:'var(--r)',
                      background:'var(--yellow-bg)', border:'1px solid var(--border)',
                      color:'var(--text)' }}>
          <b>Totals are provisional for this date range.</b> The deduplicated per-user counts are
          still being computed, so the figures below currently sum each day separately and
          overstate the top of the funnel (understating conversion). Reopen this page in a minute
          for the true numbers.
        </div>
      )}
      <div style={{ fontSize:11.5, color:'var(--text2)', background:'var(--surface2)',
                    border:'1px solid var(--border)', borderRadius:'var(--r)', padding:'9px 12px' }}>
        <b>This is storefront traffic, not orders.</b> The event stream carries no channel,
        category or status, so only the <b>date filter</b> applies here — the rest of the filter
        panel does not narrow these numbers. Totals are <b>distinct users over the whole window</b>
        (a visitor who returns is counted once), and the funnel starts at the <b>homepage</b>, so
        these figures line up with the Metabase store funnel.
      </div>

      <KPIGrid>
        <KPI icon="👣" label="Page views (user-days)" value={n0(t.page_view_users)}
             sub={`${f.days} days`} color="var(--ord-2)"/>
        <KPI icon="🛒" label="Reached intent" value={n0(t.intent)}
             sub={`${pct2(rates.pdpToIntent)} of product-page users`} color="var(--ord-3)"/>
        <KPI icon="✅" label="Payment success" value={n0(t.success_txn_users)}
             sub={`${pct2(rates.payToSuccess)} of payment attempts`} color="var(--st-good)"/>
        <KPI icon="🎯" label="Overall conversion" value={pct2(rates.overallCvr)}
             sub="homepage → payment success" color="var(--accent)"/>
      </KPIGrid>

      {/* ── The funnel itself ── */}
      <Card title="🔻 The funnel" height="auto"
            subtitle={`${shortDate(f.from)} → ${shortDate(f.to)} · band height is share of homepage users, on a true linear scale — the tail really is that thin. Percentages on the joints are step-to-step retention.`}
            right={<button onClick={exportSheets} title="Download the funnel as Excel"
                     style={{ display:'inline-flex', alignItems:'center', gap:6, fontSize:11.5,
                              fontWeight:700, padding:'5px 11px', borderRadius:'var(--r)',
                              background:'var(--surface2)', border:'1px solid var(--border)',
                              color:'var(--text2)' }}><Download size={13}/>Excel</button>}>
        <div style={{ marginBottom:16 }}>
          <FunnelShape steps={steps}/>
        </div>
        <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', minWidth:600 }}>
            <thead>
              <tr>
                <Th>Stage</Th>
                <Th right>Users</Th>
                <Th right>Kept from previous</Th>
                <Th right>Lost at this step</Th>
                <Th right>Share of homepage</Th>
              </tr>
            </thead>
            <tbody>
              {steps.map(s => (
                <tr key={s.key}>
                  <Td bold>{s.label}</Td>
                  <Td right bold>{n0(s.value)}</Td>
                  <Td right bold color={dropTone(s.ofPrev)}>
                    {s.ofPrev === null ? '—' : pct2(s.ofPrev)}
                  </Td>
                  <Td right dim>{s.lost === null ? '—' : `−${n0(s.lost)}`}</Td>
                  <Td right dim>{s.ofTop === null ? '—' : pct2(s.ofTop)}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {worst && (
          <div style={{ marginTop:10, fontSize:11.5, color:'var(--text2)' }}>
            <b style={{ color:dropTone(worst.ofPrev) }}>Weakest step: {worst.label}</b> — only{' '}
            {pct2(worst.ofPrev)} of the previous stage carries through, losing {n0(worst.lost)} users.
            That is where the largest recoverable volume sits.
          </div>
        )}
      </Card>

      {/* ── Conversion over time ── */}
      <Card title="📈 Conversion over time" height="auto"
            subtitle="Overall conversion per day — daily homepage users who reach a successful payment that day. Per-day distinct users, so it will not equal the window figure above.">
        <div style={{ height:220 }}>
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={series} margin={{ top:6, right:10, left:0, bottom:0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--grid)" vertical={false}/>
              <XAxis dataKey="date" tickFormatter={shortDate} tick={{ fontSize:11, fill:'var(--text3)' }}
                     tickLine={false} axisLine={false} minTickGap={24}/>
              <YAxis tick={{ fontSize:11, fill:'var(--text3)' }} tickLine={false} axisLine={false}
                     width={44} tickFormatter={v => `${v}%`}/>
              <Tooltip content={<TT/>}/>
              <Line isAnimationActive={false} type="monotone" dataKey="cvr" name="Overall CVR" stroke="var(--accent)"
                    strokeWidth={2} dot={false} activeDot={{ r:4 }}/>
            </LineChart>
          </ResponsiveContainer>
        </div>
      </Card>

      {/* The payment-failure chart was removed: at ~1.3% it is a flat line with a
          single 1-Jun spike, so the picture carried no information the number
          does not. The rate stays in the insight strip and the daily table. */}

      {/* ── Daily detail ── */}
      <Card title="📅 Day by day" height="auto"
            subtitle={showAllDays ? `All ${series.length} days, newest first` : 'Last 14 days, newest first'}
            right={
              <button onClick={() => setShowAllDays(v => !v)}
                style={{ fontSize:11.5, fontWeight:700, padding:'5px 11px', borderRadius:'var(--r)',
                         background:'var(--surface2)', border:'1px solid var(--border)',
                         color:'var(--text2)' }}>
                {showAllDays ? 'Show last 14' : `Show all ${series.length} days`}
              </button>
            }>
        <div style={{ overflowX:'auto' }}>
          <table style={{ width:'100%', borderCollapse:'collapse', minWidth:900 }}>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th right>Homepage</Th>
                <Th right>PLP</Th>
                <Th right>PDP</Th>
                <Th right>Intent</Th>
                <Th right>Place order</Th>
                <Th right>Proceed pay</Th>
                <Th right>Success</Th>
                <Th right>Failed</Th>
                <Th right>CVR</Th>
                <Th right>Fail rate</Th>
              </tr>
            </thead>
            <tbody>
              {dayRows.map(r => (
                <tr key={r.date}>
                  <Td bold>{shortDate(r.date)}</Td>
                  <Td right dim>{n0(r.page_view_users)}</Td>
                  <Td right dim>{n0(r.plp_users)}</Td>
                  <Td right dim>{n0(r.pdp_users)}</Td>
                  <Td right dim>{n0(r.intent)}</Td>
                  <Td right dim>{n0(r.place_order_users)}</Td>
                  <Td right dim>{n0(r.proceed_pay_users)}</Td>
                  <Td right bold>{n0(r.success_txn_users)}</Td>
                  <Td right dim>{n0(r.failed_txn_users)}</Td>
                  <Td right bold>{pct2(r.cvr)}</Td>
                  <Td right bold color={r.failRate > 25 ? 'var(--st-critical)' : 'var(--text2)'}>
                    {pct2(r.failRate)}
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
