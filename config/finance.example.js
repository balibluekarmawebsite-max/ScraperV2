// Finance dashboard config — TEMPLATE.
//
//   copy config\finance.example.js  config\finance.js
//
// config/finance.js is git-ignored (it holds your finance API token) — it never leaves your PC.
// This is a SEPARATE system from the Sales Dashboard (config/dashboard.js).
module.exports = {
  // The finance dashboard's ingest endpoint — used VERBATIM (we POST here, and GET the same
  // URL + ?property=&statement=&year=&month= to verify). A URL that already has a path is
  // used as-is (e.g. a Supabase function URL like
  // https://<ref>.supabase.co/functions/v1/ingest); only a bare origin gets
  // /api/finance/statements appended. Ask your finance dashboard agent for it.
  url: 'https://your-finance-dashboard.example.com/functions/v1/ingest',

  // Bearer token for the finance API. Three ways (first one wins):
  //   1. paste it here as `token`;
  //   2. leave token '' and set the FINANCE_IMPORT_TOKEN environment variable;
  //   3. leave token '' and point `tokenFile` at a file that holds it (one line).
  token: '',
  // tokenFile: 'C:\\vhp-scraper\\finance_token.txt',

  timeout: 180000,
  retryBackoffs: [2000, 4000, 8000, 16000], // retried only on network / 429 / 5xx
  currency: 'IDR',
  source: 'vhp:gl:financial-statement',

  // The vendor Google Sheet behind each property's statement, taken from the VHP
  // "Financial Statement" dialog (the File Name cell's docs.google.com link).
  //
  // ⚠️  SECURITY: these sheets are UNLISTED ("anyone with the link"), so a sheet id IS read
  //     access to that statement. NEVER put real ids in config/finance.example.js or any
  //     committed file — only here in config/finance.js (git-ignored). Fill the ids below.
  //
  //   tab = the consolidated tab to export (P&L: "CONSILIDATION (IDR)").
  //   Leave tab null to export the sheet's FIRST tab (or set gid instead).
  //
  //   Balance Sheet is special: it's posted TAB BY TAB (the dashboard routes each tab to its
  //   own table), so you don't set a tab — the feed posts the standard set automatically:
  //   BS-Rp + the 23 "Sched A.N" schedules + Macro. Override with tabs:['BS-Rp', ...] only to
  //   change that set (e.g. to add 'BS-US$' for a property that reports USD).
  //
  //   Cash Flow posts the single "CASH FLOW" tab automatically (NOT the workbook's first tab,
  //   which is a raw MACRO ledger) — just give the id; a `tab` override is only for an oddly
  //   named sheet.
  // Get each property's sheet ids by running, e.g.:  node src/inspect-financial.js bkvillage
  sheets: {
    BKV: {
      pnl:           { id: '', tab: 'CONSILIDATION (IDR)' },
      balance_sheet: { id: '' },  // fans out to BS-Rp + 23 schedules + Macro automatically
      cash_flow:     { id: '' },  // posts the "CASH FLOW" tab automatically
    },
    BKDU: {
      pnl:           { id: '', tab: 'CONSILIDATION (IDR)' },
      balance_sheet: { id: '' },  // fans out to BS-Rp + 23 schedules + Macro automatically
      cash_flow:     { id: '' },  // posts the "CASH FLOW" tab automatically
    },
    BKDS: {
      pnl:           { id: '', tab: 'CONSILIDATION (IDR)' },
      balance_sheet: { id: '' },  // fans out to BS-Rp + 23 schedules + Macro automatically
      cash_flow:     { id: '' },  // posts the "CASH FLOW" tab automatically
    },
  },
};
