// push.js — upload already-generated CSVs to the Sales Dashboard (/api/import).
//
//   node src/push.js                                -> yearly-forecast, ALL hotels (latest CSV each)
//   node src/push.js yearly-forecast bkubud         -> that report, one hotel
//   node src/push.js yearly-forecast --dry-run      -> show EXACTLY what would be sent, POST nothing
//   node src/push.js yearly-forecast bkubud --once  -> a single attempt, no retries (debugging)
//   node src/push.js yearly-forecast bkubud --force -> upload even if the window check can't confirm the month
//   node src/push.js --file output\yearly-forecast_bkubud_012026.csv yearly-forecast bkubud
//
// It finds the newest matching CSV in output/ for each hotel, maps the hotel to its
// dashboard `property` (config/hotels.js), and POSTs it with the report's `section`.
// Nothing is parsed here — the dashboard extracts the data from the CSV itself, and
// echoes back `via` ("vhp" = exact parser, "ai" = fallback); for a report with
// `requireVia` the uploader fails anything but an exact-parser import.
//
// SAFETY: for a report with `periodRequired`, push refuses to upload a CSV whose
// month window does not start at the intended month (e.g. a December-start file
// when January was wanted). That would corrupt the dashboard's section B, which
// keys by month name. Pass --force to override (rarely needed).
const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const reports = require('../config/reports');
const { OUTPUT_DIR } = require('./lib/browser');
const { uploadReportCsv, loadConfig, weekEnding } = require('./lib/uploader');
const { expectedStartMonth, firstMonthFromCsv, windowStatus, monthNumToName } = require('./lib/period');

// Parse argv into { DRY, ONCE, FORCE, FILE, REPORT_KEY, HOTEL_FILTER }.
// NOTE: only drop the --file VALUE when --file is actually present. A previous
// version computed `fileIdx + 1` as 0 when --file was absent and so silently
// dropped the first positional arg (the report key) — turning
// `push.js yearly-forecast bkubud` into report='bkubud'.
function parseArgs(argv) {
  const DRY = argv.includes('--dry-run');
  const ONCE = argv.includes('--once');
  const FORCE = argv.includes('--force');
  const fileIdx = argv.indexOf('--file');
  const FILE = fileIdx !== -1 ? argv[fileIdx + 1] : null;
  const fileValueIdx = fileIdx === -1 ? -1 : fileIdx + 1;
  const positional = argv.filter((a, i) => !a.startsWith('--') && i !== fileValueIdx);
  return {
    DRY, ONCE, FORCE, FILE,
    REPORT_KEY: positional[0] || 'yearly-forecast',
    HOTEL_FILTER: positional.slice(1),
  };
}

// Newest output/<reportKey>_<code>_*.csv (by mtime), or null.
function latestCsv(reportKey, code) {
  let names = [];
  try { names = fs.readdirSync(OUTPUT_DIR); } catch (_) { return null; }
  const prefix = `${reportKey}_${code}_`;
  const matches = names
    .filter((n) => n.startsWith(prefix) && n.toLowerCase().endsWith('.csv'))
    .map((n) => { const p = path.join(OUTPUT_DIR, n); return { p, m: fs.statSync(p).mtimeMs }; })
    .sort((a, b) => b.m - a.m);
  return matches.length ? matches[0].p : null;
}

// Check a CSV's month window against the report's intended start month.
// Returns a windowStatus object: { ok, reason, expected?, actual? }.
// ok:true when the report has no period requirement or the file can't be read.
function checkCsvWindow(report, filePath) {
  const expected = report.periodRequired ? expectedStartMonth(report) : null;
  if (expected == null) return { ok: true, reason: 'no period requirement' };
  let text = '';
  try { text = fs.readFileSync(filePath, 'utf8'); } catch (_) { return { ok: true, reason: 'could not read file; not blocking' }; }
  return windowStatus(expected, firstMonthFromCsv(text), null);
}

