/**
 * PW Store Daily Report — Google Apps Script
 * Sheet: "PW Store Daily Report"
 *
 * MANUAL SEND ONLY. There is no time-based trigger any more — the report is
 * built and mailed from the "PW Report" menu when you choose to send it.
 * If a 9 AM trigger was installed earlier, run `removeAllTriggers` ONCE to
 * kill it, otherwise it keeps firing from the old saved project.
 *
 * Styling follows the dashboard: navy header bands, banded rows, a navy TOTAL
 * row, and coloured status pills for deltas.
 *
 * The CSV lives on the Vercel domain, which is stable — the backend's own
 * address changes whenever its tunnel restarts, so the script must never point
 * at that directly or it will break roughly once a week.
 *
 * ── SETUP ───────────────────────────────────────────────────────────────────
 *   1. Extensions → Apps Script, paste this file over Code.gs, Save.
 *   2. Project Settings → time zone (GMT+05:30) India Standard Time.
 *   3. Run `removeAllTriggers` once (kills the old 9 AM job). Approve prompts.
 *   4. Reload the sheet → "PW Report" menu appears.
 *      Refresh sheet → Preview email → Send report.
 *
 * ── DO NOT RUN `onOpen` FROM THE EDITOR ─────────────────────────────────────
 *   It only does something when the SHEET is opened. Pressing Run on it in the
 *   Apps Script editor gives:
 *       "Cannot call SpreadsheetApp.getUi() from this context"
 *   That is expected, not a fault — there is no menu bar to attach to. Reload
 *   the spreadsheet instead. Same for `previewEmail` and `sendReportTo`, which
 *   open dialogs; run those from the PW Report menu.
 *   Safe to run from the editor: `removeAllTriggers`, `checkTriggers`,
 *   `refreshSheetOnly`, `runDailyReport`.
 * ────────────────────────────────────────────────────────────────────────────
 */

var CONFIG = {
  CSV_URL: 'https://pw-orders-live.vercel.app/data/daily_report.csv',

  // If RECIPIENTS is left blank, the report goes to the CC address instead.
  RECIPIENTS: '',

  CC: 'nikita.pingale@pw.live',

  SUBJECT_PREFIX: 'Ecommerce Daily Report',
  DATA_TAB: 'Raw Data',
  REPORT_TAB: 'Sheet1',
  DASHBOARD_URL: 'https://pw-orders-live.vercel.app',

  // Refuse to email figures older than this.
  MAX_AGE_DAYS: 2,

  // true = block sending on stale data.
  // false = send with a red banner.
  BLOCK_STALE_SEND: false
};

// 1P order health block at the foot of the report (PW Store + Shopify).
// One column group per entity, in this order.
var OH_ENTITIES = ['1P (PW Store + Shopify)', 'PW Store', 'Shopify'];
// kind: int = order count with a "% of orders" share; lakh = revenue;
// chg = % change (vs day before for Yesterday, vs same days last month for MTD).
var OH_METRICS = [
  { label: 'Total orders',              val: 'orders',                        pct: 'ALL',           kind: 'int'  },
  { label: 'Successful orders',         val: 'successful_orders',             pct: 'success_pct',   kind: 'int'  },
  { label: 'Cancelled orders',          val: 'cancelled_orders',              pct: 'cancelled_pct', kind: 'int'  },
  { label: 'RTO orders',                val: 'rto_orders',                    pct: 'rto_pct',       kind: 'int'  },
  { label: 'Prepaid orders',            val: 'prepaid_orders',                pct: 'prepaid_pct',   kind: 'int'  },
  { label: 'COD orders',                val: 'cod_orders',                    pct: 'cod_pct',       kind: 'int'  },
  { label: 'Total revenue',             val: 'revenue_lakhs',                 pct: null,            kind: 'lakh' },
  { label: 'Successful revenue',        val: 'successful_revenue_lakhs',      pct: null,            kind: 'lakh' },
  { label: 'Successful orders change',  val: 'successful_orders_change_pct',  pct: null,            kind: 'chg'  },
  { label: 'Successful revenue change', val: 'successful_revenue_change_pct', pct: null,            kind: 'chg'  },
];
var OH_NOTE = '1P only: PW Store + Shopify. Counted straight from the order systems: total orders '
  + 'include cancelled and RTO orders, and PW Store comes from the store\'s own order tables, so these '
  + 'totals differ from the channel tables above. ABSOLUTE_ZERO, CASH and FOC payments are excluded. '
  + 'Every % is a share of that column\'s total orders.';

// Section order in the report tab and the email. Badge letters are auto-assigned.
// `scopes` lists which tables each section shows. Left out by request:
// Publication Books MTD, both Stationery & Merchandise tables, and the
// Inclined / Declined movers.
var SECTIONS = [
  { key: 'Channel Summary',          title: 'Channel Summary',          eyebrow: 'Orders & revenue · by channel',      scopes: ['Yesterday', 'MTD'] },
  { key: 'Product Type Summary',     title: 'Product Type Summary',     eyebrow: 'Orders & revenue · by product type', scopes: ['Yesterday', 'MTD'] },
  { key: 'Top 10 Publication Books', title: 'Top 10 Publication Books', eyebrow: 'Top sellers · publication books',    scopes: ['Yesterday'] },
];

// Movers tables (Inclined / Declined products) are switched off by request.
var SHOW_MOVERS = false;

/* Palette lifted from the dashboard. */
var C = {
  navy:     '#1B3A6B',
  navyDark: '#15305A',
  navyLine: '#2C4E85',
  ink:      '#12213A',
  muted:    '#64748B',
  page:     '#F1F4F9',
  card:     '#FFFFFF',
  rowAlt:   '#F0F4FA',
  border:   '#D7DEEA',
  green:    '#0F7B3E',
  greenBg:  '#E7F6EC',
  red:      '#DC2626',
  redBg:    '#FDE8EC',
  orange:   '#EA580C',
  blue:     '#1D4ED8',
  blueBg:   '#E8F0FE',
  amberBg:  '#FFF7E8',
  amberBd:  '#F0C99A',
  amberInk: '#8A4B08',
};


/* ── entry points ─────────────────────────────────────────────────────────── */

/**
 * SpreadsheetApp.getUi() only exists when the script runs WITH the spreadsheet
 * open. Pressing Run in the Apps Script editor has no UI context and throws
 * "Cannot call SpreadsheetApp.getUi() from this context" — which looks like a
 * broken script but is not. Returns null there so callers can degrade instead.
 */
function ui_() {
  try { return SpreadsheetApp.getUi(); } catch (e) { return null; }
}

