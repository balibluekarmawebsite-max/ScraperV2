#!/usr/bin/env node
// Scraper-driven VHP financial export (one statement, one hotel) — a thin CLI over
// src/lib/vhpFinancialExport.js. Sets the Accounting Period, clicks the statement's export
// icon, confirms, and verifies the linked Google Sheet flipped to the target month.
//
//   node src/finance-export.js bkubud --statement=pnl --period=2026-11
//   node src/finance-export.js bkvillage --statement=balance_sheet --period=2026-11
//
// It DOES export (updates the gsheet — that's the point). It only touches the dialog's period
// + one export icon; never CLOSE MONTH / CLOSE YEAR / POSTING. To export AND post in one go,
// use: node src/finance.js --hotels=<h> --statements=<s> --period=YYYY-MM --export-first

const hotels = require('../config/hotels');
const { connect, cdpAlive } = require('./lib/browser');
const { loadFinanceConfig, resolveSheet } = require('./lib/finance');
const { exportStatement, DEFAULT_POLL_TAB } = require('./lib/vhpFinancialExport');

const ARGS = process.argv.slice(2);
const HOTEL_KEY = ARGS.find((a) => !a.startsWith('--'));
const STATEMENT = ((ARGS.find((a) => a.startsWith('--statement=')) || '').split('=')[1] || 'pnl').toLowerCase();
const PERIOD_ARG = (ARGS.find((a) => a.startsWith('--period=')) || '').split('=')[1] || '';
const POLL_MS = Number((ARGS.find((a) => a.startsWith('--poll=')) || '').split('=')[1]) || 120000;

function resolveHotel(key) {
  if (!key) return null;
  const k = key.toLowerCase();
  return hotels.find((h) => h.code.toLowerCase() === k || (h.property || '').toLowerCase() === k) || null;
}

(async () => {
  const hotel = resolveHotel(HOTEL_KEY);
  if (!hotel) {
    console.error(`usage: node src/finance-export.js <hotel> --statement=pnl|balance_sheet|cash_flow --period=YYYY-MM\n  hotels: ${hotels.map((h) => h.code).join(', ')}`);
    process.exit(2);
  }
  const m = /^(\d{4})-(\d{1,2})$/.exec(PERIOD_ARG);
  if (!m) { console.error('need --period=YYYY-MM, e.g. --period=2026-11'); process.exit(2); }
  const year = Number(m[1]);
  const month = Number(m[2]);

  let sheet = null;
  try { sheet = resolveSheet(loadFinanceConfig(), hotel.property, STATEMENT); } catch (_) { /* optional */ }
  const pollTab = (sheet && sheet.tab) || DEFAULT_POLL_TAB[STATEMENT] || null;

  console.log(`\n=== VHP financial export — ${hotel.code} (${hotel.property}) / ${STATEMENT} / ${year}-${String(month).padStart(2, '0')} ===`);
  console.log(`verify sheet : ${sheet && sheet.id ? `${sheet.id} (tab "${pollTab}")` : 'NONE in config — will skip the sheet verify'}`);

  if (!(await cdpAlive(hotel.port))) {
    console.error(`❌ no live window for ${hotel.code} on port ${hotel.port}. Open + log in that window first, then retry.`);
    process.exit(1);
  }
  const { page } = await connect(hotel);

  const res = await exportStatement(page, {
    statement: STATEMENT, year, month,
    sheetId: sheet && sheet.id ? sheet.id : null, pollTab, pollMs: POLL_MS,
  });

  if (res.ok) {
    console.log(`\n✅ EXPORT CONFIRMED — ${res.reason}. Ready to post with:\n   node src/finance.js --hotels=${hotel.code} --statements=${STATEMENT}`);
    process.exit(0);
  }
  console.log(`\n❌ EXPORT NOT CONFIRMED — ${res.reason}`);
  process.exit(1);
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
