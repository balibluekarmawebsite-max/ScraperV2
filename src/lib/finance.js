// Finance feed uploader — posts VHP financial statements (P&L / Balance Sheet / Cash Flow)
// to the SEPARATE finance dashboard, as RAW CSV (the dashboard parses it; we don't).
//
// The statements live in vendor-maintained Google Sheets (see src/lib/sheets.js). We fetch
// the consolidated tab as CSV and POST it verbatim with a little metadata. This is a
// different system from the Sales Dashboard, so it has its own config/finance.js
// (git-ignored: holds the finance API token).

const fs = require('fs');
const path = require('path');
const { postJsonWithRetries, UploadError } = require('./uploader');

const STATEMENTS = ['pnl', 'balance_sheet', 'cash_flow'];

// Balance Sheet is posted tab-by-tab: the dashboard routes each tab to a different table
// (BS-Rp -> bs_lines, "Sched A.N" -> bs_schedule_items, Macro -> bs_accounts). This is the
// standard VHP vendor layout: the consolidated statement, 23 supporting schedules, and the
// COA ledger. BS-US$ is omitted by default (IDR only); add it per-property with a `tabs`
// override in config/finance.js if a property reports USD.
const BALANCE_SHEET_TABS = ['BS-Rp', ...Array.from({ length: 23 }, (_, i) => `Sched A.${i + 1}`), 'Macro'];

// Cash Flow posts ONE consolidated tab named "CASH FLOW". The workbook's first tab is a raw
// MACRO/COA ledger that must NOT be posted as the statement, so this is the default tab for
// cash_flow (a config `tab` overrides it). The dashboard reconciles ending cash to the BS.
const CASH_FLOW_TAB = 'CASH FLOW';

// Load config/finance.js (git-ignored) if present, else fall back to env.
// Token precedence: config.token -> FINANCE_IMPORT_TOKEN env -> config.tokenFile contents.
function loadFinanceConfig() {
  let cfg = {};
  try { cfg = require(path.join(__dirname, '..', '..', 'config', 'finance.js')); } // eslint-disable-line global-require
  catch (_) { cfg = {}; }
  let token = (cfg.token || process.env.FINANCE_IMPORT_TOKEN || '').toString().trim();
  if (!token && cfg.tokenFile) {
    try { token = fs.readFileSync(cfg.tokenFile, 'utf8').trim(); } catch (_) { /* ignore */ }
  }
  return {
    url: cfg.url || '',
    token,
    timeout: cfg.timeout || 180000,
    retryBackoffs: cfg.retryBackoffs || [2000, 4000, 8000, 16000],
    currency: cfg.currency || 'IDR',
    source: cfg.source || 'vhp:gl:financial-statement',
    sheets: cfg.sheets || {},
  };
}

// The statements endpoint. The configured URL is used VERBATIM when it already names a path
// (e.g. a Supabase function URL like https://<ref>.supabase.co/functions/v1/ingest). Only a
// bare origin gets the default /api/finance/statements appended.
function financeUrl(cfg) {
  const base = ((cfg && cfg.url) || '').trim();
  if (!base) throw new UploadError('no finance dashboard URL — set url in config/finance.js');
  let u;
  try { u = new URL(base); } catch (_) { throw new UploadError(`invalid finance url in config/finance.js: ${base}`); }
  if (u.pathname && u.pathname !== '/') return base; // has a path -> use as-is
  u.pathname = '/api/finance/statements';
  return u.toString();
}

// The verify URL: same endpoint + query (?property=&statement=&year=&month=).
function verifyUrl(cfg, { property, statement, year, month }) {
  const u = new URL(financeUrl(cfg));
  if (property) u.searchParams.set('property', String(property).toUpperCase());
  if (statement) u.searchParams.set('statement', statement);
  if (year) u.searchParams.set('year', String(year));
  if (month) u.searchParams.set('month', String(month));
  return u.toString();
}

// Resolve the Google Sheet (id + tab) for a property+statement from config.sheets.
function resolveSheet(cfg, property, statement) {
  const byProp = (cfg.sheets || {})[property] || (cfg.sheets || {})[String(property).toUpperCase()];
  if (!byProp) return null;
  const s = byProp[statement];
  if (!s) return null;
  return { id: s.id || s.sheetId || null, tab: s.tab || null, tabs: Array.isArray(s.tabs) ? s.tabs : null, gid: s.gid != null ? s.gid : null };
}

// POST one statement's raw CSV to the finance dashboard.
// meta: { property, statement, period, currency, source, sheetId, sheetUrl, tab }.
// Returns the dashboard's JSON (with ok/_status) or throws UploadError.
async function postFinanceStatement({ csv, meta, cfg }) {
  cfg = cfg || loadFinanceConfig();
  if (!meta || !meta.property) throw new UploadError('finance statement needs a property (BKDS|BKDU|BKV)');
  if (!meta.statement) throw new UploadError('finance statement needs a statement (pnl|balance_sheet|cash_flow)');
  if (!csv || !String(csv).trim()) throw new UploadError('finance statement CSV is empty');
  if (!cfg.token) throw new UploadError('no finance token — set token in config/finance.js, or the FINANCE_IMPORT_TOKEN env var');

  const payload = {
    property: String(meta.property).toUpperCase(),
    statement: meta.statement,
    period: meta.period || null,          // { label, year, month } best-effort from the CSV
    currency: meta.currency || cfg.currency || 'IDR',
    source: meta.source || cfg.source || 'vhp:gl:financial-statement',
    sheetId: meta.sheetId || null,
    sheetUrl: meta.sheetUrl || null,
    tab: meta.tab || null,
    format: 'csv',
    fetchedAt: new Date().toISOString(),
    csv: String(csv),                      // RAW — exactly as fetched, no reformatting
  };
  return postJsonWithRetries(financeUrl(cfg), payload, cfg);
}

// GET the verify endpoint for one (property, statement, year, month). Returns
// { ok, status, body, url }. Does not throw on a non-2xx (returns ok:false).
async function verifyFinanceStatement({ property, statement, year, month, cfg }) {
  cfg = cfg || loadFinanceConfig();
  if (!cfg.token) throw new UploadError('no finance token — set token in config/finance.js, or the FINANCE_IMPORT_TOKEN env var');
  if (typeof fetch !== 'function') throw new UploadError('this Node is too old for fetch — please use Node 18 or newer');
  const url = verifyUrl(cfg, { property, statement, year, month });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeout || 30000);
  try {
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${cfg.token}` }, signal: ctrl.signal });
    const text = await resp.text();
    let body = null; try { body = JSON.parse(text); } catch (_) { body = (text || '').slice(0, 300); }
    return { ok: resp.status >= 200 && resp.status < 300, status: resp.status, body, url };
  } finally { clearTimeout(timer); }
}

module.exports = { STATEMENTS, BALANCE_SHEET_TABS, CASH_FLOW_TAB, loadFinanceConfig, financeUrl, verifyUrl, resolveSheet, postFinanceStatement, verifyFinanceStatement };