/** Toast if there is a spreadsheet to toast on; otherwise just log. */
function toast_(msg, title, secs) {
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(msg, title || 'PW Report', secs || 6);
  } catch (e) {
    Logger.log('%s: %s', title || 'PW Report', msg);
  }
}

/**
 * Menu. Nothing here runs on a schedule.
 *
 * Do NOT press Run on this from the editor — it only does anything when the
 * sheet is opened. Reload the spreadsheet and the "PW Report" menu appears.
 */
function onOpen() {
  var ui = ui_();
  if (!ui) {
    Logger.log('onOpen has no UI context — this happens when you Run it from the '
      + 'editor. Nothing is wrong: reload the spreadsheet and the PW Report menu appears.');
    return;
  }
  ui.createMenu('PW Report')
    .addItem('Refresh sheet (no email)', 'refreshSheetOnly')
    .addItem('Preview email', 'previewEmail')
    .addSeparator()
    .addItem('Send report now', 'runDailyReport')
    .addItem('Send report to…', 'sendReportTo')
    .addSeparator()
    .addItem('Check scheduled triggers', 'checkTriggers')
    .addItem('Remove all automatic triggers', 'removeAllTriggers')
    .addToUi();
}

/** Builds the sheet and mails the report to CONFIG.RECIPIENTS. */
function runDailyReport() {
  sendReport_(CONFIG.RECIPIENTS, CONFIG.CC);
}

/** Same report, one-off recipients typed in at send time. */
function sendReportTo() {
  var ui = ui_();
  if (!ui) {
    throw new Error('This one asks for the address in a dialog, so it needs the sheet open. '
      + 'Run it from the PW Report menu, not the editor.');
  }
  var res = ui.prompt('Send report to',
    'Comma-separated email addresses:', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  var to = res.getResponseText().trim();
  if (!to) { ui.alert('No address entered — nothing sent.'); return; }
  sendReport_(to, '');
}

/** Refresh the sheet without emailing — safe to run any time. */
function refreshSheetOnly() {
  var rows = fetchRows_();
  writeRawTab_(rows);
  writeReportTab_(rows, rows[0].report_date);
  toast_('Sheet refreshed for ' + prettyDate_(rows[0].report_date), 'Done', 6);
}

/** Renders the email in a dialog so it can be checked before sending. */
function previewEmail() {
  var ui = ui_();
  if (!ui) {
    throw new Error('Preview opens a dialog, so it needs the sheet open. '
      + 'Run it from the PW Report menu, not the editor.');
  }
  var rows = fetchRows_();
  var reportDate = rows[0].report_date;
  var html = buildEmailHtml_(rows, reportDate, staleness_(reportDate));
  ui.showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(1150).setHeight(760),
    'Preview — ' + prettyDate_(reportDate));
}

/** Deletes every trigger on this project. Run once to stop the old 9 AM job. */
function removeAllTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) { ScriptApp.deleteTrigger(t); });
  var msg = triggers.length
    ? 'Removed ' + triggers.length + ' trigger(s). The report is now manual only.'
    : 'No triggers were installed. The report is already manual only.';
  Logger.log(msg);
  var ui = ui_();
  if (ui) ui.alert(msg);          // no dialog when run from the editor; the log has it
}

/** Lists what is still scheduled, if anything. Safe to run from the editor. */
function checkTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  var msg = triggers.length
    ? triggers.map(function (t) {
        return '• ' + t.getHandlerFunction() + ' (' + t.getEventType() + ')';
      }).join('\n')
    : 'Nothing scheduled. The report only goes out when you send it.';
  Logger.log('Scheduled triggers:\n%s', msg);
  var ui = ui_();
  if (ui) ui.alert('Scheduled triggers', msg, ui.ButtonSet.OK);
}


/* ── send ─────────────────────────────────────────────────────────────────── */

/** MailApp wants "a@x.com, b@y.com". Accept a list too, so ['a', 'b'] works. */
function addrList_(v) {
  if (!v) return '';
  var list = Array.isArray(v) ? v : String(v).split(/[,;]/);
  return list.map(function (s) { return String(s).trim(); })
             .filter(function (s) { return s; })
             .join(', ');
}

function sendReport_(to, cc) {
  to = addrList_(to);
  cc = addrList_(cc);
  // MailApp needs a To address. With RECIPIENTS blank, send to the CC list.
  if (!to && cc) { to = cc; cc = ''; }
  if (!to) throw new Error('No recipients. Put at least one address in CONFIG.RECIPIENTS or CONFIG.CC.');
  var rows = fetchRows_();
  if (!rows.length) throw new Error('No rows in the CSV at ' + CONFIG.CSV_URL);

  var reportDate = rows[0].report_date;
  writeRawTab_(rows);
  writeReportTab_(rows, reportDate);

  var stale = staleness_(reportDate);
  if (stale && CONFIG.BLOCK_STALE_SEND) {
    throw new Error('Data is ' + stale + ' days old (' + reportDate
      + '). Send blocked. Refresh the dashboard backend, or set BLOCK_STALE_SEND to false.');
  }

  var head = headline_(rows, 'Yesterday');
  var subject = CONFIG.SUBJECT_PREFIX + ' — ' + prettyDate_(reportDate)
    + ' | Orders ' + fmtInt_(head.orders)
    + ' | Revenue ' + fmtLakh_(head.revenue_lakhs);
  if (stale) subject = '[STALE DATA] ' + subject;

  MailApp.sendEmail({
    to: to,
    cc: cc || undefined,
    subject: subject,
    htmlBody: buildEmailHtml_(rows, reportDate, stale),
    body: 'This report is HTML. Open it in an HTML-capable mail client.',
  });

  Logger.log('Sent for %s to %s', reportDate, to);
  toast_('Report for ' + prettyDate_(reportDate) + ' sent to ' + to, 'Sent', 8);
}


/* ── data ─────────────────────────────────────────────────────────────────── */

function fetchRows_() {
  var res = UrlFetchApp.fetch(CONFIG.CSV_URL, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    throw new Error('CSV fetch failed: HTTP ' + res.getResponseCode() + ' from ' + CONFIG.CSV_URL);
  }
  var table = Utilities.parseCsv(res.getContentText());
  if (!table.length) throw new Error('CSV is empty: ' + CONFIG.CSV_URL);
  var head = table.shift();
  var rows = table.map(function (r) {
    var o = {};
    head.forEach(function (h, i) { o[h] = r[i]; });
    return o;
  }).filter(function (o) {
    // Storefront traffic (Daily Active Users) is left out of the report by request.
    return o.report_date && o.section !== 'Daily Active Users';
  });
  if (!rows.length) throw new Error('CSV has a header but no data rows.');
  return rows;
}

