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
// Needs config/finance.js (copy from config/finance.example.js) to POST/verify. --dry works without it.

const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const { OUTPUT_DIR } = require('./lib/browser');
const { fetchSheetCsv, extractAccountingPeriod, sheetId } = require('./lib/sheets');
const { loadFinanceConfig, resolveSheet, postFinanceStatement, verifyFinanceStatement, STATEMENTS } = require('./lib/finance');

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

// hotel code (bkvillage) OR property code (BKV) -> property code
function toProperty(key) {
  const k = String(key).trim();
  const h = hotels.find((x) => x.code.toLowerCase() === k.toLowerCase() || x.property.toLowerCase() === k.toLowerCase());
  return h ? h.property : k.toUpperCase();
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
  const work = [];
  for (const property of props) {
    for (const statement of statements) {
      if (!STATEMENTS.includes(statement)) { console.log(`  ⚠️  unknown statement "${statement}" — skipping`); continue; }
      const s = resolveSheet(cfg, property, statement);
      if (!s || !s.id) { console.log(`  ⚠️  ${property}/${statement}: no sheet id in config/finance.js — skipping`); continue; }
      work.push({ property, statement, id: s.id, tab: s.tab, gid: s.gid });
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
  for (const w of work) {
    const sheetUrl = `https://docs.google.com/spreadsheets/d/${w.id}/edit`;
    const label = `${w.property}/${w.statement}`;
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
      const dest = path.join(OUTPUT_DIR, `finance-${w.property}-${w.statement}-${tag}.csv`);
      fs.writeFileSync(dest, fetched.csv);
      console.log(`  💾 saved -> ${dest}`);
    }

    if (DRY) { results.push({ ...w, ok: true, stage: 'dry', bytes: fetched.bytes, period }); continue; }

    const meta = { property: w.property, statement: w.statement, period, currency: cfg.currency, source: cfg.source, sheetId: w.id, sheetUrl, tab: w.tab };
    try {
      process.stdout.write('  ↑ posting to finance dashboard … ');
      const res = await postFinanceStatement({ csv: fetched.csv, meta, cfg });
      console.log(`✅ ok (HTTP ${res._status})`);
      results.push({ ...w, ok: true, stage: 'posted', bytes: fetched.bytes, period, status: res._status });
    } catch (e) {
      if (e && e.status === 409) { console.log('🔒 period locked (FINAL) — left as-is'); results.push({ ...w, ok: true, stage: 'locked', period }); }
      else { console.log(`❌ ${e.message}`); results.push({ ...w, ok: false, stage: 'post', reason: e.message, period }); }
    }
  }

  const ok = results.filter((r) => r.ok).length;
  const failed = results.length - ok;
  console.log(`\n=== done: ${ok} ok, ${failed} failed ===`);
  if (RESULT_JSON) {
    try { fs.writeFileSync(RESULT_JSON, JSON.stringify({ ok, failed, results }, null, 2)); } catch (_) { /* ignore */ }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
