// ─────────────────────────────────────────────────────────────────────────────
//  What each page actually reads out of the summary bundle.
//
//  Before this existed every filter change recomputed the whole bundle: all 11
//  parts and all 20 `by` dimensions, ~30s of pandas over 1.5M rows, for pages
//  that render three tables. Measured: core 16.6-20.4s, extra 12.2-13.0s, with
//  `by` alone 9.9s / 1.2MB of it.
//
//  Now ONLY the visible page's needs are fetched. Switching page fetches that
//  page's parts if they are not already in hand — usually a server cache hit.
//  An eager full prefetch was tried and removed: it re-ran the row filter and
//  every aggregation for parts nobody had opened (36-39s of pandas per filter
//  change) and contended with the request the user was actually waiting on.
//
//  KEEPING THIS HONEST: if a page starts reading a new part or dimension and it
//  is not listed here, that page will render an EMPTY table rather than an
//  error — the bundle is merged onto EMPTY_BUNDLE, so missing keys are empty,
//  not undefined. When adding a chart, add what it reads here too.
//
//  Dimension keys are the DIM_COLS keys in scripts/aggregate.py; pages address
//  them through groupArr(data, '<column>') which maps column -> key via
//  COL2KEY in utils/dataEngine.js.
// ─────────────────────────────────────────────────────────────────────────────

// Parts every page needs regardless: `meta` carries row counts and the date
// range the header shows, `metrics` the KPI row. Both are cheap.
const BASE_PARTS = ['meta', 'metrics'];

export const PAGE_NEEDS = {
  overview: {
    parts: [...BASE_PARTS, 'by', 'date', 'customers'],
    // customers is only non-empty when scoped to B2B; the page hides it
    // otherwise. dau + funnel ride along with any bundle containing `date`.
    dims: ['channel', 'payment', 'orderCategory', 'orderStatus',
           'parent', 'materialType', 'purchaseLevel'],
  },
  // Keyed by the ROUTE id ('skusummary', see App.jsx). It was keyed 'sku', which
  // no route uses, so the SKU page fell through to FALLBACK: every filter change
  // there computed all 20 dimensions and never asked for the SKU table at all.
  skusummary: { parts: [...BASE_PARTS, 'sku'],           dims: [] },
  // Component Level Summary draws only what it fetches itself (/components).
  components: { parts: BASE_PARTS,                       dims: [] },
  coupons:    { parts: [...BASE_PARTS, 'couponStats'],   dims: ['coupon'] },
  // Target vs Achieved fetches its own part (fetchTargets); asking for it here
  // as well made every filter change compute it twice.
  targets:    { parts: BASE_PARTS,                       dims: [] },
  funnel:     { parts: [...BASE_PARTS, 'date'],          dims: [] },
  pendency:   { parts: [...BASE_PARTS, 'pendency'],      dims: ['orderStatus', 'parent', 'channel'] },
  geographic: { parts: [...BASE_PARTS, 'movers'],        dims: ['state', 'city'] },
  fulfilment: { parts: BASE_PARTS,                       dims: ['orderStatus', 'itemStatus', 'courier', 'warehouse'] },
  operations: { parts: BASE_PARTS,                       dims: ['warehouse', 'courier', 'oms', 'orderType', 'purchaseLevel', 'brand'] },
  // Observations scans dimensions dynamically (see utils/observations.js), so
  // it needs the wide set — it is the one page that genuinely wants them.
  observations: {
    parts: [...BASE_PARTS, 'by', 'date', 'movers'],
    dims: ['brand', 'courier', 'finance', 'materialType', 'oms',
           'parent', 'state', 'warehouse', 'channel'],
  },
  // Hidden today (see hiddenPages.js) but kept accurate so re-enabling one does
  // not silently render empty tables.
  channels: { parts: [...BASE_PARTS, 'movers'], dims: ['channel', 'payment', 'finance', 'orderCategory', 'oms', 'purchaseLevel'] },
  revenue:  { parts: [...BASE_PARTS, 'date'],   dims: ['channel', 'payment', 'finance', 'parent'] },
  products: { parts: [...BASE_PARTS, 'hierarchy'], dims: ['parent', 'materialType'] },
  // Raw Data pages its rows straight from /rows, and EcomWallah only reads
  // metrics — neither needs anything else out of the bundle.
  rawdata:  { parts: BASE_PARTS, dims: [] },
  actions:  { parts: BASE_PARTS, dims: [] },
  ecomwallah: { parts: BASE_PARTS, dims: [] },
  // Batches Info fetches its own data (/batches); nothing from the orders bundle.
  batches:  { parts: BASE_PARTS, dims: [] },
};

// Every part. Used only to record what a full snapshot response contains.
export const ALL_PARTS = [
  'meta', 'options', 'metrics', 'by', 'date', 'hierarchy', 'customers',
  'sku', 'pendency', 'couponStats', 'movers', 'targetAchievement',
];

const FALLBACK = { parts: [...BASE_PARTS, 'by', 'date'], dims: [] };

/** What the given page must have before it can paint. */
export function needsFor(pageId) {
  const n = PAGE_NEEDS[pageId] || FALLBACK;
  // `grans` is optional per page; absent means "whatever the server defaults
  // to" (all three), which is what the snapshot carries.
  // The dimension tables live in the `by` part, and the server only builds it
  // when `by` is asked for by name - listing `dims` alone returned NO tables.
  // A page that listed dimensions without `by` (Geographic, Coupons, Pendency,
  // Fulfilment, Operations) therefore kept showing the previous filter's
  // breakdowns under the new filter. Any page with dimensions gets `by`.
  const parts = n.dims.length && !n.parts.includes('by') ? [...n.parts, 'by'] : n.parts;
  return { grans: [], ...n, parts };
}
