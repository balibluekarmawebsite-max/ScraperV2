// Run a report for one, several, or all hotels.
//
//   node src/run.js                          -> yearly-forecast, ALL hotels
//   node src/run.js yearly-forecast          -> that report, ALL hotels
//   node src/run.js yearly-forecast bkubud   -> that report, one hotel
//
// For each hotel it: opens the report (reusing the saved login), clicks
// SEARCH automatically (with a manual fallback), captures VHP's data
// response, parses it, and writes a CSV into output/.
const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const reports = require('../config/reports');
const { launch, OUTPUT_DIR } = require('./lib/browser');
const { waitForEnter } = require('./lib/prompt');

const REPORT_KEY = process.argv[2] || 'yearly-forecast';
const HOTEL_FILTER = process.argv.slice(3);

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

// Try a few robust ways to click the SEARCH button.
async function tryClickSearch(page) {
  const candidates = [
    () => page.getByRole('button', { name: /search/i }),
    () => page.locator('button:has-text("SEARCH")'),
    () => page.locator('[class*="search" i]'),
    () => page.getByText(/^\s*SEARCH\s*$/),
  ];
  for (const make of candidates) {
    try {
      const loc = make().first();
      if ((await loc.count()) > 0 && (await loc.isVisible())) {
        await loc.click({ timeout: 3000 });
        return true;
      }
    } catch (_) { /* try next strategy */ }
  }
  return false;
}

// Is the VHP login form showing? (password field is the reliable signal)
async function loginFormVisible(page) {
  try {
    const pw = page.locator('input[type="password"]').first();
    return (await pw.count()) > 0 && (await pw.isVisible().catch(() => false));
  } catch (_) { return false; }
}

// Is the report ready? (the SEARCH button exists once the app has loaded in)
async function searchButtonReady(page) {
  try {
    return (await page.getByRole('button', { name: /search/i }).first().count()) > 0;
  } catch (_) { return false; }
}

// VHP re-authenticates from the saved session on load (a loginAuth3 call) which
// takes a few seconds and briefly shows the /login route. So instead of judging
// by the URL, we wait for either the login FORM or the report to appear. If the
// session really is gone, we let the user log in right here and continue.
async function ensureLoggedIn(page, report, hotel) {
  await page.waitForTimeout(2000);
  let needLogin = false;
  for (let i = 0; i < 24; i++) { // up to ~12s
    if (await loginFormVisible(page)) { needLogin = true; break; }
    if (await searchButtonReady(page)) { needLogin = false; break; }
    await page.waitForTimeout(500);
  }
  if (!needLogin) return;

  console.log(`  🔑 Session not active for ${hotel.code} — please log in in the browser window.`);
  await page.goto(`https://e1-vhp.com/login?hotelcode=${hotel.code}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await waitForEnter('     Log in (password + CAPTCHA + 2FA), reach the dashboard, then press ENTER...');
  await page.goto(report.url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
}

async function runHotel(hotel, report) {
  console.log(`\n################  ${hotel.code}  —  ${report.name}  ################`);
  const { context, page } = await launch(hotel.code);

  let dataText = null;
  let prepareMeta = {};

  context.on('response', async (resp) => {
    const url = resp.url();
    if (report.capturePrepare && url.includes(report.capturePrepare)) {
      try {
        const j = JSON.parse(await resp.text());
        prepareMeta = report.metaFromPrepare ? report.metaFromPrepare(j) : {};
      } catch (_) { /* ignore */ }
    }
    if (url.includes(report.captureUrl) && !(report.excludeUrl && url.includes(report.excludeUrl))) {
      try {
        dataText = await resp.text();
        console.log(`  ✅ captured data (${dataText.length} chars)`);
      } catch (e) { console.log('  capture error:', e.message); }
    }
  });

  await page.goto(report.url, { waitUntil: 'domcontentloaded' });

  // Wait for VHP's background re-auth to settle; log in inline if needed.
  await ensureLoggedIn(page, report, hotel);

  const clicked = await tryClickSearch(page);
  if (clicked) {
    console.log('  → clicked SEARCH, waiting for data...');
    for (let i = 0; i < 40 && !dataText; i++) await page.waitForTimeout(500); // up to 20s
  } else {
    console.log('  → could not find SEARCH automatically.');
  }

  if (!dataText) {
    console.log('  Set the filters and click SEARCH in the browser window,');
    await waitForEnter('  then press ENTER here...');
    for (let i = 0; i < 10 && !dataText; i++) await page.waitForTimeout(300);
  }

  if (!dataText) {
    console.log('  ❌ no data captured.');
    await context.close();
    return { ok: false, reason: 'no-data' };
  }

  let json;
  try { json = JSON.parse(dataText); }
  catch (e) { console.log('  ❌ JSON parse failed:', e.message); await context.close(); return { ok: false, reason: 'bad-json' }; }

  let csv;
  try { ({ csv } = report.parse(json)); }
  catch (e) { console.log('  ❌ parse failed:', e.message); await context.close(); return { ok: false, reason: 'parse-error' }; }

  const monthTag = prepareMeta.fromMonth || stamp();
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const outFile = path.join(OUTPUT_DIR, `${report.key}_${hotel.code}_${monthTag}.csv`);
  fs.writeFileSync(outFile, '﻿' + csv, 'utf8'); // BOM so Excel reads UTF-8

  console.log(`  💾 saved: ${outFile}`);
  await context.close();
  return { ok: true, file: outFile };
}

(async () => {
  const report = reports[REPORT_KEY];
  if (!report) {
    console.error('Unknown report:', REPORT_KEY);
    console.error('Available:', Object.keys(reports).join(', '));
    process.exit(1);
  }
  report.key = REPORT_KEY;

  const targets = HOTEL_FILTER.length
    ? hotels.filter((h) => HOTEL_FILTER.includes(h.code))
    : hotels;

  if (targets.length === 0) {
    console.error('No matching hotels for:', HOTEL_FILTER.join(', '));
    process.exit(1);
  }

  const results = [];
  for (const hotel of targets) {
    results.push({ hotel: hotel.code, ...(await runHotel(hotel, report)) });
  }

  console.log('\n=================  SUMMARY  =================');
  for (const r of results) {
    console.log(
      ` ${r.ok ? '✅' : '❌'} ${r.hotel}  ${r.ok ? '→ ' + path.basename(r.file) : '(' + (r.reason || 'failed') + ')'}`
    );
  }
  console.log('============================================\n');
  process.exit(0);
})();
