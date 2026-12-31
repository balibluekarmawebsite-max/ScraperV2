// uploader.js — POST a generated report CSV to the Blue Karma Sales Dashboard import
// API. A faithful port of the production Python scraper's uploader.py (/api/import path).
//
// Contract (see the vhpscraperdata repo's VHP_JOBS_INTEGRATION.md):
//   POST https://dashboard.bluekarmasecrets.com/api/import
//   Authorization: Bearer <token>
//   multipart/form-data: file=<the CSV>, property=BKDS|BKDU|BKV, section=B|C,
//                        week_ending=YYYY-MM-DD, source=scraperv2:<report>
//   Success = HTTP 2xx with JSON { "ok": true, "written": N, "via": "...", "source": "..." }.
//   `via` is "vhp" (the exact deterministic parser recognized the layout) or "ai"
//   (a fallback that approximates/truncates). For sections that need exactness we
//   pass requireVia:'vhp' and treat anything else as a format mismatch (a failure),
//   not a clean import. The DASHBOARD parses the CSV itself — we send the raw file.
//
// Retries network errors + 429/5xx with exponential backoff; a 2xx that returns the
// web app's HTML (a cold start after a restart) is treated as transient and retried.
// Raises UploadError on a non-retryable status (400/401/409/413/422/501), a `via`
// mismatch, or once retries are spent — so a bad upload is never silently dropped.
const fs = require('fs');
const path = require('path');

const DEFAULT_URL = 'https://dashboard.bluekarmasecrets.com/api/import';
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

class UploadError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
  }
}

// Load config/dashboard.js (git-ignored) if present, else fall back to defaults + env.
// Token precedence: config.token -> IMPORT_API_TOKEN env -> config.tokenFile contents.
function loadConfig() {
  let cfg = {};
  try { cfg = require(path.join(__dirname, '..', '..', 'config', 'dashboard.js')); } // eslint-disable-line global-require
  catch (_) { cfg = {}; }
  let token = (cfg.token || process.env.IMPORT_API_TOKEN || '').toString().trim();
  if (!token && cfg.tokenFile) {
    try { token = fs.readFileSync(cfg.tokenFile, 'utf8').trim(); } catch (_) { /* ignore */ }
  }
  return {
    url: cfg.url || DEFAULT_URL,
    token,
    timeout: cfg.timeout || 180000,
    retryBackoffs: cfg.retryBackoffs || [2000, 4000, 8000, 16000],
  };
}

// The Thursday that ends the current reporting week (weeks run Fri->Thu), 'YYYY-MM-DD'.
// Mirrors uploader.py.week_ending exactly (Python weekday(): Mon=0..Thu=3..Sun=6).
function weekEnding(d = new Date()) {
  const pyWeekday = (d.getDay() + 6) % 7; // JS Sun=0..Sat=6 -> Python Mon=0..Sun=6
  const back = (pyWeekday - 3 + 7) % 7;
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function errorDetail(status, text) {
  try {
    const j = JSON.parse(text);
    return j.error || JSON.stringify(j);
  } catch (_) {
    return (text || '').slice(0, 300);
  }
}

// One multipart POST. Returns a plain { status, text } or throws a network Error.
// `uploadName`, when given, is the filename sent in the multipart `file` part.
async function postOnce(url, token, fields, filePath, timeout, uploadName) {
  if (typeof fetch !== 'function' || typeof FormData !== 'function' || typeof Blob !== 'function') {
    throw new UploadError('this Node is too old for fetch/FormData — please use Node 18 or newer');
  }
  const buf = fs.readFileSync(filePath);
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  fd.append('file', new Blob([buf], { type: 'text/csv' }), uploadName || path.basename(filePath));

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }, // fetch sets multipart boundary itself
      body: fd,
      signal: ctrl.signal,
    });
    const text = await resp.text();
    return { status: resp.status, text, contentType: resp.headers.get('content-type') || '' };
  } finally {
    clearTimeout(timer);
  }
}

