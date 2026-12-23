#!/usr/bin/env node
// Read a Google Sheet tab as CSV — the read side of the finance (P&L / Balance Sheet) feed.
//
// The VHP "Financial Statement" rows each link to a Google Sheets workbook (owned by the
// accounting vendor) whose sharing is UNLISTED = "anyone with the link can view". So we can
// pull any tab as CSV over plain HTTPS with NO Google login and NO API key, via the sheet's
// gviz endpoint. This is the production read path for ScraperV2 (and lets us see the real
// P&L layout to build the parser).
//
// Usage (run from the ScraperV2 folder):
//   node src/read-sheet.js <sheetUrlOrId> "CONSILIDATION (IDR)"      # dump that tab as CSV
//   node src/read-sheet.js <sheetUrlOrId> "CONSILIDATION (IDR)" --save=output/pnl-bkv.csv
//   node src/read-sheet.js <sheetUrlOrId> --gid=123456              # dump a tab by gid
//   node src/read-sheet.js <sheetUrlOrId> "TAB" --head=80           # only the first 80 rows
//
// Paste the output back so we can design the parser.

const fs = require('fs');
const https = require('https');

const ARGS = process.argv.slice(2);
const positional = ARGS.filter((a) => !a.startsWith('--'));
const flag = (name) => {
  const a = ARGS.find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
  if (!a) return undefined;
  const i = a.indexOf('=');
  return i === -1 ? true : a.slice(i + 1);
};

function sheetId(s) {
  const m = String(s || '').match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  return m ? m[1] : String(s || '').trim();
}

// GET following redirects (gviz 307-redirects to a googleusercontent host).
function get(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('too many redirects'));
    https
      .get(url, { headers: { 'User-Agent': 'ScraperV2-finance/1.0 (+sheet-reader)' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          return resolve(get(new URL(res.headers.location, url).toString(), redirects + 1));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), ct: res.headers['content-type'] || '' }));
      })
      .on('error', reject);
  });
}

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
  const id = sheetId(idArg);

  // Two ways to export a tab as CSV from a link-viewable sheet:
  //   by name  -> gviz query endpoint (no gid needed)
  //   by gid   -> the classic export endpoint
  let url;
  if (gid !== undefined && gid !== true) {
    url = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${encodeURIComponent(gid)}`;
  } else {
    url = `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tabName)}`;
  }
  console.error(`→ GET ${url}`);

  let r;
  try { r = await get(url); } catch (e) { console.error(`❌ fetch failed: ${e.message}`); process.exit(1); }
  console.error(`  status=${r.status} content-type=${r.ct} bytes=${r.body.length}`);

  if (r.status !== 200) {
    console.error(`❌ non-200. If it's an HTML login page, the sheet is NOT link-viewable from this machine.`);
    console.error(r.body.slice(0, 400));
    process.exit(1);
  }
  if (/^\s*<(!doctype|html)/i.test(r.body)) {
    console.error('❌ got HTML, not CSV — likely a login/permission page. The sheet may not be "anyone with the link".');
    console.error(r.body.slice(0, 400));
    process.exit(1);
  }

  let csv = r.body.replace(/^\uFEFF/, '');
  if (save && typeof save === 'string') {
    fs.mkdirSync(require('path').dirname(save), { recursive: true });
    fs.writeFileSync(save, csv);
    console.error(`  💾 saved ${csv.length} bytes -> ${save}`);
  }

  const lines = csv.split(/\r?\n/);
  const total = lines.length;
  const out = head > 0 ? lines.slice(0, head) : lines;
  console.error(`  rows: ${total}${head > 0 ? ` (showing first ${out.length})` : ''}\n`);
  console.log(out.join('\n'));
}

main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
