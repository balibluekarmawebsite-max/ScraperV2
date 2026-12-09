// Run a report for one, several, or all hotels.
//
//   node src/run.js                          -> yearly-forecast, ALL hotels
//   node src/run.js yearly-forecast          -> that report, ALL hotels
//   node src/run.js yearly-forecast bkubud   -> that report, one hotel
//
// Each hotel uses a PERSISTENT Chrome window (one per hotel, see config/hotels.js
// ports). The first run opens it and asks you to log in; every later run RE-ATTACHES
// to that same live window — so you don't log in again. The window is left OPEN at
// the end (we only disconnect). To open all windows up front, use `node src/open.js`;
// to close them when you're done, `node src/close.js`.
//
// Per hotel it: attaches to the window, applies the report's filters, clicks SEARCH
// automatically (with a manual fallback), captures VHP's data response, parses it,
// and writes a CSV into output/.
const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const reports = require('../config/reports');
const { connect, spawnDetached, cdpAlive, OUTPUT_DIR } = require('./lib/browser');
const { waitForEnter } = require('./lib/prompt');
const { applyFilters, monthTarget } = require('./lib/filters');
const { acquireRunLock, touchRunLock, releaseRunLock } = require('./lib/lock');
const { attemptAutoLogin } = require('./lib/autologin');
const { uploadReportCsv, uploadDailyCsv, loadConfig, weekEnding } = require('./lib/uploader');
const { monthNameToNum, monthNumToName, windowStatus } = require('./lib/period');
const { downloadCsv } = require('./lib/export');

// Positional args = report key then hotel codes. Flags: --upload (push each saved CSV
// to the dashboard), --once (single upload attempt, no retries).
const ARGS = process.argv.slice(2);
const UPLOAD = ARGS.includes('--upload');
const ONCE = ARGS.includes('--once');
const POSITIONAL = ARGS.filter((a) => !a.startsWith('--'));
const REPORT_KEY = POSITIONAL[0] || 'yearly-forecast';
const HOTEL_FILTER = POSITIONAL.slice(1);

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

// Today's LOCAL date as YYYY-MM-DD — the `snapshotDate` the daily feeds are keyed by
// (matches the production scraper's date.today() on the always-on PC, Bali time).
const today = () => {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
};