function pick_(rows, section, scope) {
  return rows.filter(function (r) {
    return r.section === section && (!scope || r.scope === scope);
  });
}

function headline_(rows, scope) {
  var h = pick_(rows, 'Headline', scope)[0];
  return h || { orders: '0', revenue_lakhs: '0', orders_change_pct: '', revenue_change_pct: '' };
}

/** Days between the report date and today, in the script's time zone. */
function staleness_(reportDate) {
  var d = new Date(reportDate + 'T00:00:00');
  var today = new Date();
  var days = Math.floor((today - d) / 86400000);
  return days > CONFIG.MAX_AGE_DAYS ? days : 0;
}


/* ── sheet: raw tab ───────────────────────────────────────────────────────── */

function writeRawTab_(rows) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(CONFIG.DATA_TAB) || ss.insertSheet(CONFIG.DATA_TAB);
  sh.clear();

  // Read the header from the CSV itself rather than hard-coding it, so a new
  // column added upstream appears here instead of being silently dropped.
  var cols = Object.keys(rows[0]);

  var out = [cols];
  rows.forEach(function (r) {
    out.push(cols.map(function (c) {
      var v = r[c];
      if (v === '' || v === undefined || v === null) return '';
      return isNaN(v) ? v : Number(v);
    }));
  });

  sh.getRange(1, 1, out.length, cols.length)
    .setValues(safeGrid_(out))
    .setFontFamily('Inter')
    .setFontSize(10);
  sh.getRange(1, 1, 1, cols.length)
    .setBackground(C.navy).setFontColor('#FFFFFF').setFontWeight('bold')
    .setBorder(true, true, true, true, true, true, C.navyLine, SpreadsheetApp.BorderStyle.SOLID);
  sh.setFrozenRows(1);
  sh.autoResizeColumns(1, cols.length);
}


/* ── sheet: formatted report tab ──────────────────────────────────────────── */

function writeReportTab_(rows, reportDate) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(CONFIG.REPORT_TAB) || ss.insertSheet(CONFIG.REPORT_TAB);
  sh.clear();
  sh.clearConditionalFormatRules();
  var maxCols = 7;
  var r = 1;

  // Title band
  sh.getRange(r, 1, 1, maxCols).merge()
    .setValue('PW Store — Daily Report')
    .setBackground(C.navy).setFontColor('#FFFFFF')
    .setFontSize(15).setFontWeight('bold')
    .setVerticalAlignment('middle').setHorizontalAlignment('left');
  sh.setRowHeight(r, 34);
  r++;
  sh.getRange(r, 1, 1, maxCols).merge()
    .setValue(prettyDate_(reportDate) + '   ·   data is for the previous day   ·   built '
      + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'd MMM yyyy, h:mm a'))
    .setBackground(C.navyDark).setFontColor('#C7D6EC').setFontSize(9.5)
    .setVerticalAlignment('middle');
  sh.setRowHeight(r, 20);
  r += 2;

  // Banners
  var stale = staleness_(reportDate);
  if (stale) {
    sh.getRange(r, 1, 1, maxCols).merge()
      .setValue('These figures are ' + stale + ' days old — the dashboard backend has not refreshed since '
        + prettyDate_(reportDate) + '. Do not treat this as yesterday\'s trading.')
      .setBackground(C.redBg).setFontColor(C.red).setFontWeight('bold').setFontSize(10)
      .setWrap(true).setVerticalAlignment('middle');
    sh.setRowHeight(r, 30);
    r += 2;
  }
  // The "Provisional — this day is about N% complete" banner was removed by
  // request (24 Nov 2026).

  // KPI block
  var y = headline_(rows, 'Yesterday');
  var m = headline_(rows, 'MTD');
  r = eyebrow_(sh, r, 'Headline · yesterday and month to date', maxCols);
  var kpis = [
    ["Yesterday's Orders",  numOrBlank_(y.orders),         pctText_(y.orders_change_pct)  + ' vs day before'],
    ["Yesterday's Revenue", numOrBlank_(y.revenue_lakhs),  pctText_(y.revenue_change_pct) + ' vs day before'],
    ['MTD Orders',          numOrBlank_(m.orders),         pctText_(m.orders_change_pct)  + ' vs same days last month'],
    ['MTD Revenue',         numOrBlank_(m.revenue_lakhs),  pctText_(m.revenue_change_pct) + ' vs same days last month'],
  ];
  sh.getRange(r, 1, 1, 3).setValues([['Metric', 'Value', 'Change']]);
  styleHeader_(sh.getRange(r, 1, 1, 3));
  r++;
  sh.getRange(r, 1, kpis.length, 3).setValues(safeGrid_(kpis))
    .setBorder(true, true, true, true, true, true, C.border, SpreadsheetApp.BorderStyle.SOLID);
  sh.getRange(r,     2, 1, 1).setNumberFormat('#,##0');
  sh.getRange(r + 1, 2, 1, 1).setNumberFormat('₹#,##0.00" L"');
  sh.getRange(r + 2, 2, 1, 1).setNumberFormat('#,##0');
  sh.getRange(r + 3, 2, 1, 1).setNumberFormat('₹#,##0.00" L"');
  sh.getRange(r, 2, kpis.length, 1).setHorizontalAlignment('right').setFontWeight('bold');
  [y.orders_change_pct, y.revenue_change_pct,
   m.orders_change_pct, m.revenue_change_pct].forEach(function (v, i) {
    if (v === '' || v === undefined) return;
    sh.getRange(r + i, 3).setFontColor(Number(v) >= 0 ? C.green : C.red).setFontWeight('bold');
  });
  for (var k = 0; k < kpis.length; k++) {
    if (k % 2 === 1) sh.getRange(r + k, 1, 1, 3).setBackground(C.rowAlt);
  }
  r += kpis.length + 2;

  // Target vs achievement, before the breakdowns — it is the first thing read.
  var tgt = pick_(rows, 'Target vs Achievement', 'MTD');
  if (tgt.length) {
    r = eyebrow_(sh, r, 'Target vs achievement · month to date', maxCols);
    r = writeTargetTable_(sh, r, 'Target vs Achievement — Month to Date', tgt);
    r += 2;
  }

  // Each section, Yesterday then MTD
  SECTIONS.forEach(function (sec, idx) {
    var any = sec.scopes.some(function (s) { return pick_(rows, sec.key, s).length; });
    if (!any) return;
    r = eyebrow_(sh, r, sec.eyebrow, maxCols);
    sec.scopes.forEach(function (scope) {
      var data = pick_(rows, sec.key, scope);
      if (!data.length) return;
      r = writeSectionTable_(sh, r, letter_(idx) + '  ' + sec.title + ' — ' + scope
        + (scope === 'MTD' ? ' (vs same days last month)' : ''),
        data, true);
      r += 1;
    });
    r += 1;
  });

  // Movers
  var movers = [['Inclined Products', 'Inclined Products (vs day before)'],
                ['Declined Products', 'Declined Products (vs day before)']];
  if (!SHOW_MOVERS) movers = [];
  var haveMovers = movers.some(function (p) { return pick_(rows, p[0], 'Yesterday').length; });
  if (haveMovers) r = eyebrow_(sh, r, 'Movers · quantity change vs day before', maxCols);
  movers.forEach(function (pair) {
    var data = pick_(rows, pair[0], 'Yesterday');
    if (!data.length) return;
    r = writeMoverTable_(sh, r, pair[1], data);
    r += 2;
  });

  // 1P order health — PW Store + Shopify, under the whole report.
  var ohAny = ['Yesterday', 'MTD'].some(function (s) { return pick_(rows, '1P Order Health', s).length; });
  if (ohAny) {
    r = eyebrow_(sh, r, '1P order health · PW Store + Shopify', maxCols);
    ['Yesterday', 'MTD'].forEach(function (scope) {
      var data = pick_(rows, '1P Order Health', scope);
      if (!data.length) return;
      r = writeOrderHealthTable_(sh, r, '1P Order Health (PW Store + Shopify) — ' + scope
        + (scope === 'MTD' ? ' (vs same days last month)' : ''), data, scope);
      r += 1;
    });
    sh.getRange(r, 1, 1, maxCols).merge().setValue(OH_NOTE)
      .setFontColor(C.muted).setFontSize(9).setWrap(true).setVerticalAlignment('top');
    sh.setRowHeight(r, 30);
    r += 2;
  }

  // Footnote
  sh.getRange(r, 1, 1, maxCols).merge()
    .setValue('How these numbers are cut: exactly as the dashboard shows them — cancelled, refunded and '
      + 'returned lines are excluded.')
    .setBackground('#F8FAFD').setFontColor(C.muted).setFontSize(9).setWrap(true)
    .setBorder(true, true, true, true, false, false, C.border, SpreadsheetApp.BorderStyle.SOLID);
  sh.setRowHeight(r, 32);

  sh.getRange(1, 1, sh.getMaxRows(), maxCols).setFontFamily('Inter');
  sh.setColumnWidth(1, 360);
  for (var c = 2; c <= maxCols; c++) sh.setColumnWidth(c, 118);
  sh.setHiddenGridlines(true);
}

