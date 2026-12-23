#!/usr/bin/env node
// Read a Google Sheet tab as CSV — the read side of the finance (P&L / Balance Sheet) feed.
//
// The VHP "Financial Statement" rows each link to a Google Sheets workbook (owned by the
// accounting vendor) whose sharing is UNLISTED = "anyone with the link can view". So we can
// pull any tab as CSV over plain HTTPS with NO Google login and NO API key. This is a manual
// helper; the actual feed uses src/finance.js. Both share src/lib/sheets.js.
//
// Usage (run from the ScraperV2 folder):
//   node src/read-sheet.js <sheetUrlOrId> "CONSILIDATION (IDR)"      # dump that tab as CSV
//   node src/read-sheet.js <sheetUrlOrId> "CONSILIDATION (IDR)" --save=output/pnl-bkv.csv
//   node src/read-sheet.js <sheetUrlOrId> --gid=123456              # dump a tab by gid
//   node src/read-sheet.js <sheetUrlOrId> "TAB" --head=80           # only the first 80 rows

const fs = require('fs');
const path = require('path');
const { fetchSheetCsv, extractAccountingPeriod } = require('./lib/sheets');

const ARGS = process.argv.slice(2);
const positional = ARGS.filter((a) => !a.startsWith('--'));
const flag = (name) => {
  const a = ARGS.find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
  if (!a) return undefined;
  const i = a.indexOf('=');
  return i === -1 ? true : a.slice(i + 1);
};

async function main() {
  const idArg = positional[0];
  const tabName = positional[1];
  const gid = flag('gid');
  const save = flag('save');
  const head = Number(flag('head')) || 0;

  if (!idArg || (!tabName && gid === undefined)) {
    console.error('usage: node src/read-sheet.js <sheetUrlOrId> "<tab name>" [--gid=N] [--save=output/x.csv] [--head=80]');
    process.exit(2);
  }

  let r;
  try {
    r = await fetchSheetCsv(idArg, { tab: tabName, gid: gid === true ? null : gid });
  } catch (e) {
    console.error(`❌ ${e.message}`);
    if (e.body) console.error(e.body);
    process.exit(1);
  }
  console.error(`→ GET ${r.url}`);
  console.error(`  status=${r.status} content-type=${r.contentType} bytes=${r.bytes}`);
  const period = extractAccountingPeriod(r.csv);
  if (period) console.error(`  accounting period (from CSV): ${period.label} -> year=${period.year} month=${period.month}`);

  if (save && typeof save === 'string') {
    fs.mkdirSync(path.dirname(save), { recursive: true });
    fs.writeFileSync(save, r.csv);
    console.error(`  💾 saved ${r.bytes} bytes -> ${save}`);
  }

  const lines = r.csv.split(/\r?\n/);
  const out = head > 0 ? lines.slice(0, head) : lines;
  console.error(`  rows: ${lines.length}${head > 0 ? ` (showing first ${out.length})` : ''}\n`);
  console.log(out.join('\n'));
}

main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
