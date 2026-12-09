// Network probe — watch what data calls a VHP report page makes, so we can learn
// its underlying API (URL + params + response shape) and ride it directly, the way
// the occupancy report rides /vhpFOR/annualFcast — instead of scraping the UI and
// downloading a CSV.
//
//   node src/inspect.js yearly-forecast-pickup   -> SANITY CHECK: a report we already
//                                                   know (should show /vhpFOR/annualFcast)
//   node src/inspect.js cancellation             -> the cancelled-reservation-guest page
//   node src/inspect.js reservation bkubud       -> /fr/reservation on a chosen hotel
//   node src/inspect.js <full-https-url> [hotel]
//
// READ-ONLY: it opens the page with VHP's DEFAULT filters, clicks SEARCH to trigger
// the data call, logs the traffic, and leaves the window open. It uploads nothing,
// changes no filters, and the data VALUES don't matter — only the request/response
// SHAPE. Default hotel: bkseminyak.
const fs = require('fs');
const os = require('os');
const path = require('path');
const hotels = require('../config/hotels');
const reports = require('../config/reports');
const { connect, cdpAlive, spawnDetached } = require('./lib/browser');
const { waitForEnter } = require('./lib/prompt');
const { applyFilters } = require('./lib/filters');

const POS = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const FLAGS = process.argv.slice(2).filter((a) => a.startsWith('--'));
const target = POS[0] || 'cancellation';
const hotelCode = POS[1] || 'bkseminyak';
// --filter: before SEARCH, set the date-mode radio + date range (for cancellation:
// "Cancel Date" = yesterday), so we both validate the picker AND capture the real
// filtered data call. Without it, the probe uses VHP's default filters.
const DO_FILTER = FLAGS.includes('--filter') || FLAGS.includes('--set-date');
// --print-csv: after SEARCH, trigger VHP's native "Print CSV" export and capture
// whatever it produces — a server CSV response (intercepted) OR a browser download
// (saved + its header printed). This reveals the exact native-CSV columns the
// dashboard was built to parse, so the cancellation feed can reproduce them.
const DO_PRINT = FLAGS.includes('--print-csv') || FLAGS.includes('--export');

// Pages we haven't wired yet, by short name (so you don't have to paste the URL).
const SHORTCUTS = {
  cancellation: 'https://e1-vhp.com/fr/report/cancelled-reservation-guest',
  reservation: 'https://e1-vhp.com/fr/reservation',
  'reservation-by-creation-date': 'https://e1-vhp.com/fr/reservation-by-creation-date',
  departure: 'https://e1-vhp.com/to/telephone-operator',
};