/** Small uppercase label above a table block, dashboard style. */
function eyebrow_(sh, r, text, width) {
  sh.getRange(r, 1, 1, width).merge()
    .setValue(text.toUpperCase())
    .setFontColor(C.muted).setFontSize(9).setFontWeight('bold')
    .setVerticalAlignment('bottom');
  sh.setRowHeight(r, 22);
  return r + 1;
}

function styleHeader_(range) {
  range.setBackground(C.navy).setFontColor('#FFFFFF').setFontWeight('bold').setFontSize(10)
    .setBorder(true, true, true, true, true, true, C.navyLine, SpreadsheetApp.BorderStyle.SOLID)
    .setHorizontalAlignment('center').setVerticalAlignment('middle').setWrap(true);
}

function writeSectionTable_(sh, r, title, data, withDelta) {
  sh.getRange(r, 1).setValue(title).setFontWeight('bold').setFontSize(11.5).setFontColor(C.ink);
  r++;

  var head = withDelta
    ? ['Name', 'Orders', 'Orders Δ', 'Revenue', 'Revenue Δ', 'AOV', 'Rev Contribution']
    : ['Name', 'Orders', 'Revenue', 'AOV', 'Rev Contribution'];

  sh.getRange(r, 1, 1, head.length).setValues([head]);
  styleHeader_(sh.getRange(r, 1, 1, head.length));
  sh.setRowHeight(r, 28);
  r++;

  var body = data.map(function (d) {
    return withDelta
      ? [d.entity, numOrBlank_(d.orders), pctNum_(d.orders_change_pct),
         numOrBlank_(d.revenue_lakhs), pctNum_(d.revenue_change_pct),
         numOrBlank_(d.aov), pctNum_(d.revenue_contribution_pct)]
      : [d.entity, numOrBlank_(d.orders), numOrBlank_(d.revenue_lakhs),
         numOrBlank_(d.aov), pctNum_(d.revenue_contribution_pct)];
  });

  sh.getRange(r, 1, body.length, head.length).setValues(safeGrid_(body)).setFontSize(10)
    .setBorder(true, true, true, true, true, true, C.border, SpreadsheetApp.BorderStyle.SOLID);

  // Number formats
  sh.getRange(r, 2, body.length, 1).setNumberFormat('#,##0');
  if (withDelta) {
    sh.getRange(r, 3, body.length, 1).setNumberFormat('+0.00%;-0.00%;0.00%');
    sh.getRange(r, 4, body.length, 1).setNumberFormat('₹#,##0.00" L"');
    sh.getRange(r, 5, body.length, 1).setNumberFormat('+0.00%;-0.00%;0.00%');
    sh.getRange(r, 6, body.length, 1).setNumberFormat('₹#,##0');
    sh.getRange(r, 7, body.length, 1).setNumberFormat('0.00%');
  } else {
    sh.getRange(r, 3, body.length, 1).setNumberFormat('₹#,##0.00" L"');
    sh.getRange(r, 4, body.length, 1).setNumberFormat('₹#,##0');
    sh.getRange(r, 5, body.length, 1).setNumberFormat('0.00%');
  }
  sh.getRange(r, 2, body.length, head.length - 1).setHorizontalAlignment('right');

  // Band the rows, invert the TOTAL row, colour the change columns.
  data.forEach(function (d, i) {
    var row = r + i;
    var isTot = d.entity === 'TOTAL';
    if (isTot) {
      sh.getRange(row, 1, 1, head.length)
        .setBackground(C.navy).setFontColor('#FFFFFF').setFontWeight('bold');
    } else if (i % 2 === 1) {
      sh.getRange(row, 1, 1, head.length).setBackground(C.rowAlt);
    }
    if (withDelta && !isTot) {
      [[3, d.orders_change_pct], [5, d.revenue_change_pct]].forEach(function (p) {
        if (p[1] === '' || p[1] === undefined) return;
        sh.getRange(row, p[0]).setFontColor(Number(p[1]) >= 0 ? C.green : C.red).setFontWeight('bold');
      });
    }
  });

  return r + body.length;
}

