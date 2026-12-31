#!/usr/bin/env node
// Finance feed — download VHP financial statements (P&L / Balance Sheet / Cash Flow) from
// the vendor Google Sheets and POST them RAW (CSV, as-is) to the finance dashboard, which
// parses them. No browser, no Google login: the sheets are UNLISTED (anyone-with-link).
//
// Usage (run from the ScraperV2 folder):
//   node src/finance.js                                  # all properties, P&L + Balance Sheet
//   node src/finance.js --hotels=bkvillage               # one property (P&L + Balance Sheet)
//   node src/finance.js --statements=pnl,balance_sheet   # choose statements
//   node src/finance.js --dry --save                     # fetch + save, DON'T post (test)
//   node src/finance.js --verify --hotels=bkvillage      # GET the dashboard's record (handshake)
//   node src/finance.js --sheet=<id> --tab="CONSILIDATION (IDR)" --property=BKV --statement=pnl --dry
//
// Balance Sheet fans out across tabs — each is one POST (statement:"balance_sheet", that tab's
// raw CSV) and the dashboard routes it (BS-Rp -> lines, "Sched A.N" -> schedules, Macro ->
// accounts). The standard set (BS-Rp + 23 schedules + Macro) is used automatically; limit it
// with --tabs=BS-Rp,"Sched A.1" or a `tabs:[...]` override in config/finance.js.
//
// Cash Flow posts the single consolidated "CASH FLOW" tab automatically (NOT the workbook's
// first tab, which is a raw MACRO/COA ledger). No config `tab` is needed for cash_flow.
//
// Needs config/finance.js (copy from config/finance.example.js) to POST/verify. --dry works without it.
// --export-first --period=YYYY-MM : first drive VHP to set that month + re-export each statement
//   (verified against the sheet), THEN read + post. Runs on the PC (needs the VHP windows open).

const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const { OUTPUT_DIR, connect, cdpAlive } = require('./lib/browser');
const { fetchSheetCsv, extractAccountingPeriod, sheetId } = require('./lib/sheets');
const { loadFinanceConfig, resolveSheet, postFinanceStatement, verifyFinanceStatement, STATEMENTS, BALANCE_SHEET_TABS, CASH_FLOW_TAB } = require('./lib/finance');
const { exportStatement, DEFAULT_POLL_TAB } = require('./lib/vhpFinancialExport');

const ARGS = process.argv.slice(2);
const has = (name) => ARGS.includes(`--${name}`);
const val = (name) => {
  const a = ARGS.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : undefined;
};
const list = (name) => (val(name) ? val(name).split(',').map((s) => s.trim()).filter(Boolean) : null);

const DRY = has('dry') || has('no-upload');
const SAVE = has('save');
const VERIFY = has('verify');
const YEAR = Number(val('year')) || 0;
const MONTH = Number(val('month')) || 0;
const HEAD = Number(val('head')) || 0;
const RESULT_JSON = val('result-json');
const EXPORT_FIRST = has('export-first');
// --period=YYYY-MM is the month we re-export in VHP (export-first); falls back to --year/--month.
const PERIOD = val('period');
const periodM = PERIOD ? /^(\d{4})-(\d{1,2})$/.exec(PERIOD) : null;
const EXP_YEAR = periodM ? Number(periodM[1]) : YEAR;
const EXP_MONTH = periodM ? Number(periodM[2]) : MONTH;

// hotel code (bkvillage) OR property code (BKV) -> property code
function toProperty(key) {
  const k = String(key).trim();
  const h = hotels.find((x) => x.code.toLowerCase() === k.toLowerCase() || x.property.toLowerCase() === k.toLowerCase());
  return h ? h.property : k.toUpperCase();
}
// property code (BKV) -> hotel object (for its CDP port), used by --export-first.
function propertyToHotel(property) {
  return hotels.find((x) => x.property.toLowerCase() === String(property).toLowerCase()) || null;
}

function buildWorkList(cfg) {
  // Ad-hoc single fetch (handy for testing before config/finance.js exists).
  if (val('sheet')) {
    return [{
      property: toProperty(val('property') || 'BKV'),
      statement: val('statement') || 'pnl',
      id: sheetId(val('sheet')),
      tab: val('tab') || null,
      gid: val('gid') || null,
    }];
  }
  const props = list('hotels') ? list('hotels').map(toProperty) : Object.keys(cfg.sheets || {});
  const statements = list('statements') || ['pnl', 'balance_sheet'];
  const tabsOverride = list('tabs'); // --tabs=BS-Rp,"Sched A.1" limits the balance_sheet tabs
  const work = [];
  for (const property of props) {
    for (const statement of statements) {
      if (!STATEMENTS.includes(statement)) { console.log(`  ⚠️  unknown statement "${statement}" — skipping`); continue; }
      const s = resolveSheet(cfg, property, statement);
      if (!s || !s.id) { console.log(`  ⚠️  ${property}/${statement}: no sheet id in config/finance.js — skipping`); continue; }
      // Balance Sheet is posted tab-by-tab (the dashboard routes each tab to its own table).
      // Verify is keyed by period only, so don't fan out there — one item is enough.
      if (statement === 'balance_sheet' && !VERIFY) {
        const tabs = tabsOverride || s.tabs || BALANCE_SHEET_TABS;
        for (const tab of tabs) work.push({ property, statement, id: s.id, tab, gid: null });
      } else {
        const defaultTab = statement === 'cash_flow' ? CASH_FLOW_TAB : (statement === 'balance_sheet' ? 'BS-Rp' : null);
        work.push({ property, statement, id: s.id, tab: s.tab || defaultTab, gid: s.gid });
      }
    }
  }
  return work;
}

