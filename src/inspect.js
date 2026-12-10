// Network probe — watch what data calls a VHP report page makes, so we can learn
// its underlying API (URL + params + response shape) and ride it directly, the way
// the occupancy report rides /vhpFOR/annualFcast — instead of scraping the UI and
// downloading a CSV.
//
//   node src/inspect.js yearly-forecast-pickup   -> SANITY CHECK: a report we already
//                                                   know (should show /vhpFOR/annualFcast)
//   node src/inspect.js cancellation             -> the cancelled-reservation-guest page
//   node src/inspect.js reservation bkubud       -> /fr/reservation on a chosen hotel
//   node src/inspect.js reservation bkseminyak --status="In House Guest"
//                                                 -> set the Reservation Status dropdown
//                                                    first, to see that view's data call
//   node src/inspect.js departure bkseminyak --display="Expected Departure" --to-date
//                                                 -> switch the Telephone-Operator view +
//                                                    set To Date = tomorrow, to see whether
//                                                    telop1List re-fires with departures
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
const { applyFilters, setDropdown, setSingleDate, ensureFilterPanelOpen } = require('./lib/filters');
const { clickExportCsv } = require('./lib/export');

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
// --controls: after login (before SEARCH), dump EVERY filter control on the page —
// radios, Quasar q-selects and Element-UI el-selects, with their labels / data-cy /
// current value — so we can find a control like reservation's status view switch
// ("Reservation" vs "In House Guest") whose exact markup we don't yet know.
const DO_CONTROLS = FLAGS.includes('--controls');
// --status="In House Guest": set a single-select dropdown (default label
// "Reservation Status") before SEARCH, so we capture that view's data call and
// confirm the dropdown control works. Value may contain spaces, so it's read from
// the raw --status=VALUE arg (not the space-splitting positional list).
const STATUS_ARG = process.argv.slice(2).find((a) => a.startsWith('--status='));
const STATUS = STATUS_ARG ? STATUS_ARG.slice('--status='.length) : null;
// --display="Expected Departure": set the telephone-operator Display view switch before
// capture, so we learn whether switching the view RE-FIRES the data call (telop1List)
// with a filtered set — the JSON-vs-CSV question for the departure feed. May have spaces.
const DISPLAY_ARG = process.argv.slice(2).find((a) => a.startsWith('--display='));
const DISPLAY = DISPLAY_ARG ? DISPLAY_ARG.slice('--display='.length) : null;
// --to-date: set the single "To Date" picker to TOMORROW (the Expected-Departure anchor).
const DO_TODATE = FLAGS.includes('--to-date');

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
      const cap = isCsv || /Custom|annualFcast|resCancelled|Prepare|List|Disp|arl|telop|creat|vhpFOR|vhpTO/i.test(u) ? 6000 : 700;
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

  // --controls: dump every filter control (radios, q-selects, el-selects) so we can
  // identify an unknown one — e.g. the "Reservation" / "In House Guest" view switch.
  if (DO_CONTROLS) {
    try { console.log('  🔧 filter panel:', await ensureFilterPanelOpen(page)); } catch (_) { /* best-effort */ }
    await page.waitForTimeout(600);
    try {
      const dump = await page.evaluate(() => {
        const txt = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
        const attr = (el, a) => (el && el.getAttribute(a)) || '';
        const out = { radios: [], qselects: [], elselects: [] };
        document.querySelectorAll("[role='radio']").forEach((r) => {
          const lab = attr(r, 'aria-label') || txt(r);
          if (lab) out.radios.push({ label: lab, checked: attr(r, 'aria-checked') });
        });
        document.querySelectorAll('.q-select, label.q-field').forEach((s) => {
          const label = txt(s.querySelector('.q-field__label'));
          const value = txt(s.querySelector('.q-field__native, .ellipsis'));
          const cyEl = s.matches('[data-cy]') ? s : s.querySelector('[data-cy]');
          const cy = attr(cyEl, 'data-cy');
          if (label || value || cy) out.qselects.push({ label, value, cy });
        });
        document.querySelectorAll('.el-select').forEach((s) => {
          const input = s.querySelector('input');
          out.elselects.push({ value: (input && input.value) || '', placeholder: attr(input, 'placeholder') });
        });
        return out;
      });
      console.log('  🔘 radios:    ' + JSON.stringify(dump.radios));
      console.log('  🔽 q-selects: ' + JSON.stringify(dump.qselects));
      console.log('  🔽 el-selects:' + JSON.stringify(dump.elselects));
    } catch (e) { console.log('  controls dump error:', e.message); }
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

  // --status: set the Reservation Status (or named) dropdown before SEARCH, so the
  // captured data call is that view's (e.g. "In House Guest" = already-arrived guests).
  if (STATUS) {
    const label = 'Reservation Status';
    console.log(`  ⬇  setting dropdown ${JSON.stringify(label)} = ${JSON.stringify(STATUS)} ...`);
    const ok = await setDropdown(page, label, STATUS);
    console.log(`  → dropdown set: ${ok}`);
    await page.waitForTimeout(800);
  }

  // --display / --to-date: configure the telephone-operator departure view before capture.
  // The point is to watch whether the view switch + To Date make telop1List re-fire with a
  // filtered departures set (JSON we can ride) or leave the in-house snapshot unchanged.
  if (DISPLAY) {
    console.log(`  ⬇  setting dropdown "Display" = ${JSON.stringify(DISPLAY)} ...`);
    const ok = await setDropdown(page, 'Display', DISPLAY);
    console.log(`  → Display set: ${ok}`);
    await page.waitForTimeout(1800);
  }
  if (DO_TODATE) {
    const t = new Date(); t.setDate(t.getDate() + 1); // tomorrow (local)
    console.log(`  🗓  setting "To Date" = tomorrow (${t.toLocaleDateString()}) ...`);
    const ok = await setSingleDate(page, 'To Date', t);
    console.log(`  → To Date set: ${ok}`);
    await page.waitForTimeout(1800);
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
    await clickExportCsv(page, (m) => console.log('  ' + m));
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