/**
 * Row label for the Target table. The CSV's catch-all row (revenue in
 * categories with no AOP target) is renamed by request; older CSVs still say
 * "(no target set)", so both spellings map to the new wording.
 */
function targetLabel_(entity) {
  return entity === '(no target set)' ? '(others - targets not mentioned in AOP)' : entity;
}

function writeTargetTable_(sh, r, title, data) {
  sh.getRange(r, 1).setValue(title).setFontWeight('bold').setFontSize(11.5).setFontColor(C.ink);
  r++;
  // Pace column removed by request; Achieved % (against the full month) stays.
  var head = ['Category', 'MTD Revenue', 'Month Target', 'Achieved % (full month)'];
  sh.getRange(r, 1, 1, head.length).setValues([head]);
  styleHeader_(sh.getRange(r, 1, 1, head.length));
  sh.setRowHeight(r, 28);
  r++;

  var body = data.map(function (d) {
    return [targetLabel_(d.entity), numOrBlank_(d.revenue_lakhs), numOrBlank_(d.target_lakhs),
            pctNum_(d.achieved_pct)];
  });
  sh.getRange(r, 1, body.length, head.length).setValues(safeGrid_(body)).setFontSize(10)
    .setBorder(true, true, true, true, true, true, C.border, SpreadsheetApp.BorderStyle.SOLID);
  sh.getRange(r, 2, body.length, 2).setNumberFormat('₹#,##0.00" L"');
  sh.getRange(r, 4, body.length, 1).setNumberFormat('0.0%');
  sh.getRange(r, 2, body.length, head.length - 1).setHorizontalAlignment('right');

  data.forEach(function (d, i) {
    var row = r + i;
    var isTot = d.entity === 'TOTAL';
    if (isTot) {
      sh.getRange(row, 1, 1, head.length)
        .setBackground(C.navy).setFontColor('#FFFFFF').setFontWeight('bold');
    } else if (i % 2 === 1) {
      sh.getRange(row, 1, 1, head.length).setBackground(C.rowAlt);
    }
  });
  return r + body.length;
}

/** Rows of the 1P order health block for one scope, keyed by entity name. */
function ohByEntity_(data) {
  var by = {};
  data.forEach(function (d) { by[d.entity] = d; });
  return by;
}

function ohChangeLabel_(m, scope) {
  return m.label + (scope === 'MTD' ? ' (vs same days last month)' : ' (vs day before)');
}

/**
 * 1P order health as a metric-by-entity grid: one row per metric, and for each
 * of 1P / PW Store / Shopify a value column and a "% of orders" column.
 */
function writeOrderHealthTable_(sh, r, title, data, scope) {
  sh.getRange(r, 1).setValue(title).setFontWeight('bold').setFontSize(11.5).setFontColor(C.ink);
  r++;
  var head = ['Metric'];
  OH_ENTITIES.forEach(function (e) { head.push(e, '% of orders'); });
  sh.getRange(r, 1, 1, head.length).setValues([head]);
  styleHeader_(sh.getRange(r, 1, 1, head.length));
  sh.setRowHeight(r, 28);
  r++;

  var by = ohByEntity_(data);
  var body = OH_METRICS.map(function (m) {
    var line = [m.kind === 'chg' ? ohChangeLabel_(m, scope) : m.label];
    OH_ENTITIES.forEach(function (e) {
      var d = by[e] || {};
      var v = d[m.val];
      line.push(m.kind === 'chg' ? pctNum_(v) : numOrBlank_(v));
      if (m.pct === 'ALL') line.push(d.orders ? 1 : '');
      else line.push(m.pct ? pctNum_(d[m.pct]) : '');
    });
    return line;
  });

  sh.getRange(r, 1, body.length, head.length).setValues(safeGrid_(body)).setFontSize(10)
    .setBorder(true, true, true, true, true, true, C.border, SpreadsheetApp.BorderStyle.SOLID);
  sh.getRange(r, 2, body.length, head.length - 1).setHorizontalAlignment('right');

  OH_METRICS.forEach(function (m, i) {
    var row = r + i;
    var fmt = m.kind === 'lakh' ? '₹#,##0.00" L"' : m.kind === 'chg' ? '+0.00%;-0.00%;0.00%' : '#,##0';
    for (var k = 0; k < OH_ENTITIES.length; k++) {
      var vc = 2 + k * 2;
      sh.getRange(row, vc).setNumberFormat(fmt).setFontWeight('bold');
      sh.getRange(row, vc + 1).setNumberFormat('0.00%').setFontColor(C.muted);
      if (m.kind === 'chg') {
        var v = (by[OH_ENTITIES[k]] || {})[m.val];
        if (v !== '' && v !== undefined) {
          sh.getRange(row, vc).setFontColor(Number(v) >= 0 ? C.green : C.red);
        }
      }
    }
    if (i % 2 === 1) sh.getRange(row, 1, 1, head.length).setBackground(C.rowAlt);
  });
  return r + body.length;
}

function writeMoverTable_(sh, r, title, data) {
  sh.getRange(r, 1).setValue(title).setFontWeight('bold').setFontSize(11.5).setFontColor(C.ink);
  r++;
  var head = ['Product', 'Yesterday Qty', 'Day Before Qty', 'Qty Diff'];
  sh.getRange(r, 1, 1, 4).setValues([head]);
  styleHeader_(sh.getRange(r, 1, 1, 4));
  sh.setRowHeight(r, 28);
  r++;

  var body = data.map(function (d) {
    return [d.entity, Number(d.qty || 0), Number(d.qty_prev || 0), Number(d.qty_diff || 0)];
  });
  sh.getRange(r, 1, body.length, 4).setValues(safeGrid_(body)).setFontSize(10)
    .setBorder(true, true, true, true, true, true, C.border, SpreadsheetApp.BorderStyle.SOLID);
  sh.getRange(r, 2, body.length, 3).setNumberFormat('#,##0').setHorizontalAlignment('right');
  sh.getRange(r, 4, body.length, 1).setNumberFormat('+#,##0;-#,##0;0');
  body.forEach(function (b, i) {
    sh.getRange(r + i, 4).setFontColor(b[3] >= 0 ? C.green : C.red).setFontWeight('bold');
    if (i % 2 === 1) sh.getRange(r + i, 1, 1, 4).setBackground(C.rowAlt);
  });
  return r + body.length;
}


/* ── email ────────────────────────────────────────────────────────────────── */

