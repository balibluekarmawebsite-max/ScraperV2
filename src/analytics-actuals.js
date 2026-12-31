#!/usr/bin/env node
// Backfill monthly ACTUALS (rnSold / occupancy / adr / revenue) from VHP's "Yearly Forecast Of
// Room Occupancy" report into the BK Dashboard (POST /api/analytics/actuals). One pull per
// property-year covers all 12 months (VHP's calendar-year export). We reuse the PROVEN
// yearly-forecast scrape — net of COMPLIMENT/HOUSE USE, period-gated to a January start — by
// spawning src/run.js, then extract the 12 months from the saved CSV and POST them.
//
//   node src/analytics-actuals.js                                  # 2024+2025 x all 3 hotels (6 pulls)
//   node src/analytics-actuals.js --years=2024 --hotels=bkseminyak # one combo
//   node src/analytics-actuals.js --years=2024 --hotels=bkseminyak --dry   # scrape+extract+PREVIEW, POST nothing
//   node src/analytics-actuals.js --from-csv=output/yearly-forecast_bkseminyak_012024.csv --property=BKDS --year=2024 --dry
//
// --dry prints the extracted months (and the raw row labels it found) WITHOUT posting, so the
// numbers can be eyeballed against VHP first. The endpoint is idempotent (it OVERWRITES that
// property-year, never duplicates), so a real run is always safe to repeat.
//
// PREREQ (unless --from-csv): the hotel windows (ports 9222/9223/9224) open + logged in, same as
// any scrape. Each pull drives the yearly-forecast page for a PAST year (--as-of=<year>-01-01).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const hotels = require('../config/hotels');
const { extractActualsFromCsv } = require('./reports/yearlyActuals');
const { postAnalyticsActuals, getAnalyticsActuals, loadConfig } = require('./lib/uploader');

const ARGS = process.argv.slice(2);
const flag = (name, def = null) => {
  const pre = `--${name}=`;
  const hit = ARGS.find((a) => a.startsWith(pre));
  return hit ? hit.slice(pre.length) : def;
};
const bool = (name) => ARGS.includes(`--${name}`);

const DRY = bool('dry');
const SOURCE = flag('source', 'vhp:yearly-forecast');
const pad2 = (n) => String(n).padStart(2, '0');