// Upload a saved CSV to the dashboard (only when run with --upload). Never throws — a
// failed upload is reported but doesn't abort the run (the CSV is already on disk).
async function pushToDashboard(hotel, report, file) {
  if (!hotel.property) { console.log(`  ⚠️  ${hotel.code}: no dashboard 'property' in config/hotels.js — not uploading`); return { ok: false, reason: 'no-property' }; }
  const cfg = loadConfig();
  if (ONCE) cfg.retryBackoffs = [];
  if (!cfg.token) { console.log(`  ⚠️  ${hotel.code}: no dashboard token (config/dashboard.js) — not uploading`); return { ok: false, reason: 'no-token' }; }

  // DAILY FEED path: a report carrying a `daily` marker posts to /api/daily/<feed>
  // (idempotent upsert keyed by property + snapshotDate), NOT Section B/C /api/import.
  if (report.daily && report.daily.feed) {
    const feed = report.daily.feed;
    // snapshotDate defaults to today; a feed opts out with `daily.snapshotDate: false`
    // (e.g. cancellation/departure read their dates from the file/body instead).
    const snapshotDate = report.daily.snapshotDate === false ? null : today();
    process.stdout.write(`  ↑ uploading ${hotel.code} -> ${hotel.property} (daily:${feed}${snapshotDate ? ' ' + snapshotDate : ''}) ... `);
    try {
      const res = await uploadDailyCsv({
        filePath: file,
        feed,
        property: hotel.property,
        snapshotDate,
        source: `scraperv2:${report.key}`,
        uploadName: `scraperv2-${hotel.property.toLowerCase()}-${report.key}.csv`,
        cfg,
      });
      const written = res.written != null ? res.written : null;
      console.log(`✅ ok${written != null ? ` (written: ${written})` : ''}`);
      return { ok: true, written };
    } catch (e) {
      console.log(`❌ ${e.message}`);
      return { ok: false, reason: e.message };
    }
  }

  // SECTION B/C path: /api/import, parsed by the dashboard's section parser.
  if (!report.section) { console.log(`  ⚠️  ${report.key}: no dashboard 'section' — not uploading`); return { ok: false, reason: 'no-section' }; }
  process.stdout.write(`  ↑ uploading ${hotel.code} -> ${hotel.property} ... `);
  try {
    const res = await uploadReportCsv({
      filePath: file,
      property: hotel.property,
      section: report.section,
      source: `scraperv2:${report.key}`,
      weekEndingDate: weekEnding(),
      requireVia: report.requireVia || null,
      uploadName: `scraperv2-${hotel.property.toLowerCase()}-${report.key}.csv`,
      cfg,
    });
    const written = res.written != null ? res.written : (res.import && res.import.written);
    console.log(`✅ ok${written != null ? ` (written: ${written})` : ''}${res.via ? ` [via ${res.via}]` : ''}`);
    return { ok: true, written, via: res.via };
  } catch (e) {
    console.log(`❌ ${e.message}`);
    return { ok: false, reason: e.message };
  }
}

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

  console.log(`  🔑 Session not active for ${hotel.code}.`);

  // Make sure we're on the login page before auto-login reads the form.
  if (!(await loginFormVisible(page))) {
    await page.goto(`https://e1-vhp.com/login?hotelcode=${hotel.code}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(1500);
  }

  // Try automatic re-login first (password + CAPTCHA, under the circuit-breaker
  // safety limits). Falls through to a human if it can't (no credentials, low
  // CAPTCHA confidence, cooldown, breaker tripped, or a wrong guess).
  const auto = await attemptAutoLogin(page, hotel, report).catch((e) => {
    console.log('  ⚠️  auto-login error:', e.message);
    return false;
  });
  if (auto) {
    console.log(`  🔓 auto-login succeeded for ${hotel.code}`);
    await page.goto(report.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    return;
  }

  // Manual fallback.
  console.log(`  🔑 please log in in the ${hotel.code} browser window.`);
  await page.goto(`https://e1-vhp.com/login?hotelcode=${hotel.code}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await waitForEnter('     Log in (password + CAPTCHA + 2FA), reach the dashboard, then press ENTER...');
  await page.goto(report.url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
}

async function runHotel(hotel, report) {
  console.log(`\n################  ${hotel.code}  —  ${report.name}  ################`);

  // Attach to the hotel's PERSISTENT window — opening it (detached) first if it's
  // not already running. Either way we connect over CDP and never close it, so the
  // login survives for the next run.
  if (await cdpAlive(hotel.port)) {
    console.log(`  🔗 re-attaching to the live window for ${hotel.code} (port ${hotel.port}) — no login needed if already signed in`);
  } else {
    console.log(`  🪟 opening a persistent window for ${hotel.code} (port ${hotel.port})...`);
    await spawnDetached(hotel, report.url, { index: hotels.indexOf(hotel) });
  }
  const { browser, context, page } = await connect(hotel);

  let saved = false;
  let savedFile = null;
  let rejected = false;    // set if the period gate refuses a wrong-window capture
  let prepareMeta = {};
  let filterTag = null;
  let periodOk = null;     // month-picker set+verify result (null = unknown / not tried)
  // The month this report's window MUST start at (e.g. January for calendar_year),
  // or null if the report has no month filter.
  const periodTarget = (report.filters && report.filters.monthPicker)
    ? monthTarget(report.filters.monthPicker)
    : null;
  // When a report defines filters, we must NOT capture VHP's default-month auto-load
  // — we wait until the filters are applied and we've clicked SEARCH. `armed` gates
  // that. Reports with no filters keep the old behavior (capture the first response).
  let armed = !report.filters;

  // As soon as VHP's data response arrives, parse it and WRITE THE CSV here.
  // Saving inside the handler means it never depends on later timing or stray
  // keypresses — the moment the data lands, the file is on disk.
  context.on('response', async (resp) => {
    const url = resp.url();
    if (report.capturePrepare && url.includes(report.capturePrepare)) {
      try {
        const j = JSON.parse(await resp.text());
        prepareMeta = report.metaFromPrepare ? report.metaFromPrepare(j) : {};
      } catch (_) { /* ignore */ }
    }
    if (saved || rejected || !armed) return;
    if (url.includes(report.captureUrl) && !(report.excludeUrl && url.includes(report.excludeUrl))) {
      try {
        const text = await resp.text();
        console.log(`  ✅ captured data (${text.length} chars)`);
        const json = JSON.parse(text);
        const { csv, months } = report.parse(json);

        // PERIOD GATE (mirrors the production scraper's period_required). The
        // dashboard keys section B by month NAME and the CSV carries no year, so
        // an import is only correct if the window actually STARTS at the intended
        // month. VHP's month filter is flaky; when it fails VHP returns its
        // current-month default window. Verify against the data VHP ACTUALLY
        // returned — and never save (under the normal name) or upload a wrong one.
        if (report.periodRequired && periodTarget) {
          const actual = monthNameToNum(months && months[0]);
          const st = windowStatus(periodTarget.month, actual, periodOk);
          if (!st.ok) {
            rejected = true;
            console.log(`  ⛔ REJECTED wrong period: ${st.reason}.`);
            console.log('     The month filter did not stick; not saving a normal CSV, so it can never be uploaded.');
            try {
              const qdir = path.join(OUTPUT_DIR, 'rejected');
              fs.mkdirSync(qdir, { recursive: true });
              const mark = actual != null ? monthNumToName(actual) : 'unknown';
              const qfile = path.join(qdir, `${report.key}_${hotel.code}_${stamp()}_START-${mark}_REJECTED.csv`);
              fs.writeFileSync(qfile, '﻿' + csv, 'utf8');
              console.log(`     a copy was saved for inspection: ${qfile}`);
            } catch (_) { /* inspection copy is best-effort */ }
            return;
          }
        }

        // Name the file by the INTENDED period (from the filter spec) first, so a
        // calendar-year export is "..._012026.csv". (Safe now that the window above
        // is verified to actually start at that month.)
        const monthTagStr = filterTag || prepareMeta.fromMonth || stamp();
        fs.mkdirSync(OUTPUT_DIR, { recursive: true });
        savedFile = path.join(OUTPUT_DIR, `${report.key}_${hotel.code}_${monthTagStr}.csv`);
        fs.writeFileSync(savedFile, '﻿' + csv, 'utf8'); // BOM so Excel reads UTF-8
        saved = true;
        console.log(`  💾 saved: ${savedFile}`);
      } catch (e) { console.log('  ⚠️  capture/parse/save error:', e.message); }
    }
  });

  await page.goto(report.url, { waitUntil: 'domcontentloaded' });

  // Wait for VHP's re-auth to settle; log in inline if the session is gone.
  await ensureLoggedIn(page, report, hotel);

  // Apply the report's filters (month picker, checkboxes, Segment Code untick)
  // BEFORE arming capture + clicking SEARCH, so we save the FILTERED response and
  // not VHP's default-month data. Any mid-filter auto-search is ignored (armed is
  // still false); we arm only once the filters are in place.
  if (report.filters) {
    try {
      const res = await applyFilters(page, report.filters);
      filterTag = res.monthTag;
      periodOk = res.periodOk;
    } catch (e) {
      periodOk = false; // filters threw -> treat the window as unverified; the data gate still checks it
      console.log('  ⚠️  filter error (the window will be checked against the data):', e.message);
    }
    armed = true;
  }

  // EXPORT-CSV reports (e.g. cancellation): don't intercept JSON. Click SEARCH to
  // load the filtered rows, then trigger VHP's native "Export to CSV" and save the
  // downloaded file — we upload it VERBATIM (the dashboard parses VHP's native CSV).
  // This runs INSTEAD of the JSON-capture wait below and returns directly.
  if (report.exportCsv) {
    // Period gate: export ONLY when the window was positively set+verified
    // (periodOk === true). A failed radio/date-range makes applyFilters return
    // false/null; either way we refuse rather than upload the wrong day.
    if (report.periodRequired && periodOk !== true) {
      console.log(`  ⛔ REJECTED: date window not verified (periodOk=${periodOk}); not exporting — would be the wrong day.`);
      await browser.close().catch(() => {});
      return { ok: false, reason: 'period-unverified' };
    }
    const clicked = await tryClickSearch(page);
    console.log(clicked ? '  → clicked SEARCH, loading the table...' : '  → could not find SEARCH automatically.');
    // Wait for the results table to render (a cold morning load can be slow; the
    // export button is located relative to it), then a short settle for the rows.
    await page.locator('.q-table__container').first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(3000);
    try {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      const dest = path.join(OUTPUT_DIR, `${report.key}_${hotel.code}_${stamp()}.csv`);
      const { path: file, size } = await downloadCsv(page, dest, { log: (m) => console.log('  ' + m) });
      console.log(`  💾 saved native CSV: ${file} (${size} bytes)`);
      await browser.close().catch(() => {});
      return { ok: true, file };
    } catch (e) {
      console.log('  ⚠️  export failed:', e.message);
      await browser.close().catch(() => {});
      return { ok: false, reason: 'export-failed' };
    }
  }

  // Trigger the report if the data hasn't already arrived during load.
  if (!saved && !rejected) {
    const clicked = await tryClickSearch(page);
    console.log(clicked ? '  → clicked SEARCH, waiting for data...' : '  → could not find SEARCH automatically.');
    for (let i = 0; i < 40 && !saved && !rejected; i++) await page.waitForTimeout(500); // up to 20s
  }

  // Manual fallback: let the user click SEARCH themselves.
  if (!saved && !rejected) {
    console.log('  Set the filters and click SEARCH in the browser window,');
    await waitForEnter('  then press ENTER here...');
    for (let i = 0; i < 20 && !saved && !rejected; i++) await page.waitForTimeout(500); // up to 10s
  }

  // Disconnect but LEAVE THE WINDOW OPEN. Over CDP, browser.close() only drops the
  // connection — the Chrome process stays up, still logged in, ready for next time.
  await browser.close().catch(() => {});
  if (saved) return { ok: true, file: savedFile };
  if (rejected) { console.log('  ❌ wrong-period data was rejected (not saved for upload).'); return { ok: false, reason: 'period-unverified' }; }
  console.log('  ❌ no data captured.');
  return { ok: false, reason: 'no-data' };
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

  // Hold the run lock so the keep-alive refresher (keepalive.js) doesn't reload a
  // window mid-scrape. Released even if a hotel throws, and on Ctrl+C.
  acquireRunLock();
  process.on('SIGINT', () => { releaseRunLock(); process.exit(130); });

  const results = [];
  try {
    for (const hotel of targets) {
      touchRunLock(); // re-stamp between hotels so a long run never looks stale
      const r = await runHotel(hotel, report);
      if (UPLOAD && r.ok && r.file) r.upload = await pushToDashboard(hotel, report, r.file);
      results.push({ hotel: hotel.code, ...r });
    }
  } finally {
    releaseRunLock();
  }

  console.log('\n=================  SUMMARY  =================');
  for (const r of results) {
    let line = ` ${r.ok ? '✅' : '❌'} ${r.hotel}  ${r.ok ? '→ ' + path.basename(r.file) : '(' + (r.reason || 'failed') + ')'}`;
    if (r.upload) line += r.upload.ok ? `  ⇧ uploaded${r.upload.written != null ? ' (' + r.upload.written + ')' : ''}` : `  ⇧ upload failed (${r.upload.reason})`;
    console.log(line);
  }
  console.log('============================================\n');

  // Exit non-zero if any targeted hotel's scrape failed, or (under --upload) its
  // upload failed — so a scheduler can tell a bad run from a good one.
  const allOk = results.every((r) => r.ok && (!r.upload || r.upload.ok));
  process.exit(allOk ? 0 : 1);
})();
