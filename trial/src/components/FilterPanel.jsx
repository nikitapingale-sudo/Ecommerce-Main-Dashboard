import React, { useState, useMemo, useEffect } from 'react';
import { X, Search, Check, ChevronDown, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { FILTER_OPTIONS, DEFAULT_LINE_STATUS_EXCLUDE, DEFAULT_DATE_FROM, DEFAULT_DATE_TO, isDefaultWindow, todayISO, dateToLabel, sameSet } from '../utils/dataEngine';

// Filter sections. Status Group, OMS, Order Status, Finance Category and — per
// request — State, Warehouse and Courier are intentionally not offered. The
// backend still accepts every one of those keys, so older shared links keep
// resolving; they are just not exposed.
const SECTIONS = [
  // `invert`: the stored array is what to HIDE, so a ticked box means
  // "included". Cancelled / refunded / returned start unticked.
  { key:'lineStatusesExclude', label:'Line / Item Status', icon:'📦', opt:'lineStatuses', invert:true },
  { key:'channels',       label:'Channel',           icon:'📡', opt:'channels' },
  // Which storefront the order came from — pw_store / pw_live / meded_store /
  // meded_live / 3P Marketplace. Distinct from Channel, which is the selling
  // platform (PW_Store, flipkart, amazon_india…).
  { key:'orderCats',      label:'Order Category',    icon:'🏬', opt:'orderCats' },
  { key:'categories',     label:'Category',          icon:'📚', opt:'categories' },
  { key:'payments',       label:'Payment Mode',      icon:'💳', opt:'payments' },
  // Renamed from "Order Type": it now filters the revised product type from
  // the live sheet, not vc.material_type.
  { key:'materialTypes',  label:'Material Type',     icon:'🧾', opt:'materialTypes' },
  { key:'purchaseLevels', label:'Purchase Level',    icon:'🏆', opt:'purchaseLevels' },
  { key:'coupons',        label:'Coupon Code',       icon:'🎟️', opt:'coupons' },
];

function Box({ checked }) {
  return (
    <div style={{ width:16, height:16, flexShrink:0, borderRadius:4,
                  border:`1.5px solid ${checked?'var(--accent)':'var(--border2)'}`,
                  background: checked?'var(--accent)':'var(--surface)',
                  display:'flex', alignItems:'center', justifyContent:'center' }}>
      {checked && <Check size={10} color="#fff"/>}
    </div>
  );
}

function FilterSection({ icon, label, options, selected, onChange, invert }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const filtered = useMemo(
    () => options.filter(o => String(o).toLowerCase().includes(q.toLowerCase())),
    [options, q]);
  // In invert mode `selected` holds what to HIDE, so a box is ticked when the
  // option is NOT in the array. Everything else below works off isOn/setOn.
  // Set lookups: with 2,000 coupon codes, `includes` per row per render was
  // millions of comparisons on every tick.
  const selSet = useMemo(() => new Set(selected), [selected]);
  const isOn = opt => invert ? !selSet.has(opt) : selSet.has(opt);
  // Draw at most this many rows. The full list is still searchable and "Select
  // all" still acts on every match - only the painting is capped.
  const SHOWN = 200;
  const shown = filtered.length > SHOWN ? filtered.slice(0, SHOWN) : filtered;
  const allSel = filtered.length > 0 && filtered.every(isOn);
  const toggle = opt => invert
    ? onChange(selected.includes(opt) ? selected.filter(v => v !== opt) : [...selected, opt])
    : (selected.includes(opt) ? onChange(selected.filter(v => v !== opt)) : onChange([...selected, opt]));
  const toggleAll = () => {
    const fset = new Set(filtered);
    if (invert) {
      // ticked "select all" => hide nothing from the visible list
      return onChange(allSel ? [...new Set([...selected, ...filtered])] : selected.filter(v => !fset.has(v)));
    }
    return allSel
      ? onChange(selected.filter(v => !fset.has(v)))
      : onChange([...new Set([...selected, ...filtered])]);
  };
  // Badge: number of applied values. In invert mode count only exclusions that
  // actually exist in the data — the default list carries a couple of defensive
  // spellings ('Shipped & Returned') that may not be present, and claiming
  // "6 hidden" when 4 rows are unticked would just look wrong.
  const badge = invert ? selected.filter(o => options.includes(o)).length : selected.length;

  return (
    <div style={{ borderBottom:'1px solid var(--border)' }}>
      <button onClick={() => setOpen(o => !o)} style={{
        width:'100%', display:'flex', alignItems:'center', gap:8, padding:'10px 14px',
        background: badge ? 'var(--accent-soft)' : 'transparent', color:'var(--text)',
        fontSize:12.5, fontWeight:600, textAlign:'left' }}>
        <span style={{ fontSize:14 }}>{icon}</span>
        <span style={{ flex:1 }}>{label}</span>
        {badge > 0 && <span title={invert ? `${badge} status(es) hidden` : `${badge} selected`}
          style={{ background: invert ? 'var(--text3)' : 'var(--accent)', color:'#fff', borderRadius:20, fontSize:10, fontWeight:700, padding:'1px 7px' }}>{invert ? `${badge} hidden` : badge}</span>}
        <ChevronDown size={14} style={{ transform: open?'rotate(180deg)':'none', transition:'transform .18s', color:'var(--text3)' }}/>
      </button>
      {open && (
        <div style={{ padding:'0 12px 12px' }}>
          <div style={{ display:'flex', alignItems:'center', gap:7, background:'var(--surface2)', border:'1px solid var(--border)', borderRadius:8, padding:'6px 10px', marginBottom:6 }}>
            <Search size={13} color="var(--text3)"/>
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={`Search…`}
              style={{ border:'none', background:'transparent', fontSize:12, color:'var(--text)', width:'100%' }}/>
            {q && <X size={12} color="var(--text3)" style={{ cursor:'pointer' }} onClick={() => setQ('')}/>}
          </div>
          <div onClick={toggleAll} style={{ display:'flex', alignItems:'center', gap:8, padding:'5px 4px', cursor:'pointer', fontSize:12, fontWeight:600, color:'var(--accent)' }}>
            <Box checked={allSel}/> Select all ({filtered.length})
          </div>
          <div style={{ maxHeight:190, overflowY:'auto', marginTop:2 }}>
            {filtered.length === 0
              ? <div style={{ padding:'10px', fontSize:12, color:'var(--text3)', textAlign:'center' }}>No matches</div>
              : shown.map(opt => {
                  const sel = isOn(opt);
                  return (
                    <div key={opt} onClick={() => toggle(opt)} style={{ display:'flex', alignItems:'center', gap:8, padding:'5px 4px', cursor:'pointer', fontSize:12, color: sel ? 'var(--accent)' : 'var(--text2)' }}>
                      <Box checked={sel}/>
                      <span style={{ overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{opt}</span>
                    </div>
                  );
                })}
            {filtered.length > shown.length && (
              <div style={{ padding:'8px 4px', fontSize:11, color:'var(--text3)' }}>
                Showing {shown.length} of {filtered.length.toLocaleString('en-IN')} - type in the search box to narrow down.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const DATE_KEYS = ['dateFrom', 'dateTo', 'deliveryDateFrom', 'deliveryDateTo', 'refundedDateFrom', 'refundedDateTo'];
function counts(f) {
  let n = (!isDefaultWindow(f) && (f.dateFrom || f.dateTo)) ? 1 : 0;
  if (f.deliveryDateFrom || f.deliveryDateTo) n++;
  if (f.refundedDateFrom || f.refundedDateTo) n++;
  Object.entries(f).forEach(([k, v]) => {
    if (DATE_KEYS.includes(k) || !v?.length) return;
    if (k === 'lineStatusesExclude' && sameSet(v, DEFAULT_LINE_STATUS_EXCLUDE)) return;
    n++;
  });
  return n;
}
function blank(filters) {
  const out = { ...filters, dateFrom:DEFAULT_DATE_FROM, dateTo:DEFAULT_DATE_TO,
                deliveryDateFrom:'', deliveryDateTo:'', refundedDateFrom:'', refundedDateTo:'' };
  Object.keys(out).forEach(k => { if (Array.isArray(out[k])) out[k] = []; });
  // Reset goes back to the DEFAULT view, which still hides cancelled /
  // refunded / returned lines — not to "everything included".
  out.lineStatusesExclude = [...DEFAULT_LINE_STATUS_EXCLUDE];
  return out;
}

/* ── Docked, collapsible left filter panel (beside the pages) ─────────────── */
export default function FilterPanel({ open, onClose, filters, onChange, onReset, dateBounds }) {
  const [draft, setDraft] = useState(filters);
  useEffect(() => { setDraft(filters); }, [filters, open]);
  if (!open) return null;

  const setD = (k, v) => setDraft(d => ({ ...d, [k]: v }));
  const draftCount = counts(draft);
  const apply = () => onChange(draft);
  const reset = () => { const c = blank(filters); setDraft(c); onChange(c); };
  const today = todayISO();
  const rawMax = (dateBounds && dateBounds.maxDate) || '';
  // Anchor for the 7D/30D/90D quick picks: the latest REAL data date. The
  // dataset's maxDate can be a bad value (e.g. year 2526), so cap it at today.
  // The pickers themselves take `today` as their max — the default window runs
  // to the current date, and clamping to a maxDate that lags by a day would
  // make that default read as out of range.
  const anchor = rawMax && rawMax < today ? rawMax : today;
  const minD = (dateBounds && dateBounds.minDate) || '';
  const dirty = JSON.stringify(draft) !== JSON.stringify(filters);

  return (
    <div style={{ position:'fixed', inset:0, zIndex:9500, display:'flex' }}>
      <div onClick={onClose} style={{ position:'absolute', inset:0, background:'rgba(15,23,42,.42)' }}/>
      <div style={{ position:'relative', width:340, maxWidth:'88vw', height:'100%', background:'var(--surface)',
                    borderRight:'1px solid var(--border)', boxShadow:'var(--shadow2)',
                    display:'flex', flexDirection:'column', animation:'pwslide .2s ease' }}>
      <style>{`@keyframes pwslide{from{transform:translateX(-100%)}to{transform:translateX(0)}}`}</style>
      <div style={{ padding:'13px 16px', borderBottom:'1px solid var(--border)', display:'flex', alignItems:'center', gap:9 }}>
        <SlidersHorizontal size={16} color="var(--accent)"/>
        <div style={{ flex:1, fontWeight:700, fontSize:14, color:'var(--text)' }}>Filters {draftCount>0 && <span style={{ color:'var(--text3)', fontWeight:600, fontSize:12 }}>· {draftCount}</span>}</div>
        <button onClick={onClose} title="Collapse" style={{ background:'var(--surface2)', borderRadius:7, padding:5, color:'var(--text2)', display:'flex' }}><X size={15}/></button>
      </div>

      <div style={{ flex:1, overflowY:'auto' }}>
        {/* Date range */}
        <div style={{ padding:'13px 14px', borderBottom:'1px solid var(--border)' }}>
          <div style={{ fontSize:12, fontWeight:700, color:'var(--text2)', marginBottom:8 }}>📅 Order Date</div>
          <div style={{ display:'flex', alignItems:'center', gap:7 }}>
            <input type="date" value={draft.dateFrom||''} min={minD} max={today} onChange={e => setD('dateFrom', e.target.value)}
              style={{ flex:1, minWidth:0, padding:'7px 8px', border:'1px solid var(--border)', borderRadius:8, fontSize:12, color:'var(--text)', background:'var(--surface)' }}/>
            <span style={{ color:'var(--text3)', fontSize:11 }}>to</span>
            {/* Shows today when the bound is open — the window does run to the
                current date. The stored value stays '' until the user picks a
                date, so the default view keeps hitting the static snapshot
                instead of a live call the office firewall would block. */}
            <input type="date" value={dateToLabel(draft.dateTo)} min={minD} max={today} onChange={e => setD('dateTo', e.target.value)}
              style={{ flex:1, minWidth:0, padding:'7px 8px', border:'1px solid var(--border)', borderRadius:8, fontSize:12, color:'var(--text)', background:'var(--surface)' }}/>
          </div>
          <div style={{ display:'flex', gap:6, marginTop:8, flexWrap:'wrap' }}>
            {[['7D',7],['30D',30],['90D',90],['All',0]].map(([lbl,days]) => (
              <button key={lbl} onClick={() => {
                if (days===0 || !anchor) { setDraft(d=>({...d, dateFrom:'', dateTo:''})); return; }
                const from = new Date(new Date(anchor).getTime() - days*86400000).toISOString().split('T')[0];
                setDraft(d => ({ ...d, dateFrom: from, dateTo: anchor }));
              }} style={{ padding:'4px 11px', borderRadius:7, fontSize:11, fontWeight:600, background:'var(--surface2)', color:'var(--text2)', border:'1px solid var(--border)' }}>{lbl}</button>
            ))}
          </div>
          {anchor && <div style={{ fontSize:10, color:'var(--text3)', marginTop:6 }}>Data: {minD} → {anchor}</div>}
        </div>

        {/* Final delivery date range (COALESCE delivery_date, od_delivery_date) */}
        <div style={{ padding:'13px 14px', borderBottom:'1px solid var(--border)' }}>
          <div style={{ fontSize:12, fontWeight:700, color:'var(--text2)', marginBottom:8 }}>🚚 Final Delivery Date</div>
          <div style={{ display:'flex', alignItems:'center', gap:7 }}>
            <input type="date" value={draft.deliveryDateFrom||''} max={today} onChange={e => setD('deliveryDateFrom', e.target.value)}
              style={{ flex:1, minWidth:0, padding:'7px 8px', border:'1px solid var(--border)', borderRadius:8, fontSize:12, color:'var(--text)', background:'var(--surface)' }}/>
            <span style={{ color:'var(--text3)', fontSize:11 }}>to</span>
            <input type="date" value={draft.deliveryDateTo||''} max={today} onChange={e => setD('deliveryDateTo', e.target.value)}
              style={{ flex:1, minWidth:0, padding:'7px 8px', border:'1px solid var(--border)', borderRadius:8, fontSize:12, color:'var(--text)', background:'var(--surface)' }}/>
          </div>
          <div style={{ fontSize:10, color:'var(--text3)', marginTop:6 }}>Only orders with a delivery date in range</div>
        </div>

        {/* Refunded date range (refunded_date) */}
        <div style={{ padding:'13px 14px', borderBottom:'1px solid var(--border)' }}>
          <div style={{ fontSize:12, fontWeight:700, color:'var(--text2)', marginBottom:8 }}>💸 Refunded Date</div>
          <div style={{ display:'flex', alignItems:'center', gap:7 }}>
            <input type="date" value={draft.refundedDateFrom||''} max={today} onChange={e => setD('refundedDateFrom', e.target.value)}
              style={{ flex:1, minWidth:0, padding:'7px 8px', border:'1px solid var(--border)', borderRadius:8, fontSize:12, color:'var(--text)', background:'var(--surface)' }}/>
            <span style={{ color:'var(--text3)', fontSize:11 }}>to</span>
            <input type="date" value={draft.refundedDateTo||''} max={today} onChange={e => setD('refundedDateTo', e.target.value)}
              style={{ flex:1, minWidth:0, padding:'7px 8px', border:'1px solid var(--border)', borderRadius:8, fontSize:12, color:'var(--text)', background:'var(--surface)' }}/>
          </div>
          <div style={{ fontSize:10, color:'var(--text3)', marginTop:6 }}>Only orders refunded in range</div>
        </div>

        {SECTIONS.map(s => (
          <FilterSection key={s.key} icon={s.icon} label={s.label} invert={s.invert}
            options={FILTER_OPTIONS[s.opt] || []} selected={draft[s.key] || []} onChange={v => setD(s.key, v)}/>
        ))}
      </div>

      <div style={{ padding:'12px 14px', borderTop:'1px solid var(--border)', display:'flex', gap:10, background:'var(--surface2)' }}>
        <button onClick={reset} style={{ display:'flex', alignItems:'center', gap:6, padding:'9px 13px', borderRadius:9, background:'var(--surface)', border:'1px solid var(--border)', color:'var(--text2)', fontSize:12, fontWeight:700 }}>
          <RotateCcw size={13}/> Reset
        </button>
        <button onClick={apply} style={{ flex:1, padding:'9px 14px', borderRadius:9, background: dirty ? 'var(--accent-grad)' : 'var(--surface)', color: dirty ? '#fff' : 'var(--text3)', fontSize:13, fontWeight:800, cursor: dirty?'pointer':'default', boxShadow: dirty?'0 3px 10px rgba(79,70,229,.3)':'none', border: dirty?'none':'1px solid var(--border)' }}>
          {dirty ? 'Apply Filters' : 'Filters applied'}
        </button>
      </div>
      </div>
    </div>
  );
}