function resolveHotels() {
  const want = (flag('hotels') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return hotels.filter((h) => h.property && (!want.length || want.includes(h.code.toLowerCase())));
}
function resolveYears() {
  return flag('years', '2024,2025').split(',').map((s) => Number(s.trim()))
    .filter((y) => Number.isInteger(y) && y >= 2000 && y <= 2100);
}

// Print what the extractor found: which row matched each metric, any warnings, and (if a metric
// is missing) ALL row labels so the real one is visible — then the month table. No PII here (the
// yearly-forecast CSV is occupancy/revenue aggregates, no guest names).
function previewExtract(label, res) {
  console.log(`  🔎 ${label}: matched labels -> ${JSON.stringify(res.labelsFound)}  (revenue blocks merged: ${res.revBlocks})`);
  for (const w of res.warnings) console.log(`     ⚠️  ${w}`);
  if (!res.labelsFound.rnSold || !res.labelsFound.revenue || !res.labelsFound.adr) {
    console.log(`     all row labels seen: ${JSON.stringify(res.allLabels)}`);
  }
  const fmt = (n) => (n == null ? '-' : n.toLocaleString('en-US'));
  console.log(`     ${res.months.length} month(s) extracted:`);
  console.log('       mo | rnSold |  occ%  |     adr      |     revenue');
  for (const m of res.months) {
    console.log(`       ${pad2(m.month)} | ${String(m.rnSold ?? '-').padStart(6)} | ${String(m.occupancy ?? '-').padStart(6)} | ${fmt(m.adr).padStart(12)} | ${fmt(m.revenue).padStart(15)}`);
  }
}

async function runChild(args) {
  return new Promise((resolve) => {
    const cp = spawn(process.execPath, args, { stdio: 'inherit' });
    cp.on('close', (code) => resolve(code == null ? -1 : code));
    cp.on('error', () => resolve(-1));
  });
}

// Scrape one (hotel, year) via run.js yearly-forecast --as-of (NO --upload, so no Section B post).
// Returns { ok, file } with the saved CSV path, or { ok:false, reason }.
async function scrapeYear(hotel, year) {
  const tmp = path.join(os.tmpdir(), `actuals-${hotel.code}-${year}-${process.pid}.json`);
  try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  const args = [path.join(__dirname, 'run.js'), 'yearly-forecast', hotel.code, `--as-of=${year}-01-01`, `--result-json=${tmp}`];
  console.log(`\n▶  scraping ${hotel.code} -> ${hotel.property}  (yearly-forecast, --as-of=${year}-01-01)`);
  const code = await runChild(args);
  let res = null;
  try { res = JSON.parse(fs.readFileSync(tmp, 'utf8')); } catch (_) {}
  try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  const row = res && Array.isArray(res.results) ? res.results[0] : null;
  if (row && row.ok && row.file) return { ok: true, file: row.file };
  return { ok: false, reason: (row && row.reason) || `run.js exit ${code}` };
}

async function postCombo(property, year, months) {
  process.stdout.write(`  ↑ POST /api/analytics/actuals  ${property} ${year} (${months.length} months) ... `);
  try {
    const r = await postAnalyticsActuals({ property, year, months, source: SOURCE });
    console.log(`✅ ${r.message || `written ${r.written}`}`);
    return { ok: true, written: r.written != null ? r.written : months.length };
  } catch (e) {
    console.log(`❌ ${e.message}`);
    return { ok: false, reason: e.message };
  }
}

(async () => {
  // --from-csv: extract + preview (+ post unless --dry) from a CSV already on disk. No scrape —
  // handy for confirming labels/numbers and iterating without re-pulling VHP.
  const fromCsv = flag('from-csv');
  if (fromCsv) {
    const property = (flag('property') || '').toUpperCase();
    const year = Number(flag('year'));
    if (!property || !year) { console.error('--from-csv needs --property=BKDS and --year=2024'); process.exit(2); }
    let csv;
    try { csv = fs.readFileSync(fromCsv, 'utf8'); } catch (e) { console.error(`cannot read ${fromCsv}: ${e.message}`); process.exit(2); }
    console.log(`\n=== analytics actuals (from CSV) — ${property} ${year} ===`);
    const res = extractActualsFromCsv(csv);
    previewExtract(`${property} ${year}`, res);
    if (!res.months.length) { console.error('  ✖ nothing extracted — check the labels above.'); process.exit(1); }
    if (DRY) { console.log('\n(--dry: nothing posted)'); process.exit(0); }
    const r = await postCombo(property, year, res.months);
    process.exit(r.ok ? 0 : 1);
  }

  const targetHotels = resolveHotels();
  const years = resolveYears();
  if (!targetHotels.length) { console.error(`no matching hotels (configured: ${hotels.map((h) => h.code).join(', ')})`); process.exit(2); }
  if (!years.length) { console.error('no valid --years (want e.g. --years=2024,2025)'); process.exit(2); }

  const cfg = loadConfig();
  if (!DRY && !cfg.token) { console.error('✖ no dashboard token (config/dashboard.js or IMPORT_API_TOKEN) — cannot POST. Add it, or use --dry to preview.'); process.exit(2); }

  console.log('================= ANALYTICS ACTUALS BACKFILL =================');
  console.log(`  years  : ${years.join(', ')}`);
  console.log(`  hotels : ${targetHotels.map((h) => `${h.code}->${h.property}`).join(', ')}`);
  console.log(`  pulls  : ${years.length * targetHotels.length}  (${DRY ? 'DRY — preview only, NO POST' : 'WITH POST'})`);
  console.log(`  source : ${SOURCE}`);
  console.log('=============================================================');

  const results = [];
  for (const year of years) {
    for (const hotel of targetHotels) {
      const combo = `${hotel.property} ${year}`;
      const s = await scrapeYear(hotel, year);
      if (!s.ok) {
        console.log(`  ❌ ${combo}: scrape failed (${s.reason}) — skipping (nothing posted)`);
        results.push({ combo, ok: false, stage: 'scrape', reason: s.reason });
        continue;
      }
      let csv;
      try { csv = fs.readFileSync(s.file, 'utf8'); }
      catch (e) { console.log(`  ❌ ${combo}: cannot read ${s.file} (${e.message})`); results.push({ combo, ok: false, stage: 'read', reason: e.message }); continue; }
      const ex = extractActualsFromCsv(csv);
      previewExtract(combo, ex);
      if (!ex.months.length) { console.log(`  ❌ ${combo}: nothing extracted — skipping (see labels above).`); results.push({ combo, ok: false, stage: 'extract', reason: 'no months' }); continue; }
      if (DRY) { results.push({ combo, ok: true, stage: 'dry', months: ex.months.length }); continue; }
      const p = await postCombo(hotel.property, year, ex.months);
      results.push({ combo, ok: p.ok, stage: 'post', written: p.written, reason: p.reason });
    }
  }

  console.log('\n================= SUMMARY =================');
  for (const r of results) {
    console.log(`  ${r.ok ? '✅' : '❌'} ${r.combo}  ${r.ok ? (r.stage === 'dry' ? `${r.months} months (dry)` : `written ${r.written}`) : `(${r.stage}: ${r.reason})`}`);
  }
  const failed = results.filter((r) => !r.ok).length;

  if (!DRY && failed < results.length) {
    try {
      const v = await getAnalyticsActuals({ cfg });
      console.log('\n--- verify GET /api/analytics/actuals ---');
      const bpy = v.body && v.body.byPropertyYear ? v.body.byPropertyYear : null;
      if (bpy) {
        // byPropertyYear may be an array of { property, year, months } or an object keyed by name.
        const entries = Array.isArray(bpy)
          ? bpy.map((e) => [(e && e.property && e.year) ? `${e.property} ${e.year}` : JSON.stringify(e).slice(0, 48), e])
          : Object.entries(bpy);
        for (const [k, val] of entries) {
          const months = (val && val.months != null) ? val.months : (typeof val === 'number' ? val : JSON.stringify(val));
          console.log(`  ${k}: months=${months}`);
        }
      } else {
        console.log(`  (HTTP ${v.status}) ${String(JSON.stringify(v.body) || v.text).slice(0, 300)}`);
      }
    } catch (e) { console.log(`  ⚠️  verify failed: ${e.message}`); }
  }
  console.log('===========================================');
  process.exit(failed ? 1 : 0);
})();