var FONT = 'Inter,Segoe UI,Helvetica,Arial,sans-serif';

function buildEmailHtml_(rows, reportDate, staleDays) {
  var y = headline_(rows, 'Yesterday');
  var m = headline_(rows, 'MTD');
  var h = [];

  h.push('<div style="font-family:' + FONT + ';background:' + C.page + ';padding:20px 14px">');
  h.push('<div style="max-width:1080px;margin:0 auto">');

  // Masthead
  h.push('<table style="width:100%;border-collapse:collapse;border-radius:10px 10px 0 0;overflow:hidden">'
    + '<tr><td style="background:' + C.navy + ';padding:18px 22px">'
    + '<div style="color:#BFD1EA;font-size:10.5px;font-weight:700;letter-spacing:.12em;'
    + 'text-transform:uppercase">PW Orders Intelligence Hub</div>'
    + '<div style="color:#fff;font-size:21px;font-weight:700;letter-spacing:-.2px;margin-top:3px">'
    + 'PW Store — Daily Report</div>'
    + '<div style="color:#BFD1EA;font-size:12px;margin-top:4px">' + prettyDate_(reportDate)
    + ' &nbsp;·&nbsp; data is for the previous day</div>'
    + '</td><td style="background:' + C.navy + ';padding:18px 22px;text-align:right;vertical-align:middle">'
    + '<a href="' + CONFIG.DASHBOARD_URL + '" style="display:inline-block;background:#fff;color:'
    + C.navy + ';font-size:12px;font-weight:700;text-decoration:none;border-radius:6px;'
    + 'padding:8px 14px;white-space:nowrap">Open dashboard →</a>'
    + '</td></tr></table>');
  h.push('<div style="background:' + C.card + ';border:1px solid ' + C.border
    + ';border-top:none;border-radius:0 0 10px 10px;padding:16px 18px 6px;margin-bottom:16px">');

  if (staleDays) {
    h.push('<div style="background:' + C.redBg + ';border:1px solid #F5B5C0;color:#A4231A;'
      + 'border-radius:8px;padding:11px 13px;margin-bottom:14px;font-size:12px;line-height:1.45">'
      + '<b>These figures are ' + staleDays + ' days old.</b> The dashboard backend has not '
      + 'refreshed since ' + prettyDate_(reportDate) + ' — most likely the machine running it '
      + 'was off. Do not treat this as yesterday\'s trading.</div>');
  }

  // The "Provisional — this day is about N% complete" banner was removed by
  // request (24 Nov 2026).

  // KPI cards
  h.push(eyebrowHtml_('Headline · yesterday and month to date'));
  h.push('<table style="width:100%;border-collapse:separate;border-spacing:9px 0;margin:0 -9px 6px"><tr>');
  h.push(kpiCard_("Yesterday's Orders",  fmtInt_(y.orders),           y.orders_change_pct));
  h.push(kpiCard_("Yesterday's Revenue", fmtLakh_(y.revenue_lakhs),   y.revenue_change_pct));
  h.push(kpiCard_('MTD Orders',          fmtInt_(m.orders),           m.orders_change_pct, 'vs same days last month'));
  h.push(kpiCard_('MTD Revenue',         fmtLakh_(m.revenue_lakhs),   m.revenue_change_pct, 'vs same days last month'));
  h.push('</tr></table>');
  // On the 1st, "month to date" IS yesterday, and its change compares one day
  // with the 1st of last month — often a sale day — so it reads as a collapse.
  var firstOfMonth = Number(String(reportDate).slice(8, 10)) === 1;
  if (firstOfMonth) {
    h.push('<div style="font-size:10.5px;color:' + C.muted + ';margin-top:2px">'
      + 'First day of the month: month to date is the same single day, and its change compares it '
      + 'with the 1st of last month only.</div>');
  }

  h.push('</div>');

  var tgtRows = pick_(rows, 'Target vs Achievement', 'MTD');
  if (tgtRows.length) h.push(emailTargets_(tgtRows));

  SECTIONS.forEach(function (sec, idx) {
    sec.scopes.forEach(function (scope, si) {
      // On the 1st the MTD table repeats yesterday's row for row.
      if (scope === 'MTD' && firstOfMonth) return;
      var data = pick_(rows, sec.key, scope);
      if (!data.length) return;
      h.push(emailTable_(sec.title + ' — ' + scope
        + (scope === 'MTD' ? ' (vs same days last month)' : ''),
        data, true, si === 0 ? sec.eyebrow : '', si === 0 ? letter_(idx) : ''));
    });
  });

  if (SHOW_MOVERS) {
    h.push(emailMovers_('Inclined Products (vs day before)',
      pick_(rows, 'Inclined Products', 'Yesterday'), 'Movers · quantity change vs day before'));
    h.push(emailMovers_('Declined Products (vs day before)',
      pick_(rows, 'Declined Products', 'Yesterday'), ''));
  }

  // 1P order health — PW Store + Shopify, under the whole report.
  var ohFirst = true;
  ['Yesterday', 'MTD'].forEach(function (scope) {
    if (scope === 'MTD' && firstOfMonth) return;
    var data = pick_(rows, '1P Order Health', scope);
    if (!data.length) return;
    h.push(emailOrderHealth_('1P Order Health (PW Store + Shopify) — ' + scope
      + (scope === 'MTD' ? ' (vs same days last month)' : ''),
      // Footnote on the last table shown: MTD, or Yesterday on the 1st.
      data, scope, ohFirst ? '1P order health · PW Store + Shopify' : '', scope === 'MTD' || firstOfMonth));
    ohFirst = false;
  });

  h.push('<div style="font-size:11px;color:' + C.muted + ';background:#F8FAFD;border:1px solid '
    + C.border + ';border-left:4px solid ' + C.navy + ';border-radius:8px;padding:11px 13px;'
    + 'margin-top:4px;line-height:1.5">'
    + '<b style="color:' + C.ink + '">How these numbers are cut:</b> exactly as the dashboard shows '
    + 'them — cancelled, refunded and returned lines are excluded, so every figure here matches the '
    + 'dashboard for the same dates.</div>');

  h.push('<div style="font-size:10.5px;color:#9AA6B8;text-align:center;margin-top:12px">'
    + 'Generated from the PW Orders Intelligence Hub · '
    + '<a href="' + CONFIG.DASHBOARD_URL + '" style="color:' + C.blue + ';text-decoration:none">'
    + 'open the dashboard</a></div>');
  h.push('</div></div>');
  return h.join('');
}

