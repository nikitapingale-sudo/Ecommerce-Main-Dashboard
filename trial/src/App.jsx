import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { SlidersHorizontal, ChevronDown } from 'lucide-react';
import Sidebar from './components/Sidebar';
import FilterPanel from './components/FilterPanel';
import GlobalSearch from './components/GlobalSearch';
import OverviewPage from './pages/OverviewPage';
import RevenuePage from './pages/RevenuePage';
import ChannelsPage from './pages/ChannelsPage';
import ProductsPage from './pages/ProductsPage';
import SKUPage from './pages/SKUPage';
import GeographicPage from './pages/GeographicPage';
import RawDataPage from './pages/RawDataPage';
import EcomWallahPage from './pages/EcomWallahPage';
import CouponsPage from './pages/CouponsPage';
import ComponentSummaryPage from './pages/ComponentSummaryPage';
import ObservationsPage from './pages/ObservationsPage';
import TargetsPage from './pages/TargetsPage';
import FunnelPage from './pages/FunnelPage';
import BatchesPage from './pages/BatchesPage';
import ChatWidget from './components/ChatWidget';
import { isHidden } from './hiddenPages';
import { needsFor, ALL_PARTS } from './pageNeeds';
import { fetchSummary, buildFilterOptions, EMPTY_BUNDLE, DEFAULT_LINE_STATUS_EXCLUDE, DEFAULT_DATE_FROM, DEFAULT_DATE_TO, isDefaultWindow, dateToLabel, sameSet } from './utils/dataEngine';

const DEFAULT_FILTERS = {
  // Opens on 1 Apr 2026 -> yesterday. Today is left out on purpose: it is only
  // part-reported when you look at it. See DEFAULT_DATE_TO.
  dateFrom:DEFAULT_DATE_FROM, dateTo:DEFAULT_DATE_TO,
  deliveryDateFrom:'', deliveryDateTo:'',
  refundedDateFrom:'', refundedDateTo:'',
  channels:[], warehouses:[], states:[], payments:[],
  oms:[], orderTypes:[], purchaseLevels:[], categories:[],
  statuses:[], finCats:[], orderCats:[], couriers:[], coupons:[],
  orderStatuses:[], lineStatuses:[], materialTypes:[],
  // Cancelled / refunded / returned lines are hidden by default; tick them back
  // on in the Line/Item Status filter. See DEFAULT_LINE_STATUS_EXCLUDE.
  lineStatusesExclude:[...DEFAULT_LINE_STATUS_EXCLUDE],
};

const PAGE_LABELS = {
  ecomwallah:'🤖 EcomWallah', overview:'📊 Overview', revenue:'💰 Revenue',
  channels:'📡 Channels', products:'📚 Products', coupons:'🎟️ Coupons',
  skusummary:'🧾 SKU Level Summary', components:'🧩 Component Level Summary',
  geographic:'🗺️ Geographic', observations:'🔎 Observations',
  targets:'🎯 Target vs Achieved', funnel:'🔻 PW Store Funnel Analysis',
  rawdata:'📋 Raw Data', batches:'🎓 Batches Info',
};

const PAGE_EYEBROW = {
  ecomwallah:'AI ASSISTANT', overview:'EXECUTIVE SUMMARY', revenue:'REVENUE & DISCOUNTS',
  channels:'CHANNELS & PAYMENTS', geographic:'STATES & CITIES',
  products:'CATEGORY DRILL-DOWN', coupons:'PROMO PERFORMANCE', rawdata:'ORDER-LEVEL DATA',
  skusummary:'SKU-LEVEL SUMMARY', components:'BUNDLE COMPONENT BREAKDOWN',
  observations:'WHAT THE DATA IS TELLING US',
  targets:'FY27 PLAN VS ACTUAL',
  funnel:'STOREFRONT JOURNEY & CONVERSION',
  batches:'ONLINE BATCHES · ENROLLMENTS & COLLECTION',
};