let url;
if (reports[target]) url = reports[target].url;
else if (/^https?:\/\//.test(target)) url = target;
else url = SHORTCUTS[target];
if (!url) {
  console.error(`Unknown target '${target}'. Use a report key, a full https URL, or one of: ${Object.keys(SHORTCUTS).join(', ')}`);
  process.exit(1);
}

const hotel = hotels.find((h) => h.code === hotelCode);
if (!hotel) {
  console.error(`Unknown hotel '${hotelCode}'. Known: ${hotels.map((h) => h.code).join(', ')}`);
  process.exit(1);
}

// Skip static assets; keep anything that smells like a VHP data/API call.
const BORING = /\.(js|css|png|jpe?g|gif|svg|woff2?|ttf|ico|map)(\?|$)/i;
function interesting(u) {
  if (BORING.test(u)) return false;
  return /e1-vhp\.com/.test(u) || /(vhp|rest|\/api\/|fcast|reservation|departure|telephone|cancel|report|grid|list|search)/i.test(u);
}

const MAX_EVENTS = 80;

// Open VHP's printer menu (right-most round toolbar button before the table) and
// click the "Print CSV" row — ports vhp.py export_print_csv.
async function clickPrintCsv(page) {
  await page.keyboard.press('Escape').catch(() => {}); // clear any stray menu
  const buttons = page.locator(
    "xpath=(//div[contains(@class,'q-table__container')])[1]/preceding::button[contains(@class,'q-btn--round')]",
  );
  const n = await buttons.count();
  if (!n) { console.log('  (print) no round toolbar buttons found before the table'); return false; }
  for (let i = n - 1; i >= 0; i--) { // printer is the right-most icon; try it first
    const btn = buttons.nth(i);
    try { await btn.scrollIntoViewIfNeeded(); await btn.click({ force: true }); } catch (_) { continue; }
    const items = page.locator('.q-menu .q-item');
    const end = Date.now() + 3000;
    while (Date.now() < end && !(await items.count())) await page.waitForTimeout(200);
    const c = await items.count();
    if (!c) continue;
    const labels = [];
    let exact = null; let anyCsv = null;
    for (let j = 0; j < c; j++) {
      const t = ((await items.nth(j).textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
      if (t) labels.push(t);
      const up = t.toUpperCase();
      if (up === 'PRINT CSV' && !exact) exact = items.nth(j);
      else if (up.includes('CSV') && !anyCsv) anyCsv = items.nth(j);
    }
    console.log(`  (print) menu: ${JSON.stringify(labels.slice(0, 12))}`);
    const pick = exact || anyCsv;
    if (pick) { await pick.click({ force: true }); console.log('  (print) clicked the CSV export row'); return true; }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(300);
  }
  console.log('  (print) no CSV row found in any toolbar menu');
  return false;
}

(async () => {
  if (!(await cdpAlive(hotel.port))) {
    console.log(`Opening a window for ${hotel.code} (port ${hotel.port})...`);
    await spawnDetached(hotel, url, { index: hotels.indexOf(hotel) });
  }
  const { browser, context, page } = await connect(hotel);

  const events = [];
  const downloads = [];
  const seenReq = new Set();
  // A CSV export (server response OR download) is the prize when --print-csv is on,
  // so it must never be dropped by the event cap.
  const csvish = (u, ct) => /\.csv(\?|$)|export|print|download|blob/i.test(u) || /csv|excel|spreadsheet|octet-stream/i.test(ct);

  context.on('request', (req) => {
    const u = req.url();
    if (!interesting(u)) return;
    if (events.length >= MAX_EVENTS && !csvish(u, '')) return; // keep capturing export calls
    let post = '';
    try { post = req.postData() || ''; } catch (_) { /* no body */ }
    const key = `${req.method()} ${u} ${post}`;
    if (seenReq.has(key)) return; // collapse identical repeats
    seenReq.add(key);
    events.push({ kind: 'req', method: req.method(), url: u, post: post.slice(0, 800) });
  });
  context.on('response', async (resp) => {
    const u = resp.url();
    if (!interesting(u)) return;
    const ct = resp.headers()['content-type'] || '';
    const isCsv = csvish(u, ct);
    if (events.length >= MAX_EVENTS && !isCsv) return;
    const ev = { kind: 'resp', status: resp.status(), ct, url: u, snippet: '' };
    try {
      // Data endpoints (and any CSV export) get a much longer snippet so we see a
      // FULL row's schema — cancellation's resCancelled1Custom, and the native CSV.
      const cap = isCsv || /Custom|annualFcast|resCancelled|Prepare|List/i.test(u) ? 6000 : 700;
      if (/json|text|csv|excel|octet-stream/i.test(ct)) ev.snippet = (await resp.text()).slice(0, cap);
    } catch (_) { /* body not available (e.g. routed to a download) */ }
    events.push(ev);
  });

  // A client-side "Print CSV" (Blob download) surfaces here, not as a response.
  // Save it and read its header so we learn the native columns in one shot.
  page.on('download', async (dl) => {
    try {
      const name = dl.suggestedFilename() || 'download.csv';
      const dest = path.join(os.tmpdir(), `inspect-${Date.now()}-${name}`);
      await dl.saveAs(dest);
      let head = '';
      try { head = fs.readFileSync(dest, 'utf8'); } catch (_) { /* binary / locked */ }
      const lines = head ? head.split(/\r?\n/).slice(0, 25) : [];
      downloads.push({ name, dest, lines, bytes: head.length });
      console.log(`  ⬇  download captured: ${name} (${head.length} bytes) -> ${dest}`);
    } catch (e) { console.log(`  download save error: ${e.message}`); }
  });

  console.log(`\n🔎 Inspecting: ${url}`);
  console.log(`   hotel: ${hotel.code} (port ${hotel.port}) — read-only, nothing is uploaded\n`);

  await page.goto(url, { waitUntil: 'domcontentloaded' }).catch((e) => console.log('  goto:', e.message));
  await page.waitForTimeout(4000);

  // If VHP bounced us to login, let the user sign in and reload.
  const pw = page.locator("input[type='password']").first();
  if ((await pw.count()) > 0 && (await pw.isVisible().catch(() => false))) {
    console.log(`  🔑 The ${hotel.code} window is on the login page — please log in there, then press ENTER.`);
    await waitForEnter('     (log in, reach the report, then ENTER) ...');
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(3000);
  }

  // --filter: set the date-mode radio + date range before SEARCH, and first dump
  // the radios so we learn their exact labels in one shot.
  if (DO_FILTER) {
    await page.locator("[role='radio']").first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    try {
      const radios = page.locator("[role='radio']");
      const rn = await radios.count();
      const seen = [];
      for (let i = 0; i < rn; i++) {
        const el = radios.nth(i);
        if (!(await el.isVisible().catch(() => false))) continue;
        const al = (await el.getAttribute('aria-label').catch(() => '')) || '';
        const tx = ((await el.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
        seen.push(al ? `${al}${tx && tx !== al ? ` (${tx})` : ''}` : tx);
      }
      console.log(`  🔘 date-mode radios on page: ${JSON.stringify(seen)}`);
    } catch (_) { /* inventory is best-effort */ }

    const isCancel = /cancel/i.test(url) || target === 'cancellation';
    const spec = isCancel
      ? { dateMode: 'Cancel Date', period: { days_back: 1, include_today: false } }
      : { period: { days_back: 1, include_today: false } };
    console.log(`  🗓  applying filter: ${JSON.stringify(spec)}`);
    const fr = await applyFilters(page, spec);
    console.log(`  → filter result: ${JSON.stringify(fr)}`);
    await page.waitForTimeout(800);
  }

  // Click SEARCH to fire the data call (best-effort — some pages auto-load).
  let clicked = false;
  for (const make of [
    () => page.getByRole('button', { name: /search/i }),
    () => page.locator('button:has-text("SEARCH")'),
    () => page.getByText(/^\s*SEARCH\s*$/),
  ]) {
    try {
      const loc = make().first();
      if ((await loc.count()) > 0 && (await loc.isVisible())) { await loc.click({ timeout: 3000 }); clicked = true; break; }
    } catch (_) { /* try next */ }
  }
  console.log(clicked
    ? '  → clicked SEARCH; capturing ~15s of traffic...'
    : '  → no SEARCH button found (operational page?); capturing ~15s of load traffic...');
  await page.waitForTimeout(15000);

  // --print-csv: now fire VHP's native CSV export and give it time to produce a
  // server response (intercepted above) or a browser download (saved below).
  if (DO_PRINT) {
    console.log('\n  🖨  triggering native Print CSV export ...');
    await clickPrintCsv(page);
    await page.waitForTimeout(9000);
  }

  // Disconnect but LEAVE THE WINDOW OPEN (CDP close only drops the connection).
  await browser.close().catch(() => {});

  console.log(`\n================  CAPTURED ${events.length} data-like event(s)${events.length >= MAX_EVENTS ? ' (capped)' : ''}  ================`);
  for (const e of events) {
    if (e.kind === 'req') {
      console.log(`\n→ ${e.method} ${e.url}`);
      if (e.post) console.log(`   body: ${e.post}`);
    } else {
      console.log(`← ${e.status}  ${e.ct}`);
      console.log(`   ${e.url}`);
      if (e.snippet) console.log(`   data: ${e.snippet}`);
    }
  }
  if (downloads.length) {
    console.log(`\n================  ${downloads.length} DOWNLOAD(S) CAPTURED  ================`);
    for (const d of downloads) {
      console.log(`\n⬇ ${d.name}  (${d.bytes} bytes)  saved: ${d.dest}`);
      if (d.lines.length) {
        console.log('  --- first 25 lines ---');
        d.lines.forEach((l, i) => console.log(`  ${String(i + 1).padStart(2)}| ${l.slice(0, 400)}`));
      } else {
        console.log('  (no text read — binary or locked file)');
      }
    }
  } else if (DO_PRINT) {
    console.log('\n(no browser download captured — if --print-csv worked, the CSV is a server');
    console.log(' response above: look for a text/csv or export/print URL. If neither, the export');
    console.log(' is client-side only and we\'ll hook it next.)');
  }

  console.log('\n================  END  ================');
  console.log('Paste this whole block back. (The window was left open.)');
  process.exit(0);
})().catch((e) => { console.error('inspect error:', e); process.exit(1); });