async function main() {
  const { DRY, ONCE, FORCE, FILE, REPORT_KEY, HOTEL_FILTER } = parseArgs(process.argv.slice(2));

  const report = reports[REPORT_KEY];
  if (!report) {
    console.error('Unknown report:', REPORT_KEY, '\nAvailable:', Object.keys(reports).join(', '));
    process.exit(1);
  }
  report.key = REPORT_KEY;
  if (!report.section) {
    console.error(`Report '${REPORT_KEY}' has no dashboard 'section' in config/reports.js — can't upload.`);
    process.exit(1);
  }

  const cfg = loadConfig();
  if (ONCE) cfg.retryBackoffs = []; // single attempt, no retries
  if (!DRY && !cfg.token) {
    console.error('No dashboard token. Copy config\\dashboard.example.js to config\\dashboard.js and set your token');
    console.error('(or set the IMPORT_API_TOKEN environment variable). Use --dry-run to preview without a token.');
    process.exit(1);
  }

  const targets = HOTEL_FILTER.length ? hotels.filter((h) => HOTEL_FILTER.includes(h.code)) : hotels;
  if (!targets.length) { console.error('No matching hotels for:', HOTEL_FILTER.join(', ')); process.exit(1); }

  const source = `scraperv2:${REPORT_KEY}`;
  const wk = weekEnding();
  console.log(`\nUpload target : ${cfg.url}`);
  console.log(`Report        : ${REPORT_KEY}  (section ${report.section})`);
  console.log(`week_ending   : ${wk}${DRY ? '   [DRY-RUN — nothing is sent]' : ''}\n`);

  const results = [];
  for (const hotel of targets) {
    const file = (FILE && targets.length === 1) ? FILE : latestCsv(REPORT_KEY, hotel.code);
    if (!file || !fs.existsSync(file)) {
      console.log(`  ⚠️  ${hotel.code}: no CSV found (run: node src/run.js ${REPORT_KEY} ${hotel.code})`);
      results.push({ hotel: hotel.code, ok: false, reason: 'no-csv' });
      continue;
    }
    if (!hotel.property) {
      console.log(`  ⚠️  ${hotel.code}: no dashboard 'property' in config/hotels.js — skipping`);
      results.push({ hotel: hotel.code, ok: false, reason: 'no-property' });
      continue;
    }

    // Window safety check (see header). Refuse a wrong-period file unless --force.
    const win = checkCsvWindow(report, file);
    if (!win.ok && !FORCE) {
      console.log(`  ⛔ ${hotel.code}: ${win.reason} — refusing to upload ${path.basename(file)} (would corrupt section ${report.section}).`);
      console.log(`      Re-scrape with:  node src/run.js ${REPORT_KEY} ${hotel.code}   (or pass --force to override).`);
      results.push({ hotel: hotel.code, ok: false, reason: `wrong-window (${win.reason})` });
      continue;
    }

    if (DRY) {
      const windowNote = win.ok
        ? win.reason
        : `UNVERIFIED — ${win.reason}${FORCE ? ' (overridden by --force)' : ''}`;
      console.log(`  • ${hotel.code} -> property ${hotel.property} | section ${report.section} | source ${source}`);
      console.log(`      file  : ${file}`);
      console.log(`      upload: scraperv2-${hotel.property.toLowerCase()}-${REPORT_KEY}.csv`);
      console.log(`      window: ${windowNote}`);
      results.push({ hotel: hotel.code, ok: true, dry: true });
      continue;
    }

    process.stdout.write(`  ↑ ${hotel.code} -> ${hotel.property} : ${path.basename(file)} ... `);
    try {
      const res = await uploadReportCsv({
        filePath: file,
        property: hotel.property,
        section: report.section,
        source,
        weekEndingDate: wk,
        requireVia: report.requireVia || null,
        uploadName: `scraperv2-${hotel.property.toLowerCase()}-${REPORT_KEY}.csv`,
        cfg,
      });
      const written = res.written != null ? res.written : (res.import && res.import.written);
      console.log(`✅ ok${written != null ? ` (written: ${written})` : ''}${res.via ? ` [via ${res.via}]` : ''}`);
      results.push({ hotel: hotel.code, ok: true, written, via: res.via });
    } catch (e) {
      console.log(`❌ ${e.message}`);
      results.push({ hotel: hotel.code, ok: false, reason: e.message });
    }
  }

  console.log('\n=================  UPLOAD SUMMARY  =================');
  for (const r of results) {
    console.log(` ${r.ok ? '✅' : '❌'} ${r.hotel}${r.dry ? ' (dry-run)' : ''}${r.written != null ? '  written: ' + r.written : ''}${r.via ? '  via ' + r.via : ''}${r.ok ? '' : '  (' + (r.reason || 'failed') + ')'}`);
  }
  console.log('===================================================\n');
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

module.exports = { parseArgs, latestCsv, checkCsvWindow };

// Only run the CLI when invoked directly (so tests can import the helpers above).
if (require.main === module) {
  main().catch((e) => { console.error('ERR:', e.message); process.exit(1); });
}
