// push.js — upload already-generated CSVs to the Sales Dashboard (/api/import).
//
//   node src/push.js                               -> yearly-forecast, ALL hotels (latest CSV each)
//   node src/push.js yearly-forecast bkubud        -> that report, one hotel
//   node src/push.js yearly-forecast --dry-run     -> show EXACTLY what would be sent, POST nothing
//   node src/push.js yearly-forecast bkubud --once -> a single attempt, no retries (debugging)
//   node src/push.js --file output\yearly-forecast_bkubud_012026.csv yearly-forecast bkubud
//
// It finds the newest matching CSV in output/ for each hotel, maps the hotel to its
// dashboard `property` (config/hotels.js), and POSTs it with the report's `section`.
// Nothing is parsed here — the dashboard extracts the data from the CSV itself.
const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const reports = require('../config/reports');
const { OUTPUT_DIR } = require('./lib/browser');
const { uploadReportCsv, loadConfig, weekEnding, UploadError } = require('./lib/uploader');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const ONCE = argv.includes('--once');
let FILE = null;
const fileIdx = argv.indexOf('--file');
if (fileIdx !== -1) FILE = argv[fileIdx + 1];
// positional args = report key then hotel codes (ignore flags + the --file value)
const positional = argv.filter((a, i) => !a.startsWith('--') && i !== fileIdx + 1);
const REPORT_KEY = positional[0] || 'yearly-forecast';
const HOTEL_FILTER = positional.slice(1);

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

(async () => {
  const report = reports[REPORT_KEY];
  if (!report) {
    console.error('Unknown report:', REPORT_KEY, '\nAvailable:', Object.keys(reports).join(', '));
    process.exit(1);
  }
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

  const source = `vhp:${REPORT_KEY}`;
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

    if (DRY) {
      console.log(`  • ${hotel.code} -> property ${hotel.property} | section ${report.section} | source ${source}`);
      console.log(`      file: ${file}`);
      results.push({ hotel: hotel.code, ok: true, dry: true });
      continue;
    }

    process.stdout.write(`  ↑ ${hotel.code} -> ${hotel.property} : ${path.basename(file)} ... `);
    try {
      const res = await uploadReportCsv({
        filePath: file, property: hotel.property, section: report.section, source, weekEndingDate: wk, cfg,
      });
      const written = res.written != null ? res.written : (res.import && res.import.written);
      console.log(`✅ ok${written != null ? ` (written: ${written})` : ''}`);
      results.push({ hotel: hotel.code, ok: true, written });
    } catch (e) {
      const status = e instanceof UploadError ? e.status : '';
      console.log(`❌ ${status ? `HTTP ${status} ` : ''}${e.message}`);
      results.push({ hotel: hotel.code, ok: false, reason: e.message });
    }
  }

  console.log('\n=================  UPLOAD SUMMARY  =================');
  for (const r of results) {
    console.log(` ${r.ok ? '✅' : '❌'} ${r.hotel}${r.dry ? ' (dry-run)' : ''}${r.written != null ? '  written: ' + r.written : ''}${r.ok ? '' : '  (' + (r.reason || 'failed') + ')'}`);
  }
  console.log('===================================================\n');
  process.exit(results.every((r) => r.ok) ? 0 : 1);
})().catch((e) => { console.error('ERR:', e.message); process.exit(1); });
