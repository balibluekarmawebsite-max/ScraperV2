// Extract monthly ACTUALS from a "Yearly Forecast Of Room Occupancy" CSV (the output of
// src/reports/yearlyForecastRoomOccupancy.js parse()). For a PAST, complete year every month is
// realized, so the report's summary rows ARE the actuals. Produces the rows the BK Dashboard's
// /api/analytics/actuals endpoint wants: { month, rnSold, occupancy, adr, revenue }.
//
// Labels (confirmed from src/run.js's fingerprint + the parser):
//   rooms sold  = the "Room Occupied" summary row   (monthly room-nights)
//   occupancy % = the "Occupancy (%)" summary row
//   revenue     = the revList "Room Revenue" row, aligned to its own "Period" header row
//   ADR / ARR   = matched best-effort; OMITTED if absent (the dashboard derives adr = revenue/rnSold)
// Numbers are US-style (comma thousands, dot decimal) per src/lib/csv.js, so we strip commas and
// spaces and Number() them (matching src/reports/dailyJson.js toNumber).
//
// extractActualsFromCsv() also returns `allLabels` (every non-daily row label it saw) and
// `labelsFound` (which row matched each metric), so a --dry preview reveals the real labels even
// if a matcher misses — making the extractor safe to confirm before any POST.

const MONTH_NUM = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
function monthNum(label) {
  const k = String(label || '').trim().toLowerCase().slice(0, 3);
  return MONTH_NUM[k] || null;
}

// Parse CSV text -> array of row arrays. RFC4180-ish: handles quoted fields, doubled "" escapes,
// and CRLF or LF line endings. Matches what src/lib/csv.js toCsv produces.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQ = false;
  const s = String(text == null ? '' : text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') { inQ = true; }
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* CRLF — handled on the \n */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// "430,192,568" -> 430192568 ; "77.42" -> 77.42 ; "" / "-" -> null.
function num(v) {
  const s = String(v == null ? '' : v).trim().replace(/,/g, '').replace(/\s/g, '').replace(/%$/, '');
  if (s === '' || s === '-' || s === '--') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function findRow(rows, re) {
  return rows.find((r) => re.test(String(r[0] || '').trim()));
}

function extractActualsFromCsv(csvText) {
  const rows = parseCsv(csvText);
  const warnings = [];
  if (!rows.length) return { months: [], warnings: ['empty CSV'], labelsFound: {}, allLabels: [] };

  // Header: ["Date", "Jan", ..., "Dec"] (there may be a trailing "Total" column we skip).
  const header = rows[0];
  const colMonth = {}; // column index -> month number
  for (let c = 1; c < header.length; c++) { const mn = monthNum(header[c]); if (mn) colMonth[c] = mn; }
  if (!Object.keys(colMonth).length) warnings.push('no month columns recognized in the header row');

  // Every non-daily, non-separator row label — for discovery/debugging in --dry.
  const allLabels = rows
    .map((r) => String(r[0] || '').trim())
    .filter((l) => l && !/^\d{1,2}$/.test(l) && !/^date$/i.test(l) && !/^=+$/.test(l));

  const soldRow = findRow(rows, /^room\s*occupied$/i) || findRow(rows, /room\s*sold|rn\s*sold|night.*sold/i);
  const occRow = findRow(rows, /^occupancy/i);
  const adrRow = findRow(rows, /^a\.?r\.?r\.?\b|^adr\b|average\s*(daily\s*)?(room\s*)?rate|\barr\b/i);

  // Revenue lives in revList blocks: each is a "Period" row (month labels) immediately followed by
  // a "Room Revenue" row (values). VHP splits the year into TWO 6-month blocks (Jan–Jun, Jul–Dec),
  // so collect revenue from EVERY Room Revenue block, each aligned to its OWN Period row (first
  // value wins, so a repeated month is never clobbered by a later blank).
  const revByMonth = {};
  let firstRevLabel = null;
  let revBlocks = 0;
  for (let i = 1; i < rows.length; i++) {
    if (!/room\s*revenue|^revenue$/i.test(String(rows[i][0] || '').trim())) continue;
    revBlocks++;
    if (firstRevLabel == null) firstRevLabel = String(rows[i][0]).trim();
    const periodRow = rows[i - 1];
    const revRow = rows[i];
    const periodIsMonths = periodRow.slice(1).some((x) => monthNum(x));
    for (let c = 1; c < revRow.length; c++) {
      const mn = periodIsMonths ? monthNum(periodRow[c]) : colMonth[c];
      if (mn && revByMonth[mn] == null) { const v = num(revRow[c]); if (v != null) revByMonth[mn] = v; }
    }
  }
  if (!revBlocks) warnings.push('no "Room Revenue" row found — revenue missing');

  if (!soldRow) warnings.push('no "Room Occupied" (rooms sold) row found — rnSold missing');
  if (!occRow) warnings.push('no "Occupancy" row found — occupancy omitted (dashboard derives it)');
  if (!adrRow) warnings.push('no ADR/ARR row found — adr omitted (dashboard derives it)');

  const months = [];
  for (let c = 1; c < header.length; c++) {
    const mn = colMonth[c];
    if (!mn) continue;
    const rnSoldRaw = soldRow ? num(soldRow[c]) : null;
    const rnSold = rnSoldRaw != null ? Math.round(rnSoldRaw) : null;
    const occupancy = occRow ? num(occRow[c]) : null;
    const adr = adrRow ? num(adrRow[c]) : null;
    const revenue = revByMonth[mn] != null ? revByMonth[mn] : null;
    // Minimum is rnSold + revenue; skip a month with neither (never send a row of zeros).
    const hasData = (rnSold != null && rnSold > 0) || (revenue != null && revenue > 0);
    if (!hasData) continue;
    const out = { month: mn };
    if (rnSold != null) out.rnSold = rnSold;
    if (revenue != null) out.revenue = revenue;
    if (occupancy != null) out.occupancy = occupancy;
    if (adr != null) out.adr = adr;
    months.push(out);
  }
  months.sort((a, b) => a.month - b.month);

  return {
    months,
    warnings,
    revBlocks,
    labelsFound: {
      rnSold: soldRow ? String(soldRow[0]).trim() : null,
      occupancy: occRow ? String(occRow[0]).trim() : null,
      adr: adrRow ? String(adrRow[0]).trim() : null,
      revenue: firstRevLabel,
    },
    allLabels,
  };
}

module.exports = { extractActualsFromCsv, parseCsv, monthNum, num };