function eyebrowHtml_(text) {
  if (!text) return '';
  return '<div style="font-size:10px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;'
    + 'color:' + C.muted + ';margin:0 0 7px">' + esc_(text) + '</div>';
}

function badgeHtml_(letter) {
  return '<span style="display:inline-block;background:' + C.navy + ';color:#fff;width:21px;'
    + 'height:21px;line-height:21px;text-align:center;border-radius:5px;font-size:11.5px;'
    + 'font-weight:700;margin-right:8px">' + letter + '</span>';
}

function kpiCard_(label, value, change, note) {
  var sub = '<div style="font-size:11px;margin-top:5px;color:#9AA6B8">&nbsp;</div>';
  if (change !== '' && change !== undefined) {
    var n = Number(change);
    var col = n >= 0 ? C.green : C.red;
    var bg = n >= 0 ? C.greenBg : C.redBg;
    sub = '<div style="margin-top:6px"><span style="display:inline-block;background:' + bg
      + ';color:' + col + ';border-radius:999px;padding:2px 8px;font-size:10.5px;font-weight:700;white-space:nowrap">'
      + (n >= 0 ? '▲ ' : '▼ ') + Math.abs(n).toFixed(2) + '%</span>'
      + '<span style="font-size:10px;color:#9AA6B8;margin-left:5px">' + (note || 'vs day before')
      + '</span></div>';
  }
  return '<td style="background:' + C.card + ';border:1px solid ' + C.border + ';border-top:3px solid '
    + C.navy + ';border-radius:8px;padding:12px 14px;text-align:center;width:25%">'
    + '<div style="font-size:10px;color:' + C.muted + ';text-transform:uppercase;letter-spacing:.07em;'
    + 'font-weight:700">' + label + '</div>'
    + '<div style="font-size:25px;font-weight:700;color:' + C.ink + ';margin-top:5px;letter-spacing:-.5px">'
    + value + '</div>' + sub + '</td>';
}

function cardOpen_(title, eyebrowText, badge) {
  return '<div style="background:' + C.card + ';border:1px solid ' + C.border + ';border-radius:10px;'
    + 'padding:15px 17px;margin-bottom:14px">'
    + eyebrowHtml_(eyebrowText)
    + '<div style="font-size:13.5px;font-weight:700;color:' + C.ink + ';margin-bottom:10px">'
    + (badge ? badgeHtml_(badge) : '') + esc_(title) + '</div>';
}

function thRow_(head) {
  var s = ['<table style="width:100%;border-collapse:collapse;font-size:11.5px"><thead><tr>'];
  head.forEach(function (x, i) {
    s.push('<th style="background:' + C.navy + ';color:#fff;border:1px solid ' + C.navyLine
      + ';padding:8px 8px;text-align:' + (i === 0 ? 'left' : 'right') + ';font-weight:700;'
      + 'font-size:11px;letter-spacing:.01em">' + x + '</th>');
  });
  s.push('</tr></thead><tbody>');
  return s.join('');
}

function emailTable_(title, data, withDelta, eyebrowText, badge) {
  var head = withDelta
    ? ['Name', 'Orders', 'Orders Δ', 'Revenue', 'Revenue Δ', 'AOV', 'Rev Contribution']
    : ['Name', 'Orders', 'Revenue', 'AOV', 'Rev Contribution'];

  var s = [cardOpen_(title, eyebrowText, badge), thRow_(head)];

  data.forEach(function (d, i) {
    var isTot = d.entity === 'TOTAL';
    var bg = isTot ? C.navy : (i % 2 ? C.rowAlt : '#fff');
    var fg = isTot ? '#FFFFFF' : C.ink;
    var td = 'border:1px solid ' + (isTot ? C.navyLine : C.border) + ';padding:7px 8px;background:'
      + bg + ';color:' + fg + ';' + (isTot ? 'font-weight:700;' : '');
    var cells = [nameTd_(td, d.entity),
                 numTd_(td, fmtInt_(d.orders))];
    if (withDelta) cells.push(pctTd_(td, d.orders_change_pct, isTot));
    cells.push(numTd_(td, fmtLakh_(d.revenue_lakhs)));
    if (withDelta) cells.push(pctTd_(td, d.revenue_change_pct, isTot));
    cells.push(numTd_(td, d.aov === '' || d.aov === undefined ? '' : '₹' + fmtInt_(d.aov)));
    cells.push(numTd_(td, d.revenue_contribution_pct === '' ? ''
      : Number(d.revenue_contribution_pct).toFixed(2) + '%'));
    s.push('<tr>' + cells.join('') + '</tr>');
  });
  s.push('</tbody></table></div>');
  return s.join('');
}

function emailTargets_(data) {
  // Pace column removed by request.
  var head = ['Category', 'MTD Revenue', 'Month Target', 'Achieved %'];
  var s = [cardOpen_('Target vs Achievement — Month to Date', 'Target vs achievement · month to date', ''),
           thRow_(head)];

  data.forEach(function (d, i) {
    var isTot = d.entity === 'TOTAL';
    var bg = isTot ? C.navy : (i % 2 ? C.rowAlt : '#fff');
    var fg = isTot ? '#FFFFFF' : C.ink;
    var td = 'border:1px solid ' + (isTot ? C.navyLine : C.border) + ';padding:7px 8px;background:'
      + bg + ';color:' + fg + ';' + (isTot ? 'font-weight:700;' : '');
    s.push('<tr>'
      + '<td style="' + td + '">' + esc_(targetLabel_(d.entity)) + '</td>'
      + numTd_(td, fmtLakh_(d.revenue_lakhs))
      + numTd_(td, d.target_lakhs === '' || d.target_lakhs === undefined ? '—' : fmtLakh_(d.target_lakhs))
      + numTd_(td, d.achieved_pct === '' || d.achieved_pct === undefined ? '—'
          : Number(d.achieved_pct).toFixed(1) + '%')
      + '</tr>');
  });
  s.push('</tbody></table>'
    + '<div style="font-size:10.5px;color:' + C.muted + ';margin-top:8px;line-height:1.5">'
    + 'Achieved % is against the whole month, so it is held down while recent days are '
    + 'still filling in.</div></div>');
  return s.join('');
}