async function main() {
  const cfg = loadFinanceConfig();
  const work = buildWorkList(cfg);
  if (!work.length) {
    console.error('nothing to do — configure sheets in config/finance.js, or pass --sheet=<id> --property=BKV --statement=pnl');
    process.exit(2);
  }
  console.log(`\n=== finance feed — ${work.length} statement(s)${DRY ? ' [DRY: no upload]' : ''} ===`);

  const results = [];
  const exportFailed = new Set();

  // --export-first: drive VHP to set the period and RE-EXPORT each statement before we read the
  // sheet, so a pull is self-contained and can never post a stale month. Runs on the PC (needs the
  // VHP windows + gviz). A failed/unconfirmed export marks that (property, statement) to be skipped
  // below — we post what the sheet actually shows for the target month, or nothing.
  if (EXPORT_FIRST) {
    if (!(EXP_YEAR && EXP_MONTH)) {
      console.error('--export-first needs a month: pass --period=YYYY-MM (e.g. --period=2026-11)');
      process.exit(2);
    }
    const pairs = [];
    const seenPair = new Set();
    for (const w of work) {
      const key = `${w.property}/${w.statement}`;
      if (seenPair.has(key)) continue; // balance_sheet fans out across tabs — export the sheet once
      seenPair.add(key);
      pairs.push({ property: w.property, statement: w.statement, id: w.id, key });
    }
    const byHotel = new Map(); // connect each VHP window once, export all its statements
    for (const p of pairs) {
      const hotel = propertyToHotel(p.property);
      if (!hotel) { console.log(`  ⚠️  ${p.property}: no hotel/port mapping — skipping its export`); exportFailed.add(p.key); continue; }
      if (!byHotel.has(hotel.code)) byHotel.set(hotel.code, { hotel, items: [] });
      byHotel.get(hotel.code).items.push(p);
    }
    console.log(`\n--- export-first: set period ${EXP_YEAR}-${String(EXP_MONTH).padStart(2, '0')} + re-export ${pairs.length} statement(s) in VHP ---`);
    for (const { hotel, items } of byHotel.values()) {
      if (!(await cdpAlive(hotel.port))) {
        console.log(`  ❌ ${hotel.code}: no live VHP window on port ${hotel.port} — skipping its exports (won't post stale data)`);
        for (const it of items) exportFailed.add(it.key);
        continue;
      }
      let page;
      try { ({ page } = await connect(hotel)); }
      catch (e) { console.log(`  ❌ ${hotel.code}: connect failed — ${e.message}`); for (const it of items) exportFailed.add(it.key); continue; }
      for (const it of items) {
        console.log(`  • ${it.key}: exporting for ${EXP_YEAR}-${String(EXP_MONTH).padStart(2, '0')} …`);
        try {
          const res = await exportStatement(page, { statement: it.statement, year: EXP_YEAR, month: EXP_MONTH, sheetId: it.id, pollTab: DEFAULT_POLL_TAB[it.statement] || null });
          if (res.ok) console.log(`    ✅ ${res.reason}`);
          else { console.log(`    ❌ ${res.reason}`); exportFailed.add(it.key); }
        } catch (e) { console.log(`    ❌ ${e.message}`); exportFailed.add(it.key); }
      }
    }
    if (exportFailed.size) console.log(`  ⚠️  ${exportFailed.size} export(s) not confirmed — those statements will be SKIPPED below (no stale posts).`);
  }

  for (const w of work) {
    const sheetUrl = `https://docs.google.com/spreadsheets/d/${w.id}/edit`;
    const label = `${w.property}/${w.statement}`;
    if (exportFailed.has(label)) {
      console.log(`\n• ${label}  tab=${w.tab || '(first)'} — ⏭  SKIPPED (export-first did not confirm ${EXP_YEAR}-${String(EXP_MONTH).padStart(2, '0')})`);
      results.push({ ...w, ok: false, stage: 'export-skip', reason: 'export-first not confirmed' });
      continue;
    }
    process.stdout.write(`\n• ${label}  tab=${w.tab || '(first)'}  ${w.id}\n`);

    // --verify: GET the dashboard's record for this (property, statement, year, month).
    // Uses --year/--month if given, else fetches the sheet just to read its period.
    if (VERIFY) {
      let y = YEAR, m = MONTH;
      if (!(y && m)) {
        try { const f = await fetchSheetCsv(w.id, { tab: w.tab, gid: w.gid }); const p = extractAccountingPeriod(f.csv); if (p) { y = p.year; m = p.month; } }
        catch (e) { console.log(`  ❌ could not read period: ${e.message}`); results.push({ ...w, ok: false, stage: 'verify-fetch', reason: e.message }); continue; }
      }
      try {
        const v = await verifyFinanceStatement({ property: w.property, statement: w.statement, year: y, month: m, cfg });
        console.log(`  🔎 verify ${y}-${String(m).padStart(2, '0')}: HTTP ${v.status} ${v.ok ? '✅' : '❌'} ${typeof v.body === 'object' ? JSON.stringify(v.body) : v.body}`);
        results.push({ ...w, ok: v.ok, stage: 'verify', status: v.status, year: y, month: m });
      } catch (e) { console.log(`  ❌ verify failed: ${e.message}`); results.push({ ...w, ok: false, stage: 'verify', reason: e.message }); }
      continue;
    }

    let fetched;
    try {
      fetched = await fetchSheetCsv(w.id, { tab: w.tab, gid: w.gid });
    } catch (e) {
      console.log(`  ❌ fetch failed: ${e.message}`);
      results.push({ ...w, ok: false, stage: 'fetch', reason: e.message });
      continue;
    }
    const period = extractAccountingPeriod(fetched.csv);
    console.log(`  ⬇ ${fetched.bytes} bytes, ${fetched.csv.split(/\r?\n/).length} rows${period ? `, period ${period.label}` : ', period (not found in CSV)'}`);
    if (HEAD > 0) console.log(fetched.csv.split(/\r?\n/).slice(0, HEAD).join('\n'));

    if (SAVE) {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      const tag = period ? `${period.year}-${String(period.month || 0).padStart(2, '0')}` : 'latest';
      // Balance Sheet writes one file per tab, so include the tab to avoid collisions.
      const tabSlug = (w.statement === 'balance_sheet' && w.tab) ? `-${w.tab.replace(/[^A-Za-z0-9.]+/g, '_')}` : '';
      const dest = path.join(OUTPUT_DIR, `finance-${w.property}-${w.statement}${tabSlug}-${tag}.csv`);
      fs.writeFileSync(dest, fetched.csv);
      console.log(`  💾 saved -> ${dest}`);
    }

    if (DRY) { results.push({ ...w, ok: true, stage: 'dry', bytes: fetched.bytes, period }); continue; }

    const meta = { property: w.property, statement: w.statement, period, currency: cfg.currency, source: cfg.source, sheetId: w.id, sheetUrl, tab: w.tab };
    try {
      process.stdout.write('  ↑ posting to finance dashboard … ');
      const res = await postFinanceStatement({ csv: fetched.csv, meta, cfg });
      const stored = [
        res.rows != null ? `${res.rows} rows` : null,
        res.metrics != null ? `${res.metrics} metrics` : null,
        res.sections != null ? `${res.sections} sections` : null,
        res.schedule ? `schedule ${res.schedule}` : null,
        res.reconciles === true ? 'reconciles ✓' : (res.reconciles === false ? 'RECONCILES:FALSE ⚠️' : null),
      ].filter(Boolean).join(', ');
      console.log(`✅ ok (HTTP ${res._status})${stored ? ` — ${stored}` : ''}`);
      results.push({ ...w, ok: true, stage: 'posted', bytes: fetched.bytes, period, status: res._status, rows: res.rows, metrics: res.metrics, sections: res.sections, reconciles: res.reconciles });
    } catch (e) {
      if (e && e.status === 409) { console.log('🔒 period locked (FINAL) — left as-is'); results.push({ ...w, ok: true, stage: 'locked', period }); }
      else { console.log(`❌ ${e.message}`); results.push({ ...w, ok: false, stage: 'post', reason: e.message, period }); }
    }
  }

  const ok = results.filter((r) => r.ok).length;
  const failed = results.length - ok;
  console.log(`\n=== done: ${ok} ok, ${failed} failed ===`);
  const needsRaw = results.filter((r) => r.reconciles === false || r.sections === 0);
  if (needsRaw.length) {
    console.log(`⚠️  ${needsRaw.length} posted but need review (reconciles:false or sections:0) — send the finance agent the raw CSV for: ${needsRaw.map((r) => `${r.property}/${r.statement}`).join(', ')}`);
  }
  if (RESULT_JSON) {
    try { fs.writeFileSync(RESULT_JSON, JSON.stringify({ ok, failed, results }, null, 2)); } catch (_) { /* ignore */ }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