// POST one CSV to the import endpoint with retries. Returns the API's JSON (plus
// _status) on success; throws UploadError otherwise. `requireOk` true (the /api/import
// default) means only { ok: true } counts as success. `requireVia`, when set, also
// requires the response's `via` to equal it (else a format mismatch — not retried).
// `uploadName`, when set, is the filename sent in the multipart part.
async function uploadFile({ filePath, url, token, fields, requireOk = true, requireVia = null, uploadName = null, cfg }) {
  cfg = cfg || loadConfig();
  if (!fs.existsSync(filePath)) throw new UploadError(`file to upload not found: ${filePath}`);
  if (!token) {
    throw new UploadError(
      'no dashboard token — set token in config/dashboard.js, or the IMPORT_API_TOKEN env var'
    );
  }
  const backoffs = cfg.retryBackoffs || [];
  const timings = [];
  let attempt = 0;

  // Sleep + continue if retries remain, else throw. Returns true to continue.
  const retryOrThrow = async (msg, status = null) => {
    if (attempt <= backoffs.length) { await sleep(backoffs[attempt - 1]); return true; }
    throw new UploadError(`${msg} -> ${url} after ${attempt} attempt(s) [${timings.join(', ')}]`, status);
  };

  for (;;) {
    attempt += 1;
    const t0 = Date.now();
    let res;
    try {
      res = await postOnce(url, token, fields, filePath, cfg.timeout, uploadName);
    } catch (e) {
      if (e instanceof UploadError) throw e; // too-old-node etc: not retryable
      timings.push(`net-err ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      await retryOrThrow(`network error (${e.message})`);
      continue;
    }

    const { status, text, contentType } = res;
    timings.push(`${status} ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    if (status >= 200 && status < 300) {
      let body = null;
      try { body = JSON.parse(text); } catch (_) { body = null; }
      if (body && typeof body === 'object' && body.ok) {
        // Accepted — but if we required the exact parser, a `via` mismatch means the
        // dashboard fell back to its approximate parser because it didn't recognize
        // our CSV layout. That's a real failure (data would be approximate and, for
        // section B, could null fields); retrying won't fix a format problem, so
        // fail hard rather than report a clean import.
        if (requireVia && body.via !== requireVia) {
          throw new UploadError(
            `dashboard parsed the file with via='${body.via || 'unknown'}' but '${requireVia}' was required — the exact parser did not recognize the CSV layout, so the import would be approximate/incomplete. Not treating it as a clean import. [${timings.join(', ')}]`,
            status
          );
        }
        body._status = status; body._timings = timings;
        return body;
      }
      const looksHtml = /html/i.test(contentType) || (text || '').trimStart().startsWith('<');
      if (!requireOk && !looksHtml) {
        const result = (body && typeof body === 'object') ? body : {};
        result.ok = true; result._status = status; result._timings = timings;
        return result;
      }
      // 2xx but the web-app shell (cold start) or unexpected body — retry, then fail.
      const snippet = (text || '').slice(0, 140).replace(/[\r\n]+/g, ' ');
      await retryOrThrow(`got ${status} but not the API's JSON (content-type ${contentType}; likely a cold start). First bytes: ${snippet}`, status);
      continue;
    }

    // Non-2xx: retry transient, hard-fail the rest.
    const detail = errorDetail(status, text);
    if (RETRY_STATUS.has(status)) { await retryOrThrow(`HTTP ${status} from dashboard (${detail})`, status); continue; }
    throw new UploadError(`HTTP ${status} from dashboard (${url}): ${detail} [${timings.join(', ')}]`, status);
  }
}

// High-level: upload a report CSV for one property. Builds the shared /api/import
// fields (property/section/week_ending/source) and uploads. `requireVia` ('vhp')
// and `uploadName` are optional and passed straight through.
async function uploadReportCsv({ filePath, property, section, source, weekEndingDate, requireVia = null, uploadName = null, cfg, today }) {
  cfg = cfg || loadConfig();
  if (!property) throw new UploadError('missing dashboard property (BKDS|BKDU|BKV)');
  if (!section) throw new UploadError('missing dashboard section (e.g. B) — set it in config/reports.js');
  const fields = {
    property: String(property).toUpperCase(),
    section,
    week_ending: weekEndingDate || weekEnding(today),
    source: source || 'scraperv2',
  };
  return uploadFile({ filePath, url: cfg.url, token: cfg.token, fields, requireOk: true, requireVia, uploadName, cfg });
}

// ---------------------------------------------------------------------------
// Daily feeds (/api/daily/*) — a port of the Python scraper's daily pushes
// (uploader.py.post_json + the pickup/cancellation file uploads).
//
//   pickup / cancellation  -> multipart CSV:   property [+ snapshotDate] + file
//   reservation / departure -> aggregated JSON: { property, snapshotDate, ... }
//
// Unlike /api/import, these endpoints are IDEMPOTENT (upsert keyed by
// property+snapshotDate) and do NOT return the { ok:true } shape — any real 2xx
// counts as success. A 2xx that is the app's HTML shell (a cold start) is still
// treated as transient and retried, exactly like the import path.
// ---------------------------------------------------------------------------

// An arbitrary /api/<path> URL, derived from the configured /api/import URL so a custom
// host (e.g. a staging dashboard) carries over automatically to every endpoint.
function apiUrl(cfg, pathname) {
  const base = (cfg && cfg.url) || DEFAULT_URL;
  const p = pathname.startsWith('/') ? pathname : `/${pathname}`;
  if (/\/api\/import\/?$/.test(base)) return base.replace(/\/api\/import\/?$/, p);
  try { const u = new URL(base); u.pathname = p; return u.toString(); }
  catch (_) { return `https://dashboard.bluekarmasecrets.com${p}`; }
}

// The /api/daily/<feed> URL (reservation/departure/pickup/cancellation).
function dailyUrl(cfg, feed) { return apiUrl(cfg, `/api/daily/${feed}`); }

// One JSON POST. Returns { status, text, contentType } or throws a network Error.
async function postJsonOnce(url, token, payload, timeout) {
  if (typeof fetch !== 'function') {
    throw new UploadError('this Node is too old for fetch — please use Node 18 or newer');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    return { status: resp.status, text, contentType: resp.headers.get('content-type') || '' };
  } finally {
    clearTimeout(timer);
  }
}

// Upload a CSV to a file-taking daily feed: 'pickup' or 'cancellation'. pickup wants
// property + snapshotDate + file; cancellation reads its dates from the file, so pass
// snapshotDate only when the feed wants it. Idempotent endpoint -> accept any 2xx.
async function uploadDailyCsv({ filePath, feed, property, snapshotDate = null, source = null, uploadName = null, cfg }) {
  cfg = cfg || loadConfig();
  if (!property) throw new UploadError('missing dashboard property (BKDS|BKDU|BKV)');
  if (!feed) throw new UploadError('missing daily feed (pickup|cancellation)');
  const fields = { property: String(property).toUpperCase() };
  if (snapshotDate) fields.snapshotDate = snapshotDate;
  if (source) fields.source = source;
  return uploadFile({
    filePath, url: dailyUrl(cfg, feed), token: cfg.token, fields,
    requireOk: false, requireVia: null, uploadName, cfg,
  });
}

// Core: one JSON POST to `url` with retries (network + 429/5xx + a 2xx HTML cold start).
// Idempotent endpoints -> any real (non-HTML) 2xx is success; the body is returned with
// ok/_status/_timings added. Throws UploadError on a non-retryable status or spent retries.
// Shared by the daily-JSON feeds and the monthly guests/analytics feeds.
async function postJsonWithRetries(url, payload, cfg, { requireOk = false } = {}) {
  const backoffs = cfg.retryBackoffs || [];
  const timings = [];
  let attempt = 0;
  const retryOrThrow = async (msg, status = null) => {
    if (attempt <= backoffs.length) { await sleep(backoffs[attempt - 1]); return true; }
    throw new UploadError(`${msg} -> ${url} after ${attempt} attempt(s) [${timings.join(', ')}]`, status);
  };

  for (;;) {
    attempt += 1;
    const t0 = Date.now();
    let res;
    try {
      res = await postJsonOnce(url, cfg.token, payload, cfg.timeout);
    } catch (e) {
      if (e instanceof UploadError) throw e;
      timings.push(`net-err ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      await retryOrThrow(`network error (${e.message})`);
      continue;
    }

    const { status, text, contentType } = res;
    timings.push(`${status} ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    if (status >= 200 && status < 300) {
      const looksHtml = /html/i.test(contentType) || (text || '').trimStart().startsWith('<');
      if (!looksHtml) {
        let body = null;
        try { body = JSON.parse(text); } catch (_) { body = null; }
        const result = (body && typeof body === 'object') ? body : {};
        // requireOk (e.g. /api/analytics/actuals): the endpoint returns { ok:false, error } with a
        // 2xx on a bad token / bad property, so forcing ok would hide it. Fail hard instead — an
        // auth/format error won't fix itself, so it is not retried.
        if (requireOk && result.ok !== true) {
          throw new UploadError(`dashboard rejected the request: ${result.error || errorDetail(status, text) || 'ok:false'} [${timings.join(', ')}]`, status);
        }
        result.ok = true; result._status = status; result._timings = timings;
        return result;
      }
      const snippet = (text || '').slice(0, 140).replace(/[\r\n]+/g, ' ');
      await retryOrThrow(`got ${status} but HTML not JSON (likely a cold start). First bytes: ${snippet}`, status);
      continue;
    }

    const detail = errorDetail(status, text);
    if (RETRY_STATUS.has(status)) { await retryOrThrow(`HTTP ${status} from dashboard (${detail})`, status); continue; }
    throw new UploadError(`HTTP ${status} from dashboard (${url}): ${detail} [${timings.join(', ')}]`, status);
  }
}

// POST an aggregated JSON body to a daily feed: 'reservation' or 'departure'.
// Idempotent -> accept any non-HTML 2xx. Retries network errors + 429/5xx + a 2xx HTML cold start.
async function uploadDailyJson({ feed, payload, cfg }) {
  cfg = cfg || loadConfig();
  if (!feed) throw new UploadError('missing daily feed (reservation|departure)');
  if (!payload || !payload.property) throw new UploadError('daily JSON payload needs a property (BKDS|BKDU|BKV)');
  if (!cfg.token) {
    throw new UploadError('no dashboard token — set token in config/dashboard.js, or the IMPORT_API_TOKEN env var');
  }
  return postJsonWithRetries(dailyUrl(cfg, feed), payload, cfg);
}

// ---------------------------------------------------------------------------
// MONTHLY GUESTS feed — VHP's "Arrival Guest" CSV, posted VERBATIM as JSON (the dashboard
// parses it; no column map on our side). Ports the Python scraper's run_guests ->
// post_json({property,scope,csv,source}) to /api/sales/guests, and ALSO posts the same CSV
// to the NEW raw-arrivals analytics table (/api/analytics/arrivals, no scope). Both endpoints
// are idempotent (insert-only dedupe on property+reservation number) and accept any real 2xx.
// The CSV holds GUEST NAMES (PII): callers pass the already-read text and must never print it.
// ---------------------------------------------------------------------------

// POST the guest CSV to the dashboard's guests table: { property, scope, csv, source }.
async function uploadGuestsCsv({ property, csv, scope = 'MTD', source = 'vhp:arrival-guest', cfg }) {
  cfg = cfg || loadConfig();
  if (!property) throw new UploadError('missing dashboard property (BKDS|BKDU|BKV)');
  if (!cfg.token) throw new UploadError('no dashboard token — set token in config/dashboard.js, or the IMPORT_API_TOKEN env var');
  const payload = { property: String(property).toUpperCase(), scope, csv: csv || '' };
  if (source) payload.source = source;
  return postJsonWithRetries(apiUrl(cfg, '/api/sales/guests'), payload, cfg);
}

// POST the SAME guest CSV to the raw-arrivals analytics table: { property, csv, source }.
async function postAnalyticsArrivals({ property, csv, source = 'vhp:arrival-guest', cfg }) {
  cfg = cfg || loadConfig();
  if (!property) throw new UploadError('missing dashboard property (BKDS|BKDU|BKV)');
  if (!cfg.token) throw new UploadError('no dashboard token — set token in config/dashboard.js, or the IMPORT_API_TOKEN env var');
  const payload = { property: String(property).toUpperCase(), csv: csv || '' };
  if (source) payload.source = source;
  return postJsonWithRetries(apiUrl(cfg, '/api/analytics/arrivals'), payload, cfg);
}

// MONTHLY ACTUALS feed — POST { property, year, source, months:[{month,rnSold,occupancy,adr,
// revenue}] } to /api/analytics/actuals (the Marketing Analytics backfill). Idempotent: the
// dashboard OVERWRITES that property-year's months, never duplicates. requireOk:true so a 2xx
// { ok:false, error } (bad token / bad property) fails loudly instead of looking saved.
async function postAnalyticsActuals({ property, year, months, source = 'vhp:yearly-forecast', cfg }) {
  cfg = cfg || loadConfig();
  if (!property) throw new UploadError('missing dashboard property (BKDS|BKDU|BKV)');
  if (!year) throw new UploadError('missing year');
  if (!Array.isArray(months) || !months.length) throw new UploadError('no months to post');
  if (!cfg.token) throw new UploadError('no dashboard token — set token in config/dashboard.js, or the IMPORT_API_TOKEN env var');
  const payload = { property: String(property).toUpperCase(), year: Number(year), months };
  if (source) payload.source = source;
  return postJsonWithRetries(apiUrl(cfg, '/api/analytics/actuals'), payload, cfg, { requireOk: true });
}

// Read back the analytics actuals summary ({ byPropertyYear: { "BKDS 2024": { months: 12 }, ... } })
// for the post-backfill verification. Plain GET (no retries) — returns { status, body, text }.
async function getAnalyticsActuals({ cfg } = {}) {
  cfg = cfg || loadConfig();
  if (!cfg.token) throw new UploadError('no dashboard token — set token in config/dashboard.js, or the IMPORT_API_TOKEN env var');
  if (typeof fetch !== 'function') throw new UploadError('this Node is too old for fetch — please use Node 18 or newer');
  const url = apiUrl(cfg, '/api/analytics/actuals');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeout || 60000);
  try {
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${cfg.token}` }, signal: ctrl.signal });
    const text = await resp.text();
    let body = null; try { body = JSON.parse(text); } catch (_) { body = null; }
    return { status: resp.status, body, text };
  } finally { clearTimeout(timer); }
}

module.exports = {
  UploadError,
  loadConfig,
  weekEnding,
  uploadFile,
  uploadReportCsv,
  apiUrl,
  dailyUrl,
  uploadDailyCsv,
  uploadDailyJson,
  uploadGuestsCsv,
  postAnalyticsArrivals,
  postAnalyticsActuals,
  getAnalyticsActuals,
  postJsonWithRetries,
  DEFAULT_URL,
};