/** Email version of the 1P order health grid. `withNote` adds the footnote. */
function emailOrderHealth_(title, data, scope, eyebrowText, withNote) {
  var head = ['Metric'];
  OH_ENTITIES.forEach(function (e) { head.push(esc_(e), '% of orders'); });
  var s = [cardOpen_(title, eyebrowText, ''), thRow_(head)];
  var by = ohByEntity_(data);

  OH_METRICS.forEach(function (m, i) {
    var isTotal = m.pct === 'ALL';
    var bg = i % 2 ? C.rowAlt : '#fff';
    var td = 'border:1px solid ' + C.border + ';padding:7px 8px;background:' + bg + ';color:' + C.ink + ';'
      + (isTotal ? 'font-weight:700;' : '');
    var cells = ['<td style="' + td + '">' + esc_(m.kind === 'chg' ? ohChangeLabel_(m, scope) : m.label) + '</td>'];
    OH_ENTITIES.forEach(function (e) {
      var d = by[e] || {};
      var v = d[m.val];
      if (m.kind === 'chg') {
        cells.push(pctTd_(td, v, false));
      } else if (m.kind === 'lakh') {
        cells.push(numTd_(td, fmtLakh_(v)));
      } else {
        cells.push(numTd_(td, '<b>' + fmtInt_(v) + '</b>'));
      }
      var share = '';
      if (m.pct === 'ALL') share = d.orders ? '100.00%' : '';
      else if (m.pct && d[m.pct] !== '' && d[m.pct] !== undefined) share = Number(d[m.pct]).toFixed(2) + '%';
      cells.push('<td style="' + td + 'text-align:right;color:' + C.muted + ';white-space:nowrap">' + share + '</td>');
    });
    s.push('<tr>' + cells.join('') + '</tr>');
  });
  s.push('</tbody></table>');
  if (withNote) {
    s.push('<div style="font-size:10.5px;color:' + C.muted + ';margin-top:8px;line-height:1.5">'
      + esc_(OH_NOTE) + '</div>');
  }
  s.push('</div>');
  return s.join('');
}

function emailMovers_(title, data, eyebrowText) {
  if (!data.length) return '';
  var s = [cardOpen_(title, eyebrowText, ''),
           thRow_(['Product', 'Yesterday Qty', 'Day Before Qty', 'Qty Diff'])];
  data.forEach(function (d, i) {
    var bg = i % 2 ? C.rowAlt : '#fff';
    var td = 'border:1px solid ' + C.border + ';padding:7px 8px;background:' + bg + ';color:' + C.ink + ';';
    var diff = Number(d.qty_diff || 0);
    var up = diff >= 0;
    s.push('<tr>'
      + nameTd_(td, d.entity)
      + numTd_(td, fmtInt_(d.qty))
      + numTd_(td, fmtInt_(d.qty_prev))
      + '<td style="' + td + 'text-align:right">'
      + '<span style="display:inline-block;background:' + (up ? C.greenBg : C.redBg) + ';color:'
      + (up ? C.green : C.red) + ';border-radius:999px;padding:2px 8px;font-weight:700;font-size:11px;white-space:nowrap">'
      + (up ? '▲ ' : '▼ ') + fmtInt_(Math.abs(diff)) + '</span></td></tr>');
  });
  s.push('</tbody></table></div>');
  return s.join('');
}


/* ── small helpers ────────────────────────────────────────────────────────── */

function letter_(i) {
  return String.fromCharCode(65 + (i % 26));
}

function numTd_(td, v) {
  return '<td style="' + td + 'text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums">'
    + (v === '' || v === undefined ? '' : v) + '</td>';
}

/**
 * Name cell. Marketplace listing titles run to 200+ characters and turned each
 * top-10 row into three lines; cut them at a word boundary, full name on hover.
 */
function nameTd_(td, name) {
  var full = String(name == null ? '' : name);
  var max = 72;
  var shown = full;
  if (full.length > max) {
    shown = full.slice(0, max);
    var sp = shown.lastIndexOf(' ');
    if (sp > 40) shown = shown.slice(0, sp);
    shown = shown.replace(/[\s,|\-–(]+$/, '') + '…';
  }
  return '<td style="' + td + '" title="' + esc_(full).replace(/"/g, '&quot;') + '">'
    + esc_(shown) + '</td>';
}

function pctTd_(td, v, plain) {
  if (v === '' || v === undefined) return '<td style="' + td + 'text-align:right;color:#9AA6B8">—</td>';
  var n = Number(v);
  if (plain) {
    return '<td style="' + td + 'text-align:right"><b>' + (n >= 0 ? '+' : '') + n.toFixed(2) + '%</b></td>';
  }
  var up = n >= 0;
  return '<td style="' + td + 'text-align:right">'
    + '<span style="display:inline-block;background:' + (up ? C.greenBg : C.redBg) + ';color:'
    + (up ? C.green : C.red) + ';border-radius:999px;padding:2px 8px;font-weight:700;font-size:11px;white-space:nowrap">'
    + (up ? '▲ ' : '▼ ') + Math.abs(n).toFixed(2) + '%</span></td>';
}

function pctText_(v) {
  if (v === '' || v === undefined) return '—';
  var n = Number(v);
  return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
}

/** Sheets stores percentages as fractions, so 12.5% must go in as 0.125. */
function pctNum_(v) {
  return (v === '' || v === undefined) ? '' : Number(v) / 100;
}

function numOrBlank_(v) {
  return (v === '' || v === undefined) ? '' : Number(v);
}

function fmtInt_(v) {
  if (v === '' || v === undefined || v === null) return '';
  return Number(v).toLocaleString('en-IN');
}

/** Lakhs in, ₹ Lakh/Crore out. 145.6 → "₹1.46 Cr", 12.34 → "₹12.34 L". */
function fmtLakh_(v) {
  if (v === '' || v === undefined || v === null) return '';
  var n = Number(v);
  if (isNaN(n)) return String(v);
  if (Math.abs(n) >= 100) return '₹' + (n / 100).toFixed(2) + ' Cr';
  return '₹' + n.toFixed(2) + ' L';
}

function prettyDate_(iso) {
  var d = new Date(iso + 'T00:00:00');
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'EEEE, d MMMM yyyy');
}

/* Security revalidation E-15 (formula injection). setValues() treats a string
   starting with = + - @ (or a tab / carriage return) as a formula, so a product
   or channel name such as "=IMPORTXML(...)" arriving in the CSV would execute
   in this sheet. Every data grid goes through here first: such text gets a
   leading apostrophe, which Sheets stores as plain text and does not display.
   Real numbers (already typed as Number, or strings like "-5.2%") are left
   alone so formats and sorting keep working. */
function safeCell_(v) {
  if (typeof v !== 'string' || v === '') return v;
  if (!/^[=+\-@\t\r]/.test(v)) return v;
  if (/^[+\-]?[\d.,]+%?$/.test(v)) return v;
  return "'" + v;
}

function safeGrid_(grid) {
  return grid.map(function (row) { return row.map(safeCell_); });
}

function esc_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
