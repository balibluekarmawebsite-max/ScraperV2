// Read a Google Sheet tab as CSV, dependency-free, no Google auth.
//
// The VHP "Financial Statement" rows link to vendor-maintained Google Sheets whose sharing
// is UNLISTED ("anyone with the link can view"), so any tab exports as CSV over plain HTTPS:
//   by name -> gviz query endpoint (no gid needed)
//   by gid  -> the classic export endpoint
// Used by src/read-sheet.js (manual) and src/finance.js (the finance feed).

const https = require('https');

const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];

function sheetId(s) {
  const m = String(s || '').match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  return m ? m[1] : String(s || '').trim();
}

function csvUrl(id, { tab, gid } = {}) {
  if (gid !== undefined && gid !== null && gid !== '') {
    return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${encodeURIComponent(gid)}`;
  }
  if (tab) {
    return `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tab)}`;
  }
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`;
}

// GET following redirects (gviz 307-redirects to a googleusercontent host).
function httpGet(url, { timeout = 60000 } = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('too many redirects'));
    const req = https.get(url, { headers: { 'User-Agent': 'ScraperV2-finance/1.0 (+sheet-reader)' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(httpGet(new URL(res.headers.location, url).toString(), { timeout }, redirects + 1));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), contentType: res.headers['content-type'] || '' }));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error(`timeout after ${timeout}ms`)));
  });
}

// Fetch one tab as CSV. Returns { csv, url, status, contentType, bytes }.
// Throws on non-200 or if the response is an HTML login/permission page (sheet not link-viewable).
async function fetchSheetCsv(idOrUrl, { tab = null, gid = null, timeout = 60000 } = {}) {
  const id = sheetId(idOrUrl);
  const url = csvUrl(id, { tab, gid });
  const r = await httpGet(url, { timeout });
  if (r.status !== 200) {
    const err = new Error(`sheet fetch HTTP ${r.status} (${url})`);
    err.status = r.status;
    err.body = r.body.slice(0, 400);
    throw err;
  }
  if (/^\s*<(!doctype|html)/i.test(r.body)) {
    const err = new Error(`sheet returned HTML, not CSV (likely a login/permission page) — the sheet may not be "anyone with the link". (${url})`);
    err.status = 403;
    err.body = r.body.slice(0, 400);
    throw err;
  }
  const csv = r.body.replace(/^\uFEFF/, '');
  return { csv, url, status: r.status, contentType: r.contentType, bytes: Buffer.byteLength(csv, 'utf8'), id };
}

// Best-effort: pull "Accounting Period: NOVEMBER 2026" out of a statement CSV.
// Returns { label, year, month } or null. month is 1..12.
function extractAccountingPeriod(csv) {
  const m = String(csv || '').match(/Accounting Period:\s*([A-Za-z]+)\s+(\d{4})/i);
  if (!m) return null;
  const name = m[1].toUpperCase();
  const idx = MONTHS.indexOf(name);
  if (idx === -1) return { label: `${m[1]} ${m[2]}`, year: Number(m[2]), month: null };
  return { label: `${name} ${m[2]}`, year: Number(m[2]), month: idx + 1 };
}

module.exports = { sheetId, csvUrl, fetchSheetCsv, extractAccountingPeriod, MONTHS };