function StateMsg({ title, sub, spinner, action, tone }) {
  return (
    <div style={{ display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center',
                  height:'100%', textAlign:'center', color:'var(--text3)', gap:10 }}>
      {spinner && (
        <div style={{ width:32, height:32, border:'3px solid #e2e6f0',
                      borderTopColor:'var(--accent)', borderRadius:'50%',
                      animation:'pwspin 0.8s linear infinite' }}/>
      )}
      <div style={{ fontSize:16, fontWeight:700, color: tone === 'error' ? '#dc2626' : 'var(--text)' }}>{title}</div>
      {sub && <div style={{ fontSize:12, maxWidth:520 }}>{sub}</div>}
      {action && (
        <button onClick={action.onClick}
          style={{ marginTop:6, padding:'7px 16px', borderRadius:8, cursor:'pointer',
                   background:'var(--accent)', color:'#fff', border:'none', fontSize:12, fontWeight:700 }}>
          {action.label}
        </button>
      )}
      <style>{`@keyframes pwspin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}

export default function App({ userEmail, onLogout }) {
  const [rawPage, setRawPage] = useState('overview');
  // A hidden page is never shown, even if something still links to it.
  const page = isHidden(rawPage) ? 'overview' : rawPage;
  const setPage = useCallback((id) => { if (!isHidden(id)) setRawPage(id); }, []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  // Opens on the Day theme. A returning visitor keeps whatever they picked —
  // this only decides what a first visit looks like.
  const [theme, setTheme] = useState(() => localStorage.getItem('pw_theme') || 'light');

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('pw_theme', theme);
  }, [theme]);
  const [filters, setFilters] = useState(DEFAULT_FILTERS);
  const [lastUpdated, setLastUpdated] = useState(null);

  // Server-side aggregation: each filter change fetches a small summary bundle.
  const [bundle, setBundle] = useState(EMPTY_BUNDLE);
  const [loading, setLoading] = useState(true);     // true until first bundle arrives
  const [busy, setBusy] = useState(false);          // background re-fetch on filter change
  const [error, setError] = useState(null);
  const [totalOrders, setTotalOrders] = useState(0); // unfiltered order count (for header)
  const reqId = useRef(0);
  const firstLoad = useRef(true);

  // Each response carries only the dimensions its page asked for, so `by` must
  // be UNIONED across responses rather than replaced — otherwise opening a
  // second page would drop the first page's dimensions from the bundle.
  // Later (fresher) values win on conflict.
  const mergeBy = (prev, next) => (
    (prev.by || next.by) ? { by: { ...(prev.by || {}), ...(next.by || {}) } } : {}
  );

  // Fetch ONLY what the page you are looking at actually draws.
  //
  // This used to be two stages: the page's parts, then eagerly the whole
  // bundle so page switches would need no round trip. That prefetch turned out
  // to cost more than it saved — it re-ran the row filter and every
  // aggregation a second time for parts nobody had asked to see, and the two
  // requests then competed for the same CPU, so the one the user was waiting
  // on finished LATER than if it had run alone.
  //
  // Now a filter change computes one page's worth of work, and a page switch
  // fetches that page's parts if they are not already in hand (usually a cache
  // hit, so instant). You only ever pay for what you look at.
  // What the bundle in hand actually contains: the filters it was built for,
  // and which parts/dimensions arrived. A page switch must refetch when the
  // filters have moved on even if the part is present, or it would render the
  // PREVIOUS filter's numbers under the new filter chips.
  //
  // Declared BEFORE `load`, which lists noteLoaded as a dependency: a `const`
  // is in the temporal dead zone until its line runs, so having these below
  // threw "Cannot access 'noteLoaded' before initialization" during render and
  // blanked the whole page. Valid syntax, so the build never complained.
  const have = useRef({ key: null, parts: new Set(), dims: new Set() });

  const noteLoaded = useCallback((flt, need) => {
    const key = JSON.stringify(flt);
    if (have.current.key !== key) have.current = { key, parts: new Set(), dims: new Set() };
    need.parts.forEach(p => have.current.parts.add(p));
    need.dims.forEach(d => have.current.dims.add(d));
  }, []);

  /** True when everything this page draws is already loaded for these filters. */
  const isSatisfied = useCallback((flt, pageId) => {
    if (JSON.stringify(flt) !== have.current.key) return false;
    const need = needsFor(pageId);
    return need.parts.every(p => have.current.parts.has(p))
        && need.dims.every(d => have.current.dims.has(d));
  }, []);

  const load = useCallback((flt, pageId) => {
    const myReq = ++reqId.current;
    const need = needsFor(pageId);
    setError(null);
    if (firstLoad.current) setLoading(true); else setBusy(true);
    // `options` feeds the filter dropdowns and must come from the unfiltered
    // set, so it is only worth asking for on the very first load.
    const parts = firstLoad.current ? [...need.parts, 'options'] : need.parts;
    fetchSummary(flt, parts.join(','), need.dims.join(','), (need.grans || []).join(','))
      .then(next => {
        if (myReq !== reqId.current) return;           // ignore stale responses
        // Merge OVER what is already held rather than replacing it: parts
        // fetched for a page visited earlier stay usable, so going back to it
        // does not refetch. `by` is unioned for the same reason — this
        // response carries only this page's dimensions.
        setBundle(b => ({
          ...EMPTY_BUNDLE, ...b, ...next, ...mergeBy(b, next), extrasPending: false,
        }));
        setLastUpdated(new Date());
        if (firstLoad.current) {
          buildFilterOptions(next);                    // options from unfiltered set
          setTotalOrders(next.metrics.orders);
          firstLoad.current = false;
        }
        setLoading(false); setBusy(false);
        // A snapshot answer is the FULL bundle, so everything is in hand.
        noteLoaded(flt, Array.isArray(next.sku) && next.by && Object.keys(next.by).length > 15
          ? { parts: ALL_PARTS, dims: Object.keys(next.by) }
          : need);
      })
      .catch(err => {
        if (myReq !== reqId.current) return;
        setError(err.message || String(err)); setLoading(false); setBusy(false);
      });
  }, [noteLoaded]);

  // Initial load (unfiltered) — also populates the filter dropdowns.
  useEffect(() => { load(DEFAULT_FILTERS, page); }, [load]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Re-fetch whenever the filters change (skip the very first render).
  useEffect(() => {
    if (firstLoad.current) return;
    load(filters, page);
  }, [filters, load]);   // eslint-disable-line react-hooks/exhaustive-deps

  // ...and when you switch page, but ONLY if that page needs something not
  // already in hand for these filters. Revisiting a page you have already
  // opened costs nothing; a new page fetches just its own parts, which the
  // server usually answers from cache.
  useEffect(() => {
    if (firstLoad.current) return;
    if (isSatisfied(filters, page)) return;
    load(filters, page);
  }, [page, load, isSatisfied]);   // eslint-disable-line react-hooks/exhaustive-deps

  const filtOrders = bundle.metrics.orders;
  const TOTAL = totalOrders;
  const activeFilters = (() => {
    const dateKeys = new Set(['dateFrom', 'dateTo', 'deliveryDateFrom', 'deliveryDateTo', 'refundedDateFrom', 'refundedDateTo']);
    let n = (!isDefaultWindow(filters) && (filters.dateFrom || filters.dateTo)) ? 1 : 0;
    if (filters.deliveryDateFrom || filters.deliveryDateTo) n++;
    if (filters.refundedDateFrom || filters.refundedDateTo) n++;
    Object.entries(filters).forEach(([k, v]) => {
      if (dateKeys.has(k) || !v?.length) return;
      // The default status exclusion is the baseline view, not a filter the
      // user applied — only count it once they change it.
      if (k === 'lineStatusesExclude' && sameSet(v, DEFAULT_LINE_STATUS_EXCLUDE)) return;
      n++;
    });
    return n;
  })();
  const updatedAt = lastUpdated
    ? lastUpdated.toLocaleTimeString('en-IN', { hour:'2-digit', minute:'2-digit', hour12:false })
    : '--:--';

  // Click-to-drill: a page hands back a partial filter (e.g. { channels:['flipkart'] })
  // and the whole dashboard narrows to it. Merged onto the current filters, so a
  // channel click keeps the active date window and status exclusions rather than
  // silently resetting them. Clicking the value that is already the sole
  // selection clears it, so the same click toggles the drill off.
  const drillTo = useCallback((patch) => {
    if (!patch) return;
    setFilters(f => {
      const next = { ...f };
      for (const [k, v] of Object.entries(patch)) {
        const val = Array.isArray(v) ? v : [v];
        const cur = Array.isArray(f[k]) ? f[k] : [];
        const already = cur.length === val.length && val.every(x => cur.includes(x));
        next[k] = already ? [] : val;
      }
      return next;
    });
  }, []);

  const renderPage = () => {
    const p = { data: bundle, filters, goto: setPage, drillTo };
    switch(page) {
      case 'observations': return <ObservationsPage {...p}/>;
      case 'targets':    return <TargetsPage    {...p}/>;
      case 'funnel':     return <FunnelPage     {...p}/>;
      case 'revenue':    return <RevenuePage    {...p}/>;
      case 'channels':   return <ChannelsPage   {...p}/>;
      case 'products':   return <ProductsPage   {...p}/>;
      case 'skusummary': return <SKUPage        {...p}/>;
      case 'components': return <ComponentSummaryPage {...p}/>;
      case 'geographic': return <GeographicPage {...p}/>;
      case 'coupons':    return <CouponsPage    {...p}/>;
      case 'ecomwallah': return <EcomWallahPage {...p}/>;
      case 'rawdata':    return <RawDataPage    {...p}/>;
      case 'batches':    return <BatchesPage/>;
      default:           return <OverviewPage   {...p}/>;
    }
  };
  // Built only when the page, its data or the filters change. It used to be
  // rebuilt - every chart and table with it - whenever ANY header state moved:
  // opening the filter drawer, the "Updating" dot, the clock, the theme.
  const pageEl = useMemo(renderPage,
    [page, bundle, filters, setPage, drillTo]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Height comes from .app-shell so it can use dvh: on a phone 100vh is the
  // viewport with the URL bar HIDDEN, so a fixed 100vh puts the bottom of the
  // page permanently behind the browser chrome.
  return (
    <div className="app-shell" style={{ display:'flex', overflow:'hidden', background:'var(--bg)' }}>
      <Sidebar page={page} setPage={setPage}/>

      <div style={{ flex:1, display:'flex', flexDirection:'column', overflow:'hidden', minWidth:0 }}>
        {/* ── Top header ── */}
        <div className="app-header" style={{
          background:'var(--surface)', borderBottom:'1px solid var(--border)',
          padding:'12px 20px', display:'flex', alignItems:'center',
          gap:14, flexShrink:0,
        }}>
          {/* Mobile hamburger (Sidebar renders the actual button, but we need space for it) */}
          <div id="mob-menu-placeholder" style={{ display:'none' }}>
            <div id="mob-menu-btn"/>
          </div>

          <div className="app-titlewrap" style={{ flex:1, minWidth:0 }}>
            <div className="app-eyebrow" style={{ fontSize:10, fontWeight:700, color:'var(--text3)', letterSpacing:'.12em', textTransform:'uppercase', marginBottom:1 }}>{PAGE_EYEBROW[page]}</div>
            <div className="app-title" style={{ fontFamily:'var(--serif)', fontWeight:700, fontSize:20, color:'var(--text)', letterSpacing:'-0.01em' }}>{PAGE_LABELS[page]}</div>
          </div>

          {/* Global search (⌘K) */}
          {!loading && <GlobalSearch data={bundle} goto={setPage}/>}

          {/* Theme switcher */}
          <div className="app-theme" style={{ display:'flex', gap:2, background:'var(--surface2)', border:'1px solid var(--border)', borderRadius:8, padding:3, flexShrink:0 }}>
            {[['light','☀️','Day'],['dark','🌙','Night'],['warm','🔥','Warm']].map(([t,ic,lbl]) => (
              <button key={t} onClick={() => setTheme(t)} title={lbl} style={{
                padding:'4px 9px', borderRadius:6, fontSize:12, lineHeight:1,
                background: theme===t ? 'var(--surface)' : 'transparent',
                boxShadow: theme===t ? 'var(--shadow)' : 'none',
                border: theme===t ? '1px solid var(--border)' : '1px solid transparent' }}>{ic}</button>
            ))}
          </div>

          {/* Updated timestamp */}
          <div className="hide-mobile" style={{ display:'flex', alignItems:'center', gap:6, fontSize:11.5, color:'var(--text3)', flexShrink:0 }}>
            {/* Amber while the detail tables are still coming in behind the
                numbers already on screen — the page is usable, not stuck. */}
            <span style={{ width:7, height:7, borderRadius:'50%', background: (busy || bundle.extrasPending) ? 'var(--yellow)' : 'var(--green)', boxShadow: (busy || bundle.extrasPending)?'0 0 0 3px rgba(217,119,6,.15)':'0 0 0 3px rgba(22,163,74,.15)' }}/>
            {busy ? 'Updating…'
              : bundle.extrasPending ? 'Loading detail tables…'
              : <>Updated <b style={{ color:'var(--text2)', fontWeight:600 }}>{updatedAt}</b></>}
          </div>

          {/* FILTERS & PERIOD pill (opens the filter drawer). Batches Info has
              its own filters on the page; the orders drawer does not apply. */}
          {page !== 'batches' && <button className="app-filter" onClick={() => setFilterOpen(true)} style={{
            display:'flex', alignItems:'center', gap:10, padding:'7px 13px', borderRadius:11, flexShrink:0,
            background:'var(--surface)', border:'1px solid var(--border)', boxShadow:'var(--shadow)', color:'var(--text)' }}>
            <SlidersHorizontal size={16} color="var(--accent)"/>
            <div style={{ textAlign:'left', lineHeight:1.2 }}>
              <div style={{ fontSize:9, fontWeight:700, color:'var(--text3)', letterSpacing:'.08em' }}>FILTERS & PERIOD</div>
              <div style={{ fontSize:12.5, fontWeight:700, color:'var(--text)' }}>
                {/* The default window ends yesterday; a cleared bound falls
                    back to the same. See dateToLabel. */}
                {(filters.dateFrom || filters.dateTo) ? `${filters.dateFrom||'…'} → ${dateToLabel(filters.dateTo)}` : 'All dates'}
                {activeFilters > 0 && <span style={{ color:'var(--accent)' }}> · {activeFilters} active</span>}
              </div>
            </div>
            <ChevronDown size={15} color="var(--text3)"/>
          </button>}

          {/* Avatar + logout menu */}
          <div className="app-avatar" style={{ position:'relative', flexShrink:0 }}>
            <button onClick={() => setMenuOpen(o=>!o)} title={userEmail}
              style={{ width:34, height:34, borderRadius:'50%', background:'var(--accent-grad)', display:'flex', alignItems:'center', justifyContent:'center', fontWeight:800, fontSize:12, color:'#fff', textTransform:'uppercase' }}>
              {(userEmail || 'PW').slice(0,2)}
            </button>
            {menuOpen && (
              <>
                <div onClick={() => setMenuOpen(false)} style={{ position:'fixed', inset:0, zIndex:40 }}/>
                <div style={{ position:'absolute', right:0, top:42, zIndex:41, width:220, background:'var(--surface)', border:'1px solid var(--border)', borderRadius:10, boxShadow:'var(--shadow2)', overflow:'hidden' }}>
                  <div style={{ padding:'12px 14px', borderBottom:'1px solid var(--border)' }}>
                    <div style={{ fontSize:11, color:'var(--text3)' }}>Signed in as</div>
                    <div style={{ fontSize:13, fontWeight:600, color:'var(--text)', overflow:'hidden', textOverflow:'ellipsis' }}>{userEmail}</div>
                  </div>
                  <button onClick={onLogout} style={{ width:'100%', textAlign:'left', padding:'10px 14px', background:'transparent', color:'var(--red)', fontSize:13, fontWeight:600 }}
                    onMouseEnter={e=>e.currentTarget.style.background='var(--surface2)'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}>
                    Log out
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {/* ── Docked filters + page content ── */}
        <div style={{ flex:1, display:'flex', overflow:'hidden', minHeight:0 }}>
          <FilterPanel
            open={filterOpen}
            onClose={() => setFilterOpen(false)}
            filters={filters}
            onChange={setFilters}
            onReset={() => setFilters(DEFAULT_FILTERS)}
            dateBounds={{ minDate: bundle.meta.minDate, maxDate: bundle.meta.maxDate }}
          />
          <div className="page-scroll" style={{ flex:1, overflowY:'auto', padding:'16px 18px', position:'relative', minWidth:0 }}>
            {/* The backend now serves what it could load rather than failing
                outright when one month is unreadable at source. That is only
                safe if the gap is impossible to miss — a missing month would
                otherwise read as a month of zero sales. */}
            {!loading && !error && !!(bundle.meta?.missingWindows || []).length && (
              <div style={{ marginBottom:12, padding:'10px 13px', borderRadius:'var(--r)',
                            background:'var(--red-bg)', border:'1px solid var(--red)',
                            color:'var(--text)', fontSize:12 }}>
                <b>Some data is missing.</b> The source could not be read for{' '}
                {bundle.meta.missingWindows.map(w => `${w.from} → ${w.to}`).join(', ')}
                . Every figure below excludes that period, so totals covering it are understated.
                It is a fault on the data platform, not a filter you have set — retry later, or
                narrow the date range to avoid it.
              </div>
            )}
            {/* Live backend unreachable -> dataEngine served the last PUBLISHED
                snapshot instead of failing. The figures below are real but they
                are the UNFILTERED view, so this must be stated plainly: showing
                them silently under the user's filter would be a quiet lie. */}
            {!loading && !error && bundle._stale && (
              <div style={{ marginBottom:12, padding:'10px 13px', borderRadius:'var(--r)',
                            background:'var(--yellow-bg)',
                            border:'1px solid var(--yellow)',
                            color:'var(--text)', fontSize:12 }}>
                <b>Showing the last published data{bundle._stale.at ? ` (to ${bundle._stale.at})` : ''}.</b>{' '}
                {bundle._stale.applied
                  ? <>The live backend could not be reached, so this is the pre-built copy of
                     your filter. The figures ARE filtered as you asked — they are simply as
                     of the last publish rather than live.</>
                  : <>The live backend could not be reached and no pre-built copy of this
                     filter exists, so your filters are <b>not</b> applied — these are the
                     full, unfiltered figures.</>}
                {' '}This happens when the dashboard host is off or off the VPN.
                <span style={{ color:'var(--text3)' }}> ({bundle._stale.why})</span>
              </div>
            )}
            {loading
              ? <StateMsg title="Loading orders from Trino…" sub="First load fetches the full dataset into the API (can take ~a minute); filtering after that is fast." spinner/>
              : error
                ? <StateMsg title="Could not load data" sub={error} action={{ label:'Retry', onClick: () => load(filters) }} tone="error"/>
                : pageEl}
          </div>
        </div>
      </div>

      {/* Floating EcomWallah assistant (hidden while on its full page) */}
      {!loading && page !== 'ecomwallah' && <ChatWidget data={bundle}/>}

      <style>{`
        @media (max-width: 768px) {
          #mob-menu-placeholder { display: flex !important; }
        }
      `}</style>
    </div>
  );
}
