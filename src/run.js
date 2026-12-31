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
const { applyFilters, segmentUntick, monthTarget } = require('./lib/filters');
const { acquireRunLock, touchRunLock, releaseRunLock } = require('./lib/lock');
const { attemptAutoLogin, dismissInfoDialog } = require('./lib/autologin');
const { uploadReportCsv, uploadDailyCsv, uploadDailyJson, uploadGuestsCsv, postAnalyticsArrivals, loadConfig, weekEnding } = require('./lib/uploader');
const { monthNameToNum, monthNumToName, windowStatus } = require('./lib/period');
const { downloadCsv, readCsvText } = require('./lib/export');
const { resolveRange, isoDate } = require('./lib/daterange');
const { readCsvRows } = require('./reports/dailyJson');

// Positional args = report key then hotel codes. Flags: --upload (push each saved CSV
// to the dashboard), --once (single upload attempt, no retries).
const ARGS = process.argv.slice(2);
const UPLOAD = ARGS.includes('--upload');
const ONCE = ARGS.includes('--once');
// A human is at the keyboard and can be prompted ONLY when stdin is a real TTY and the
// caller didn't force batch mode. The 6 AM morning pull (daily.js passes --unattended,
// and Task Scheduler gives no TTY) must NEVER block on a prompt — a prompt with no one
// to answer hangs the whole pull forever. Unattended, we alert and skip instead.
const INTERACTIVE = !ARGS.includes('--unattended') && !!process.stdin.isTTY;
const POSITIONAL = ARGS.filter((a) => !a.startsWith('--'));
const REPORT_KEY = POSITIONAL[0] || 'yearly-forecast';
const HOTEL_FILTER = POSITIONAL.slice(1);

// Optional date overrides for ON-DEMAND RE-PULLS (src/poll.js). All default to the real
// "now", so a normal run (daily / weekly / manual) behaves EXACTLY as before.
//   --as-of=YYYY-MM-DD         effective "today" for ALL window / period / month / week math
//   --snapshot-date=YYYY-MM-DD the daily feed's snapshotDate stamp (default: --as-of / today)
//   --result-json=<path>       write this run's per-hotel results as JSON (the poller reads it)
const flagVal = (name) => {
  const pre = `--${name}=`;
  const hit = ARGS.find((a) => a.startsWith(pre));
  return hit ? hit.slice(pre.length) : null;
};
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AS_OF = flagVal('as-of');
const SNAPSHOT_DATE = flagVal('snapshot-date');
const RESULT_JSON = flagVal('result-json');
for (const [n, v] of [['as-of', AS_OF], ['snapshot-date', SNAPSHOT_DATE]]) {
  if (v && !ISO_DATE_RE.test(v)) { console.error(`Bad --${n}=${v} (expected YYYY-MM-DD)`); process.exit(2); }
}
// Effective "today": a fixed LOCAL-midnight date when --as-of is given, else the real clock.
// Every window / period / month / week calculation reads this, so a re-pull of an older day
// reproduces exactly what that day's live run would have captured.
const EFFECTIVE_TODAY = AS_OF
  ? (() => { const [y, m, d] = AS_OF.split('-').map(Number); return new Date(y, m - 1, d); })()
  : new Date();

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

// Today's LOCAL date as YYYY-MM-DD — the `snapshotDate` the daily feeds are keyed by
// (matches the production scraper's date.today() on the always-on PC, Bali time). Reads
// EFFECTIVE_TODAY, so under --as-of it stamps the day being reproduced, not the real now.
const today = () => {
  const d = EFFECTIVE_TODAY;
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

  // SALES/GUESTS path: a report carrying a `sales` marker posts its RAW CSV (as JSON text) to
  // the dashboard's guests table (/api/sales/guests {property,scope,csv,source}) AND the new
  // raw-arrivals analytics table (/api/analytics/arrivals {property,csv,source}). Both are
  // idempotent (insert-only dedupe). The CSV holds GUEST NAMES (PII): we read it, log only the
  // byte count + the header row, and NEVER print the rows. A failure on EITHER post is a
  // failure (so a broken feed is never silently half-done), but we always attempt both.
  if (report.sales) {
    let csv;
    try { csv = readCsvText(file); }
    catch (e) { console.log(`  ❌ ${hotel.code}: could not read the guest CSV (${e.message})`); return { ok: false, reason: `read-failed: ${e.message}` }; }
    const header = (csv.split(/\r?\n/, 1)[0] || '').slice(0, 200);
    console.log(`  🔒 guest CSV: ${Buffer.byteLength(csv, 'utf8')} bytes (PII — rows not shown). header: ${header}`);
    const scope = report.sales.scope || 'MTD';
    const source = report.sales.source || `vhp:${report.key}`;
    const out = {};
    // Post one endpoint. A 409 means the dashboard has that period marked FINAL / locked
    // for editing — a business rule, not a scraper fault — so we treat it as accepted (the
    // other endpoint may still take it) and never retry it, instead of failing the backfill.
    const postOne = async (label, fn) => {
      process.stdout.write(`  ↑ uploading ${hotel.code} -> ${hotel.property} (${label}) ... `);
      try { await fn(); console.log('✅ ok'); return { ok: true }; }
      catch (e) {
        if (e && e.status === 409) { console.log('🔒 period locked (FINAL) — left as-is'); return { ok: true, locked: true }; }
        console.log(`❌ ${e.message}`); return { ok: false, reason: e.message };
      }
    };
    out.guests = await postOne(`sales:guests ${scope}`, () => uploadGuestsCsv({ property: hotel.property, csv, scope, source, cfg }));
    out.analytics = await postOne('analytics:arrivals', () => postAnalyticsArrivals({ property: hotel.property, csv, source, cfg }));
    const mark = (r) => (r.ok ? (r.locked ? 'locked' : 'ok') : r.reason);
    const ok = !!(out.guests.ok && out.analytics.ok);
    const reason = ok ? null : `guests:${mark(out.guests)}; analytics:${mark(out.analytics)}`;
    return { ok, reason, guests: out.guests, analytics: out.analytics };
  }

  // DAILY FEED path: a report carrying a `daily` marker posts to /api/daily/<feed>
  // (idempotent upsert keyed by property + snapshotDate), NOT Section B/C /api/import.
  if (report.daily && report.daily.feed) {
    const feed = report.daily.feed;
    // snapshotDate defaults to today; a feed opts out with `daily.snapshotDate: false`
    // (e.g. cancellation/departure read their dates from the file/body instead).
    const snapshotDate = report.daily.snapshotDate === false ? null : (SNAPSHOT_DATE || today());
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
      weekEndingDate: weekEnding(EFFECTIVE_TODAY),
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

// Upload an aggregated JSON payload (reservation / departure feed) to /api/daily/<feed>.
// Never throws — a failed upload is reported but doesn't abort the run.
async function pushJsonToDashboard(hotel, report, payload) {
  if (!hotel.property) { console.log(`  ⚠️  ${hotel.code}: no dashboard 'property' in config/hotels.js — not uploading`); return { ok: false, reason: 'no-property' }; }
  const cfg = loadConfig();
  if (ONCE) cfg.retryBackoffs = [];
  if (!cfg.token) { console.log(`  ⚠️  ${hotel.code}: no dashboard token (config/dashboard.js) — not uploading`); return { ok: false, reason: 'no-token' }; }
  const feed = report.jsonFeed.feed;
  process.stdout.write(`  ↑ uploading ${hotel.code} -> ${hotel.property} (daily:${feed}) ... `);
  try {
    const res = await uploadDailyJson({ feed, payload, cfg });
    const written = res && res.written != null ? res.written : null;
    console.log(`✅ ok${written != null ? ` (written: ${written})` : ''}`);
    return { ok: true, written };
  } catch (e) {
    console.log(`❌ ${e.message}`);
    return { ok: false, reason: e.message };
  }
}

// Follow a dot-path into a parsed JSON object (segments may contain '-', e.g.
// "response.arlList.arl-list"). Returns undefined if any hop is missing.
function getPath(obj, dotted) {
  return String(dotted).split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

// Does a captured window [from..to] (ISO or VHP date strings) COVER the wanted range?
function windowCovers(from, to, want) {
  const { toIso } = require('./reports/dailyJson');
  const f = toIso(from); const t = toIso(to);
  if (!f || !t || !want) return false;
  return f <= isoDate(want.start) && t >= isoDate(want.end); // ISO dates sort lexically
}

// Try a few robust ways to click the SEARCH button. Retries for a few seconds: on a
// cold/slow SPA load — or right after a month change re-renders the toolbar (Section B
// sets the picker to January, which can leave SEARCH a beat late or an Element-UI panel
// briefly over it) — a single pass can miss it. From the 2nd pass we press Escape first
// to clear any stray popup, and scroll SEARCH into view before clicking. The happy path
// (button present on pass 0) is unchanged, so the other feeds behave exactly as before.
async function tryClickSearch(page) {
  const candidates = [
    () => page.getByRole('button', { name: /search/i }),
    () => page.locator('button:has-text("SEARCH")'),
    () => page.locator('[class*="search" i]'),
    () => page.getByText(/^\s*SEARCH\s*$/),
  ];
  // The SEARCH <button> itself, by its exact label, for the dispatch fallback.
  // We do NOT require visibility for this one: the diagnostic showed the real
  // button rendered OFF-SCREEN on cold-expanded hotels (bkubud/bkvillage) —
  // rect at negative coords, visible:false, disabled:false — so a normal click
  // never fires. Kept to a real <button> labelled exactly "search" so we never
  // dispatch to a search icon or a text input by mistake.
  const searchBtn = () => page.locator('button').filter({ hasText: /^\s*search\s*$/i }).first();

  const deadline = Date.now() + 8000;
  for (let pass = 0; ; pass++) {
    if (pass > 0) {
      await dismissInfoDialog(page).catch(() => {}); // click OK on VHP's "license valid until" popup if it's covering SEARCH
      await page.keyboard.press('Escape').catch(() => {}); // clear any other stray overlay
    }

    // (a) Normal click when the button is on-screen and actionable. This respects
    //     actionability, so it won't fire through a popup on top of SEARCH (it
    //     throws instead) and won't click an off-screen element — both of which
    //     we handle in (b).
    for (const make of candidates) {
      try {
        const loc = make().first();
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          await loc.scrollIntoViewIfNeeded().catch(() => {});
          await loc.click({ timeout: 2000 });
          return true;
        }
      } catch (_) { /* covered / animating — fall through to the dispatch fallback */ }
    }

    // (b) Button present but NOT normally clickable — off-screen (the cold-hotel
    //     case the diagnostic caught) or covered by a leftover el-picker-panel /
    //     q-menu. Escalate in order of fidelity:
    try {
      const btn = searchBtn();
      if ((await btn.count()) > 0) {
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        // (b1) If scrolling brought it on-screen, click for REAL — a trusted
        //      event, honoured even by a handler that checks event.isTrusted.
        try {
          if (await btn.isVisible()) {
            await btn.click({ timeout: 2000 });
            return true;
          }
        } catch (_) { /* still not reachable — fall through to the direct dispatch */ }
        // (b2) Last resort: dispatch the click straight to the element. Skips
        //      every actionability check (visibility, position, occlusion), so an
        //      off-screen-but-live SEARCH still fires its handler — the same
        //      effect as the user's manual click, reached programmatically. The
        //      caller's capture/table wait then decides success.
        await btn.dispatchEvent('click');
        console.log('  (search) button off-screen/covered — dispatched click directly');
        return true;
      }
    } catch (_) { /* keep trying within the deadline */ }

    if (Date.now() >= deadline) {
      await logSearchDiag(page).catch(() => {}); // say WHY, so a miss isn't a mystery
      return false;
    }
    await page.waitForTimeout(500);
  }
}

// Runs ONLY when SEARCH couldn't be clicked within the deadline. Prints what the
// page actually had — each SEARCH-ish button's box, whether it's visible/disabled,
// whether another element covers its centre (and which), and how many Element-UI
// picker panels / Quasar menus are still open — so a failure points straight at the
// cause instead of just saying "not found".
async function logSearchDiag(page) {
  try {
    const info = await page.evaluate(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const btns = [...document.querySelectorAll('button')]
        .filter((b) => /search/i.test(b.textContent || ''))
        .slice(0, 4)
        .map((b) => {
          const r = b.getBoundingClientRect();
          const hasBox = r.width > 0 && r.height > 0;
          const top = hasBox ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
          // Why might it be off-screen? A transformed ancestor (a drawer mid-slide)
          // or a hidden offsetParent are the usual causes — record both.
          let xform = null;
          for (let el = b, i = 0; el && i < 5; el = el.parentElement, i++) {
            const t = getComputedStyle(el).transform;
            if (t && t !== 'none') { xform = `${el.tagName}.${String(el.className).slice(0, 24)}:${t.slice(0, 32)}`; break; }
          }
          return {
            text: (b.textContent || '').trim().slice(0, 20),
            visible: visible(b),
            disabled: !!b.disabled,
            offsetParentNull: b.offsetParent === null,
            rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
            ancestorTransform: xform,
            covered: top ? (top !== b && !b.contains(top)) : 'no-box/offscreen',
            coveredBy: top && top !== b && !b.contains(top) ? String(top.className || top.tagName).slice(0, 40) : null,
          };
        });
      const panels = [...document.querySelectorAll('.el-picker-panel')];
      return {
        buttons: btns,
        scroll: [Math.round(scrollX), Math.round(scrollY)],
        viewport: [innerWidth, innerHeight],
        elPickerPanels: panels.length,
        elPickerPanelsVisible: panels.filter((p) => {
          const s = getComputedStyle(p);
          return s.display !== 'none' && s.visibility !== 'hidden' && p.getBoundingClientRect().width > 0;
        }).length,
        qMenus: document.querySelectorAll('.q-menu').length,
      };
    });
    console.log('  🔎 SEARCH diagnostic:', JSON.stringify(info));
  } catch (_) { /* diagnostics are best-effort */ }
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

// When the saved session dies, VHP does NOT redirect to the login form — it pops an
// in-app dialog ("Information — Your Session has been expired, please re-login — OK") ON TOP
// of the report. ensureLoggedIn must treat THIS as "needs login" too; otherwise it sees
// neither the login form nor the SEARCH button, times out as "logged in", and every filter /
// SEARCH silently finds nothing (the blank-pull bug). Detect it by the dialog's text.
async function sessionExpiredVisible(page) {
  try {
    const txt = await page.evaluate(() => ((document.body && document.body.innerText) || '')).catch(() => '');
    return /session\s+has\s+been\s+expired|session\s+expired|please\s+re-?login/i.test(txt);
  } catch (_) { return false; }
}

// Click OK/confirm on the "session expired" dialog so VHP lets us move to the login page.
// Best-effort: we navigate to /login right after regardless.
async function dismissExpiredDialog(page) {
  for (const make of [
    () => page.getByRole('button', { name: /^\s*ok\s*$/i }),
    () => page.locator(".q-dialog button, .el-message-box__btns button, [role='dialog'] button")
      .filter({ hasText: /ok|re-?login|login|oui|d'accord/i }),
  ]) {
    try {
      const b = make().first();
      if ((await b.count()) > 0 && (await b.isVisible().catch(() => false))) {
        await b.click({ timeout: 2000 }).catch(() => {});
        await page.waitForTimeout(600);
        return true;
      }
    } catch (_) { /* try the next target */ }
  }
  return false;
}

// VHP re-authenticates from the saved session on load (a loginAuth3 call) which
// takes a few seconds and briefly shows the /login route. So instead of judging
// by the URL, we wait for either the login FORM or the report to appear. If the
// session really is gone, we let the user log in right here and continue.
async function ensureLoggedIn(page, report, hotel) {
  await page.waitForTimeout(2000);
  let needLogin = false;
  let wasExpiredDialog = false;
  for (let i = 0; i < 24; i++) { // up to ~12s
    if (await sessionExpiredVisible(page)) { needLogin = true; wasExpiredDialog = true; break; }
    if (await loginFormVisible(page)) { needLogin = true; break; }
    if (await searchButtonReady(page)) { needLogin = false; break; }
    await page.waitForTimeout(500);
  }
  if (!needLogin) {
    // A live session can still load with VHP's "license valid until" info popup sitting over
    // the report; clear it now so the later SEARCH click isn't intercepted (which would
    // otherwise silently blank-pull). No-op when the popup isn't showing.
    await dismissInfoDialog(page).catch(() => {});
    return true;
  }

  console.log(wasExpiredDialog
    ? `  🔑 Session EXPIRED for ${hotel.code} (VHP showed the "please re-login" popup).`
    : `  🔑 Session not active for ${hotel.code}.`);

  // If VHP popped the "session expired" dialog, dismiss it so the app lets us leave.
  if (wasExpiredDialog) await dismissExpiredDialog(page).catch(() => {});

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
    await dismissInfoDialog(page).catch(() => {}); // clear the "license valid until" popup if it reloaded with the report
    return true;
  }

  // Auto-login couldn't recover the session. If a human is here, let them log in.
  if (INTERACTIVE) {
    console.log(`  🔑 please log in in the ${hotel.code} browser window.`);
    await page.goto(`https://e1-vhp.com/login?hotelcode=${hotel.code}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await waitForEnter('     Log in (password + CAPTCHA + 2FA), reach the dashboard, then press ENTER...');
    await page.goto(report.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    return true;
  }

  // Unattended (the 6 AM pull): a prompt would hang forever with no one to answer, which
  // would stall EVERY remaining hotel and feed. So alert loudly and skip this hotel — the
  // others still complete. The breaker already recorded the failed attempt; three in a row
  // disables auto-login until a human logs in, which is the intended safety stop.
  console.log(`  ❗ LOGIN REQUIRED — ${hotel.code}: the session expired and auto-login could not recover it.`);
  console.log(`     Running unattended, so ${hotel.code} is SKIPPED this round (the other hotels/feeds go on).`);
  console.log(`     To restore it, log in by hand in the ${hotel.code} VHP window (password + CAPTCHA + 2FA).`);
  return false;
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

  // Maximize the re-attached window so filter controls aren't below the fold — the
  // reference Python scraper does this before segment clicks ("controls sit below the fold
  // on a small window, so ENLARGE the window and use REAL clicks").
  try {
    const session = await context.newCDPSession(page);
    const { windowId } = await session.send('Browser.getWindowForTarget');
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
    console.log('  🪟 maximized the scraper window');
  } catch (e) { console.log('  (window) could not maximize:', e.message); }

  // DIAG: which tab are we driving, and is it the FOREGROUND one? A background tab
  // (visibility=hidden) throttles rendering so VHP's controls never paint — the usual
  // cause of a blank pull. connect() already called bringToFront(); this confirms it took.
  try {
    const pgs = context.pages();
    const urls = pgs.map((p) => { try { return (p.url() || '').slice(0, 70); } catch (_) { return '?'; } });
    const vis = await page.evaluate(() => document.visibilityState).catch(() => '?');
    console.log(`  🪟 tabs open: ${pgs.length}; driving: ${urls[0] || '(blank)'}; visibility=${vis}`);
    if (pgs.length > 1) console.log(`  🪟 other tabs: ${JSON.stringify(urls.slice(1))}`);
  } catch (_) { /* diag best-effort */ }

  // DIAG: record EVERY VHP API call (method + URL + body). The report/prepare requests
  // carry NO filter params, so VHP must hold the segment filter server-side; this shows
  // whether unticking a segment fires a server update, and what SEARCH actually sends.
  const reqLog = [];
  context.on('request', (req) => {
    try {
      const u = req.url();
      if (/fcast|segment|filter|criteria|report|rest|search|vhpss|occupan/i.test(u) &&
          !/\.(js|css|png|jpe?g|svg|gif|woff2?|ico|map)(\?|$)/i.test(u)) {
        reqLog.push({ m: req.method(), u, b: req.postData() || '' });
      }
    } catch (_) { /* ignore */ }
  });

  let saved = false;
  let savedFile = null;
  let rejected = false;    // set if the period gate refuses a wrong-window capture
  let prepareMeta = {};
  let filterTag = null;
  let periodOk = null;     // month-picker set+verify result (null = unknown / not tried)
  let segmentNet = null;   // segment-untick result (null = no segment filter, true = NET committed, false = stayed GROSS/ALL)
  // The month this report's window MUST start at (e.g. January for calendar_year),
  // or null if the report has no month filter.
  const periodTarget = (report.filters && report.filters.monthPicker)
    ? monthTarget(report.filters.monthPicker, EFFECTIVE_TODAY)
    : null;
  // We capture EVERY /vhpFOR/annualFcast response from page load on (armed = true) and
  // choose the right one later, in pickBestHit. VHP fires this endpoint many times while
  // the filters settle: the default-month auto-load, the segment picker reselecting "All"
  // (ALL segments -> a higher room count), each untick, each checkbox, and finally SEARCH
  // — and SEARCH itself can re-submit with the segment set back to All. So the LAST
  // response is NOT reliably the filtered one; the 2026-12 BKDS/BKDU corruption (403 rooms
  // / 72.22% saved vs the on-screen 368 / 65.95%) is an all-segments response winning even
  // with no race. Instead of trusting arrival order, we keep every response and, once the
  // traffic goes quiet, pick the one whose Dec room count matches the settled on-screen
  // grid (net of COMPLIMENT / HOUSE USE), falling back to the smallest in-window count.
  // The period gate still drops any wrong-month response before it can be saved.
  let armed = true;
  const hits = [];         // every capture-URL response seen: { text, at, fp, payload }
  let lastHitAt = 0;       // when the most recent one arrived (ms) — for the quiet-settle check

  // Parse + period-gate + write the captured CSV. Called once the capture has settled.
  const saveCapture = (text) => {
    if (saved || rejected) return;
    console.log(`  ✅ captured data (${text.length} chars)`);
    const json = JSON.parse(text);
    const { csv, months } = report.parse(json);

    // PERIOD GATE (mirrors the production scraper's period_required). The dashboard
    // keys section B by month NAME and the CSV carries no year, so an import is only
    // correct if the window actually STARTS at the intended month. VHP's month filter
    // is flaky; when it fails VHP returns its current-month default window. Verify
    // against the data VHP ACTUALLY returned — never save (under the normal name) or
    // upload a wrong one.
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
    // calendar-year export is "..._012026.csv". (Safe now that the window above is
    // verified to actually start at that month.)
    const monthTagStr = filterTag || prepareMeta.fromMonth || stamp();
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    savedFile = path.join(OUTPUT_DIR, `${report.key}_${hotel.code}_${monthTagStr}.csv`);
    fs.writeFileSync(savedFile, '﻿' + csv, 'utf8'); // BOM so Excel reads UTF-8
    saved = true;
    console.log(`  💾 saved: ${savedFile}`);
  };

  // Pull the Dec (first-month) "Room Occupied" + "Occupancy (%)" and the window-start
  // month out of a captured response, by running it through the SAME parser the save uses.
  // Returns null if the body isn't the forecast JSON (e.g. a Prepare/setup response).
  const fingerprint = (text) => {
    try {
      const { csv, months } = report.parse(JSON.parse(text));
      const lines = String(csv).split(/\r?\n/);
      const roomLine = lines.find((l) => /^room occupied,/i.test(l));
      const occLine = lines.find((l) => /^occupancy \(%\),/i.test(l));
      const decRooms = roomLine ? Math.round(parseFloat(roomLine.split(',')[1])) : null;
      const occ = occLine ? occLine.split(',')[1] : null;
      return { decRooms, occ, month0: months && months[0], csv, months };
    } catch (_) { return null; }
  };

  // Read the first-month "Room Occupied" value straight off the settled on-screen grid.
  // The grid is the source of truth the user trusts (368, net of COMPLIMENT/HOUSE USE),
  // so we use it to pick the matching captured response. Best-effort — returns null if the
  // grid can't be read, and pickBestHit then falls back to the smallest in-window count.
  // Dump EVERY "Room Occupied" row in the page (there may be a hidden all-segments table
  // behind the visible filtered one) with its first-month value and whether it's visible,
  // plus what the Segment Code field shows. This tells us whether the scraper's own screen
  // is 368 (untick worked on the grid) or 403 (untick didn't take) — the crux of the bug.
  const readGridDiag = async () => {
    try {
      return await page.evaluate(() => {
        const toNum = (t) => parseFloat(String(t).replace(/,/g, ''));
        const isNum = (t) => /^-?[\d,]+(\.\d+)?$/.test(String(t).trim());
        const isVisible = (el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return false;
          const st = getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
        };
        const firstNum = (label) => {
          const row = label.closest('tr');
          let nums = [];
          if (row) {
            nums = Array.from(row.querySelectorAll('td,th')).map((c) => c.textContent.trim()).filter(isNum).map(toNum);
          } else {
            let sib = label.nextElementSibling, g = 0;
            while (sib && g++ < 20) { const t = sib.textContent.trim(); if (isNum(t)) nums.push(toNum(t)); sib = sib.nextElementSibling; }
          }
          return nums.length ? Math.round(nums[0]) : null;
        };
        const labels = Array.from(document.querySelectorAll('td,th,div,span,p')).filter(
          (el) => el.children.length === 0 && el.textContent && el.textContent.trim() === 'Room Occupied'
        );
        const rows = labels.map((el) => ({ value: firstNum(el), visible: isVisible(el) }));
        let segText = '';
        const seg = document.querySelector("[data-cy='dropdown-segment-code']");
        if (seg) segText = (seg.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 400);
        return { rows, segText };
      });
    } catch (_) { return { rows: [], segText: '' }; }
  };

  // Choose which captured response to save. Among responses that PARSE and pass the
  // period gate (right window), prefer the one whose Dec room count equals the on-screen
  // grid; if the grid can't be read, take the SMALLEST count (fully net of COMPLIMENT /
  // HOUSE USE). This is immune to response ordering, late all-segments responses, and a
  // SEARCH that re-broadens to All — the defects that produced 403/72.22 instead of
  // 368/65.95. Returns the chosen body text, or null if nothing usable was captured.
  const pickBestHit = async () => {
    const parsed = hits.filter((h) => h.fp && h.fp.decRooms != null);
    if (!parsed.length) {
      console.log('  (pick) no parseable forecast response captured.');
      return hits.length ? hits[hits.length - 1].text : null;
    }
    const inWindow = parsed.filter((h) => {
      if (!(report.periodRequired && periodTarget)) return true;
      return windowStatus(periodTarget.month, monthNameToNum(h.fp.month0), periodOk).ok;
    });
    const pool = inWindow.length ? inWindow : parsed;

    const diag = await readGridDiag();
    const visRow = diag.rows.find((r) => r.visible && r.value != null);
    const anyRow = diag.rows.find((r) => r.value != null);
    const dom = visRow ? visRow.value : (anyRow ? anyRow.value : null);
    console.log(`  (pick) grid "Room Occupied" rows (value/visible): ${JSON.stringify(diag.rows)}`);
    console.log(`  (pick) Segment Code field shows: "${diag.segText}"`);
    console.log(`  (pick) on-screen (visible) Dec "Room Occupied" = ${dom == null ? 'unreadable' : dom}`);
    console.log(`  (pick) captured in-window Dec room counts: ${pool.map((h) => h.fp.decRooms).join(', ') || '(none)'}`);

    let chosen = null, why = '';
    if (dom != null) {
      chosen = pool.find((h) => h.fp.decRooms === dom);
      if (chosen) why = `matches the on-screen grid (${dom})`;
    }
    if (!chosen) {
      chosen = pool.reduce((a, b) => (b.fp.decRooms < a.fp.decRooms ? b : a));
      why = dom != null
        ? `no captured response equals the grid's ${dom}; using the smallest in-window count (${chosen.fp.decRooms})`
        : `grid unreadable; using the smallest in-window count (${chosen.fp.decRooms})`;
    }
    console.log(`  (pick) chose Dec rooms=${chosen.fp.decRooms}, occ=${chosen.fp.occ} — ${why}`);
    if (dom != null && chosen.fp.decRooms !== dom) {
      console.log('  ⚠️  saved numbers do NOT match the on-screen grid — the correct filtered');
      console.log('      response never arrived as /vhpFOR/annualFcast. Please paste this log.');
    }

    // NET-ONLY GATE. Some reports (the yearly-forecast feeds) MUST exclude COMPLIMENT /
    // HOUSE USE — the dashboard needs NET occupancy (368/65.95), never GROSS (403/72.22).
    // If the Segment Code untick never committed, VHP returns GROSS; refuse to save it so
    // the main flow can re-apply the filter and retry rather than upload a wrong number.
    // Two independent signals: (1) segmentNet===false — applyFilters read the committed
    // field and it is still ALL / still lists an excluded segment; (2) the on-screen
    // Segment Code field itself still shows "All" or an excluded token.
    const needNet = !!(report.filters && report.filters.segmentUntick && report.filters.segmentUntick.length);
    if (needNet) {
      const excl = report.filters.segmentUntick.map((s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ''));
      const segNorm = (diag.segText || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const fieldGross = /^all\b/i.test((diag.segText || '').trim()) || excl.some((t) => t && segNorm.includes(t));
      if (segmentNet === false || fieldGross) {
        console.log(`  ⛔ (pick) Segment Code untick did NOT commit (segmentNet=${segmentNet}, fieldGross=${fieldGross}); field="${diag.segText}".`);
        console.log('      Refusing to save GROSS numbers — the main flow will re-apply the untick and retry.');
        return null;
      }
      // The settled grid IS the source of truth (the user confirmed the on-screen 368 is correct).
      // If we couldn't capture a JSON response that matches it, do NOT save the mismatched (stale
      // gross) one — refuse so the main flow retries / quarantines rather than upload 405 for 368.
      if (dom != null && chosen.fp.decRooms !== dom) {
        console.log(`  ⛔ (pick) captured ${chosen.fp.decRooms} but the settled grid shows ${dom} — the NET response`);
        console.log('      was not captured in time. Refusing to save a value that disagrees with the screen.');
        return null;
      }
      console.log('  ✅ (pick) NET confirmed — COMPLIMENT / HOUSE USE excluded AND the saved count matches the grid.');
    }

    return chosen.text;
  };

  // DIAG: show the segment filter the SCRAPER actually sends VHP. VHP sets up the report
  // in the Prepare POST and fetches it from annualFcast; the segment list lives in one of
  // those request bodies. If it still contains COMPLIMENT / HOUSE USE (or an "all" flag),
  // the untick never bound; if it excludes them yet the data is 403, VHP is ignoring it.
  const logPayload = (tag, resp) => {
    try {
      const u = resp.url();
      const q = u.includes('?') ? u.slice(u.indexOf('?') + 1) : '(no query string)';
      console.log(`  🔎 ${tag} GET params: ${decodeURIComponent(q).replace(/\s+/g, ' ').slice(0, 1400)}`);
    } catch (_) { /* ignore */ }
    try {
      const pd = resp.request().postData();
      if (pd) console.log(`  🔎 ${tag} POST body: ${String(pd).replace(/\s+/g, ' ').slice(0, 1400)}`);
    } catch (_) { /* no body */ }
  };

  context.on('response', async (resp) => {
    const url = resp.url();
    if (report.capturePrepare && url.includes(report.capturePrepare)) {
      logPayload('PREPARE', resp);
      try {
        const j = JSON.parse(await resp.text());
        prepareMeta = report.metaFromPrepare ? report.metaFromPrepare(j) : {};
      } catch (_) { /* ignore */ }
    }
    if (saved || rejected || !armed) return;
    if (url.includes(report.captureUrl) && !(report.excludeUrl && url.includes(report.excludeUrl))) {
      try {
        const text = await resp.text();
        lastHitAt = Date.now();
        let payload = '';
        try { payload = resp.request().postData() || ''; } catch (_) { /* no body */ }
        const fp = fingerprint(text);
        hits.push({ text, at: lastHitAt, fp, payload });
        // Print each response's identity so a SINGLE run shows the whole sequence: how many
        // times VHP fired, the window each covers, and the room count each carries. The
        // all-segments responses read ~403/72.22; the correct filtered one 368/65.95.
        console.log(
          `  ↻ report response (${text.length} chars)` +
          (fp && fp.decRooms != null
            ? ` — Dec rooms=${fp.decRooms}, occ=${fp.occ}, window starts ${fp.month0 || '?'}`
            : ' — (not parseable as the forecast JSON)')
        );
        logPayload('annualFcast', resp);
      } catch (_) { /* body not available as text yet — ignore */ }
    }
  });

  // Wait until the capture traffic has been quiet for `quietMs` (so every response for the
  // settled screen has arrived), then let pickBestHit choose which one to write. Proceeds
  // after `timeoutMs` even if traffic never fully settles. No-op if nothing was captured.
  const finalizeCapture = async (quietMs = 1500, timeoutMs = 25000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !saved && !rejected) {
      if (hits.length && Date.now() - lastHitAt >= quietMs) break;
      await page.waitForTimeout(250);
    }
    if (saved || rejected) return;
    const best = await pickBestHit();
    if (best) {
      try { saveCapture(best); } catch (e) { console.log('  ⚠️  capture/parse/save error:', e.message); }
    }
  };

  // A one-line signature of the on-screen occupancy grid: the visible Dec "Room Occupied".
  // Used to detect VHP's gross->net re-render after SEARCH (the value changes 405 -> 368).
  const gridSig = async () => {
    const d = await readGridDiag();
    const vis = d.rows.find((r) => r.visible && r.value != null);
    const any = d.rows.find((r) => r.value != null);
    const v = vis ? vis.value : (any ? any.value : null);
    return v == null ? null : v;
  };

  // After SEARCH, wait until the grid has CHANGED from its pre-search value (the filtered
  // re-render landed) AND then stopped changing — so we read the NET numbers (368), not the
  // stale GROSS ones (405) still on screen while VHP's filtered XHR is in flight. This is the
  // fix for "the screen later shows 368 but the scraper saved 405": the scraper read too early.
  // Ported from the reference Python scraper's wait_for_report_stable. baseline=null means
  // "already changed"; on timeout it returns the latest value and lets the capture proceed.
  const waitForGridStable = async (baseline, { timeout = 45000, minWait = 3500, settle = 3000 } = {}) => {
    const start = Date.now();
    let changed = baseline == null;
    let lastSig = null, stableSince = null;
    while (Date.now() - start < timeout) {
      const sig = await gridSig();
      if (sig == null) { // grid momentarily empty mid-re-render — don't hang on it
        if (Date.now() - start >= minWait + 5000) return lastSig;
        lastSig = null; stableSince = null;
        await page.waitForTimeout(500);
        continue;
      }
      if (!changed) {
        if (sig !== baseline) { changed = true; }                 // filtered search visibly re-rendered
        else if (Date.now() - start >= minWait) { changed = true; } // net == gross: nothing to wait for
        else { lastSig = sig; await page.waitForTimeout(500); continue; }
      }
      if (sig === lastSig) {
        if (stableSince == null) stableSince = Date.now();
        if (Date.now() - start >= minWait && Date.now() - stableSince >= settle) return sig;
      } else {
        stableSince = null; // still changing -> reset the calm timer
      }
      lastSig = sig;
      await page.waitForTimeout(500);
    }
    return lastSig;
  };

  await page.goto(report.url, { waitUntil: 'domcontentloaded' });

  // Wait for VHP's re-auth to settle; log in inline if the session is gone. Unattended,
  // ensureLoggedIn returns false instead of hanging on a prompt — skip this hotel cleanly.
  if (!(await ensureLoggedIn(page, report, hotel))) {
    await browser.close().catch(() => {});
    return { ok: false, reason: 'login-required' };
  }

  // Wait for the Vue/Quasar REPORT BODY to mount before touching filters. goto fires
  // 'domcontentloaded' before the SPA paints its controls; on a cold / blank re-attached
  // window the filter panel, month picker, checkboxes, Segment field and even the SEARCH
  // button are simply not in the DOM yet. Applying filters then finds NOTHING (no panel /
  // no month / no segment / no buttons) and the whole pull is wasted — and an unattended
  // morning run would silently skip the upload. Wait for a report-body control (the SEARCH
  // button, or a known filter / grid element — NOT a shell element that exists on a blank
  // page); if none appears, hard-reload once (re-auth if the reload bounced us to login).
  // Scan EVERY frame (top + any iframe) for a report-body control, so controls living in
  // VHP's /VHPWebBased1 iframe still count as "ready" and we don't reload needlessly.
  const reportUiReady = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    const probe = () => {
      const hasSearch = [...document.querySelectorAll('button')]
        .some((b) => /search|recherch/i.test(b.textContent || ''));
      const hasCtrl = document.querySelector(
        "[data-cy='dropdown-segment-code'], [data-cy='field-month'], [data-cy='field-date'], .q-checkbox, .q-table__container, .vc-day"
      );
      return hasSearch || !!hasCtrl;
    };
    while (Date.now() < deadline) {
      for (const f of page.frames()) {
        if (await f.evaluate(probe).catch(() => false)) return true;
      }
      await page.waitForTimeout(500);
    }
    return false;
  };
  if (await reportUiReady(30000)) {
    console.log('  ✓ report UI ready');
  } else {
    console.log('  ⏳ report controls did not render (SPA not mounted) — hard-reloading once...');
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    if (!(await ensureLoggedIn(page, report, hotel))) {
      await browser.close().catch(() => {});
      return { ok: false, reason: 'login-required' };
    }
    console.log(await reportUiReady(30000)
      ? '  ✓ report UI ready (after reload)'
      : '  ⚠️  report controls STILL missing after reload — VHP may be slow or the window is in a bad state; proceeding (the safety gates will refuse bad data).');
  }
  await page.waitForTimeout(1000); // let Quasar finish laying the controls out

  // DIAG: dump the FRAME TREE and where the report controls actually live. VHP's report app
  // is served from /VHPWebBased1 while the page URL is /fr/report/... — two app bases, which
  // usually means the report renders inside an IFRAME. Playwright's page.* selectors only
  // search the TOP frame, so they'd find nothing even though the report paints fine. This
  // says definitively whether the controls are in a child frame (and which), or the page is
  // simply erroring/empty (top body text).
  try {
    const frames = page.frames();
    console.log(`  🔬 frames: ${frames.length}`);
    for (const f of frames) {
      let furl = '?'; try { furl = (f.url() || '').slice(0, 90); } catch (_) { /* detached */ }
      const c = await f.evaluate(() => ({
        btn: document.querySelectorAll('button').length,
        qfield: document.querySelectorAll('.q-field').length,
        qcheck: document.querySelectorAll('.q-checkbox').length,
        datacy: document.querySelectorAll('[data-cy]').length,
        iframe: document.querySelectorAll('iframe').length,
      })).catch(() => null);
      console.log(`     [frame] ${JSON.stringify(furl)} -> ${c ? JSON.stringify(c) : '(evaluate failed)'}`);
    }
    const body = await page.evaluate(() => ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').trim().slice(0, 200)).catch(() => '');
    console.log(`  🔬 top-frame body text: ${JSON.stringify(body) || '(empty)'}`);
  } catch (e) { console.log('  🔬 frame diag error:', e.message); }

  // Apply the report's filters (month picker, checkboxes, Segment Code untick) BEFORE
  // clicking SEARCH. We capture every /vhpFOR/annualFcast response the filters trigger
  // (including the all-important segment-untick response, which carries the FILTERED
  // numbers); pickBestHit later keeps the one matching the settled on-screen grid and the
  // period gate drops wrong-month ones, so VHP's default-month auto-load can't be saved.
  if (report.filters) {
    try {
      const res = await applyFilters(page, report.filters, EFFECTIVE_TODAY);
      filterTag = res.monthTag;
      periodOk = res.periodOk;
      segmentNet = res.segmentNet;
    } catch (e) {
      periodOk = false; // filters threw -> treat the window as unverified; the data gate still checks it
      console.log('  ⚠️  filter error (the window will be checked against the data):', e.message);
    }
    // No drain / no re-arm here (armed has been true since page load). We deliberately KEEP
    // the filter-change responses: the segment untick fires /vhpFOR/annualFcast with the
    // FILTERED segment set — that is the response carrying the correct net numbers, and
    // VHP's SEARCH can re-broaden to All. pickBestHit sorts them out after the grid settles.
    await page.waitForTimeout(500);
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
    // A report may raise these for a HEAVY query (e.g. the monthly Arrival Guest feed,
    // searchTimeout/downloadTimeout 300s) that VHP takes minutes to build and export.
    const searchTimeout = report.searchTimeout || 20000;
    await page.locator('.q-table__container').first().waitFor({ state: 'visible', timeout: searchTimeout }).catch(() => {});
    await page.waitForTimeout(3000);
    try {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      const dest = path.join(OUTPUT_DIR, `${report.key}_${hotel.code}_${stamp()}.csv`);
      const { path: file, size } = await downloadCsv(page, dest, { timeout: report.downloadTimeout || 30000, log: (m) => console.log('  ' + m) });
      console.log(`  💾 saved native CSV: ${file} (${size} bytes)`);
      await browser.close().catch(() => {});
      return { ok: true, file };
    } catch (e) {
      console.log('  ⚠️  export failed:', e.message);
      await browser.close().catch(() => {});
      return { ok: false, reason: 'export-failed' };
    }
  }

  // Trigger the report, then write the FINAL settled response (not an earlier,
  // not-yet-filtered one). finalizeCapture waits for the capture traffic to go quiet.
  //
  // NET-ONLY reports (the yearly-forecast feeds exclude COMPLIMENT / HOUSE USE) must never
  // save GROSS numbers. pickBestHit returns null when the Segment Code untick didn't commit,
  // so finalizeCapture saves nothing; we then re-apply the untick and SEARCH again. After a
  // few tries we quarantine (rejected) rather than upload 403/72.22 instead of 368/65.95.
  if (!saved && !rejected) {
    const needNet = !!(report.filters && report.filters.segmentUntick && report.filters.segmentUntick.length);
    const maxTries = needNet ? 2 : 1;
    for (let attempt = 1; attempt <= maxTries && !saved && !rejected; attempt++) {
      if (attempt > 1) {
        console.log(`  ↻ NET not confirmed — re-unticking Segment Code, then SEARCH again (attempt ${attempt}/${maxTries})...`);
        // Surgical: re-run ONLY the segment untick (the one flaky step). Don't re-touch the
        // month picker/checkboxes — those were already set+verified and re-setting a flaky
        // month picker could needlessly flip periodOk.
        try { segmentNet = await segmentUntick(page, report.filters.segmentUntick); }
        catch (e) { console.log('  ⚠️  re-untick error:', e.message); }
        await page.waitForTimeout(500);
      }
      // Snapshot the (stale / gross) grid value BEFORE SEARCH, then drop every response captured
      // during filter setup — so we settle on SEARCH's FRESH render. After SEARCH, VHP shows the
      // previous (gross) numbers for a beat before its filtered XHR replaces them NET; we must
      // wait for that gross->net swap to land and settle before reading, or we save 405 not 368.
      const baseline = await gridSig();
      hits.length = 0;
      const clicked = await tryClickSearch(page);
      console.log(clicked
        ? `  → clicked SEARCH (grid before = ${baseline}); waiting for the gross→net re-render to settle...`
        : '  → could not find SEARCH automatically.');
      const settled = await waitForGridStable(baseline);
      console.log(`  ⏳ grid settled at Dec "Room Occupied" = ${settled}`);
      await finalizeCapture();
    }

    // NET GATE: a net-only report that never captured net numbers (grid-matched) must NOT be
    // saved. pickBestHit returns null on a gross/mismatched capture, so saved stays false here.
    if (needNet && !saved && !rejected) {
      rejected = true;
      console.log('  ⛔ REJECTED: could not capture a NET forecast that matches the settled on-screen grid');
      console.log('     (the Segment Code untick did not take, or the net re-render never landed). Not saving a');
      console.log('     normal CSV, so nothing wrong can be uploaded. Re-run when VHP is responsive.');
    }

    // DIAG: save a picture of the scraper's OWN screen right after the pull, so we can see
    // whether the segment untick actually took effect for the scraper (368) or not (403).
    try {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      const shot = path.join(OUTPUT_DIR, `_diag_${report.key}_${hotel.code}_${stamp()}.png`);
      await page.screenshot({ path: shot });
      console.log(`  📸 scraper screen saved: ${shot}`);
    } catch (_) { /* screenshot is best-effort */ }
    // DIAG: dump the recorded VHP API calls — look for a POST that carries the segment
    // list (the server-side filter update) and see what SEARCH itself sends.
    console.log(`  🧾 VHP API calls during this pull (${reqLog.length} recorded, showing last 30):`);
    for (const r of reqLog.slice(-30)) {
      const p = r.u.replace(/^https?:\/\/[^/]+/, '');
      console.log(`     ${r.m} ${p.slice(0, 170)}${r.b ? '  body=' + r.b.replace(/\s+/g, ' ').slice(0, 500) : ''}`);
    }
  }

  // Manual fallback: let the user click SEARCH themselves — only when a human is here.
  // Unattended we never block; we fall through to the "no data" result below.
  if (!saved && !rejected && INTERACTIVE) {
    console.log('  Set the filters and click SEARCH in the browser window,');
    await waitForEnter('  then press ENTER here...');
    await finalizeCapture(1200, 12000);
  }

  // Disconnect but LEAVE THE WINDOW OPEN. Over CDP, browser.close() only drops the
  // connection — the Chrome process stays up, still logged in, ready for next time.
  await browser.close().catch(() => {});
  if (saved) return { ok: true, file: savedFile };
  if (rejected) { console.log('  ❌ data was rejected by a safety gate (wrong period or non-net) — not saved for upload.'); return { ok: false, reason: 'gate-rejected' }; }
  console.log('  ❌ no data captured.');
  return { ok: false, reason: 'no-data' };
}

// Classify VHP's q-table render as a cheap optimization for emptyOk CSV pulls — NOT the
// source of truth (the CSV export re-queries server-side, so it's correct even mid-render).
// Returns > 0 when real data rows (Quasar <tr class="q-tr">) are present; 0 ONLY on a
// high-confidence empty signal (an explicit "no data" message, English or French); and -1
// when ambiguous (no grid yet, or no rows and no marker — possibly still loading). The
// caller short-circuits to "empty" ONLY on 0, so a slow-rendering grid (-1) still exports
// and can never be silently under-counted; a truly-empty grid with no marker just falls
// through to the export's fast-fail. Biased hard AWAY from a false empty.
async function countGridRows(page) {
  try {
    const container = page.locator('.q-table__container').first();
    if (!(await container.count())) return -1;
    const qtr = await container.locator('tbody tr.q-tr').count();
    if (qtr > 0) return qtr;
    const txt = ((await container.innerText().catch(() => '')) || '').toLowerCase();
    if (/no data|no matching|no record|aucune donn|pas de donn/.test(txt)) return 0;
    return -1; // ambiguous — do NOT treat as empty; let the export decide
  } catch (_) { return -1; }
}

// JSON-FEED mode (reservation / departure): walk the report's sub-pulls, each on its
// own VHP page with its own filters, capturing either an intercepted JSON response
// ('json') or a native CSV export read into rows ('csv'). Then the report's build()
// aggregates them into the dashboard JSON payload. A required sub-pull whose window
// can't be verified aborts the feed (no wrong-window upload); an `optional` sub-pull
// that fails is left empty (best-effort), mirroring the Python's pickups handling.
async function runJsonFeedHotel(hotel, report) {
  console.log(`\n################  ${hotel.code}  —  ${report.name}  ################`);
  if (await cdpAlive(hotel.port)) {
    console.log(`  🔗 re-attaching to the live window for ${hotel.code} (port ${hotel.port})`);
  } else {
    console.log(`  🪟 opening a persistent window for ${hotel.code} (port ${hotel.port})...`);
    await spawnDetached(hotel, report.jsonFeed.subpulls[0].url, { index: hotels.indexOf(hotel) });
  }
  const { browser, context, page } = await connect(hotel);

  const sub = {};
  let loggedIn = false;
  try {
    for (const sp of report.jsonFeed.subpulls) {
      console.log(`\n  ── sub-pull: ${sp.key} (${sp.mode})  ${sp.url}`);
      await page.goto(sp.url, { waitUntil: 'domcontentloaded' }).catch((e) => console.log('  goto:', e.message));
      if (!loggedIn) {
        if (!(await ensureLoggedIn(page, { url: sp.url }, hotel))) {
          await browser.close().catch(() => {});
          return { ok: false, reason: 'login-required' };
        }
        loggedIn = true;
      }
      else await page.waitForTimeout(2500);

      // Row-window json pull (departure): the page fires the data call (telop1List) several
      // times — a wider "in-house" snapshot on load, then a scoped set once the view switch
      // and date are applied. Arm the capture BEFORE filters so no scoped call is missed,
      // and gate each response by its LATEST row date: accept only one whose newest
      // departure is within the view's upper bound (<= today+toDays), so the stale wider
      // snapshot is rejected rather than miscounted. The handler keeps the last in-bound
      // response, so a settle after SEARCH lets the final (To-Date) response win.
      let rwHandler = null;
      const rw = (sp.mode === 'json' && sp.rowWindow)
        ? (() => { const b = new Date(EFFECTIVE_TODAY); b.setDate(b.getDate() + sp.rowWindow.toDays); return { boundIso: isoDate(b), chosen: null, sawWide: false, sawEmpty: false }; })()
        : null;
      if (rw) {
        rwHandler = async (resp) => {
          try {
            if (!resp.url().includes(sp.captureUrl)) return;
            const j = JSON.parse(await resp.text());
            const rows = getPath(j, sp.rowsPath) || [];
            if (!rows.length) { rw.sawEmpty = true; return; }
            let maxIso = '';
            for (const r of rows) { const d = String(r[sp.rowWindow.dateKey] || '').slice(0, 10); if (d > maxIso) maxIso = d; }
            if (maxIso && maxIso <= rw.boundIso) rw.chosen = j;  // scoped to the view's window
            else rw.sawWide = true;                              // wider/stale snapshot -> ignore
          } catch (_) { /* body not ready / not json */ }
        };
        context.on('response', rwHandler);
      }

      // Filters first; periodOk tells us whether the window was positively verified.
      let periodOk = null;
      try { periodOk = (await applyFilters(page, sp.filters, EFFECTIVE_TODAY)).periodOk; }
      catch (e) { periodOk = false; console.log('  ⚠️  filter error:', e.message); }

      const bail = (reason) => {
        if (rwHandler) { context.off('response', rwHandler); rwHandler = null; }
        if (sp.optional) { console.log(`  ⚠️  ${sp.key}: ${reason} — skipping (best-effort)`); sub[sp.key] = { rows: [], skipped: reason }; return 'skip'; }
        console.log(`  ⛔ ${sp.key}: ${reason} — aborting feed`); return 'abort';
      };

      if (sp.periodRequired && periodOk !== true) {
        const act = bail(`period not verified (periodOk=${periodOk})`);
        if (act === 'skip') continue;
        await browser.close().catch(() => {});
        return { ok: false, reason: `period-unverified:${sp.key}` };
      }

      if (rw) {
        // Capture already running (armed before filters). Nudge a fresh scoped call via
        // SEARCH, wait for the first in-bound response, then settle so a later (To-Date)
        // response can override it — the last in-bound response reflects the final filters.
        const clicked = await tryClickSearch(page);
        console.log(clicked ? '  → clicked SEARCH, waiting for scoped data...' : '  → no SEARCH button (auto-load), waiting for scoped data...');
        for (let i = 0; i < 50 && !rw.chosen; i++) await page.waitForTimeout(500); // up to ~25s
        await page.waitForTimeout(2500); // let a later (final-filter) response win
        if (rwHandler) { context.off('response', rwHandler); rwHandler = null; }

        if (!rw.chosen) {
          if (sp.emptyOk && rw.sawEmpty) {
            console.log(`  ✅ ${sp.key}: scoped query returned 0 rows -> empty day (0)`);
            sub[sp.key] = { rows: [], empty: true };
            continue;
          }
          const act = bail(rw.sawWide
            ? 'only a wider/stale snapshot seen — the view/date filter did not scope the data call'
            : 'no data captured');
          if (act === 'skip') continue;
          await browser.close().catch(() => {});
          return { ok: false, reason: `capture:${sp.key}` };
        }
        const rows = getPath(rw.chosen, sp.rowsPath) || [];
        console.log(`  ✅ ${sp.key}: captured ${rows.length} row(s), latest ${sp.rowWindow.dateKey} <= ${rw.boundIso}`);
        sub[sp.key] = { rows, json: rw.chosen };
      } else if (sp.mode === 'json') {
        const want = sp.filters && sp.filters.period ? resolveRange(sp.filters.period, EFFECTIVE_TODAY) : null;
        let latest = null;
        const handler = async (resp) => {
          try { if (resp.url().includes(sp.captureUrl)) latest = JSON.parse(await resp.text()); } catch (_) { /* not json yet */ }
        };
        context.on('response', handler); // armed BEFORE search, keeps the LATEST match
        const clicked = await tryClickSearch(page);
        console.log(clicked ? '  → clicked SEARCH, waiting for data...' : '  → no SEARCH button (auto-load?), waiting for data...');
        // Wait until we have a response whose window COVERS the target (or any
        // response if the sub-pull declares no window to check), then settle briefly.
        let chosen = null;
        for (let i = 0; i < 50 && !chosen; i++) { // up to ~25s
          if (latest) {
            if (!sp.windowKeys) chosen = latest;
            else if (windowCovers(getPath(latest, sp.windowKeys.from), getPath(latest, sp.windowKeys.to), want)) chosen = latest;
          }
          await page.waitForTimeout(500);
        }
        await page.waitForTimeout(1500);
        context.off('response', handler);

        if (!chosen && latest && sp.windowKeys) {
          const f = getPath(latest, sp.windowKeys.from); const t = getPath(latest, sp.windowKeys.to);
          console.log(`  📅 ${sp.key}: captured window ${f}..${t} does NOT cover ${want ? isoDate(want.start) + '..' + isoDate(want.end) : '(n/a)'}`);
          const act = bail('window too narrow (date filter did not stick)');
          if (act === 'skip') continue;
          await browser.close().catch(() => {});
          return { ok: false, reason: `window:${sp.key}` };
        }
        if (!chosen) {
          const act = bail('no data captured');
          if (act === 'skip') continue;
          await browser.close().catch(() => {});
          return { ok: false, reason: `no-capture:${sp.key}` };
        }
        const rows = getPath(chosen, sp.rowsPath) || [];
        if (sp.windowKeys) console.log(`  📅 ${sp.key}: window ${getPath(chosen, sp.windowKeys.from)}..${getPath(chosen, sp.windowKeys.to)} OK`);
        console.log(`  ✅ ${sp.key}: captured ${rows.length} row(s)`);
        sub[sp.key] = { rows, json: chosen };
      } else if (sp.mode === 'csv') {
        const clicked = await tryClickSearch(page);
        console.log(clicked ? '  → clicked SEARCH, loading the table...' : '  → could not find SEARCH automatically.');
        await page.locator('.q-table__container').first().waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(3000);

        // Empty-grid guard for emptyOk pulls: VHP's CSV export does nothing on an empty
        // table, so a blind export would wait out the whole download timeout and then
        // throw. For a sub-pull where an empty grid is a legitimate zero (e.g. no
        // departures expected tomorrow), detect it and record rows=[] instead — WITHOUT
        // a `.skipped` marker, so build() sees a view that ran and genuinely found 0.
        if (sp.emptyOk) {
          const n = await countGridRows(page);
          if (n === 0) {
            console.log(`  ✅ ${sp.key}: grid empty (0 rows) — recording 0, skipping export`);
            sub[sp.key] = { rows: [], empty: true };
            continue;
          }
          if (n > 0) console.log(`  (grid) ${sp.key}: ~${n} data row(s) detected`);
        }

        try {
          fs.mkdirSync(OUTPUT_DIR, { recursive: true });
          const dest = path.join(OUTPUT_DIR, `${report.key}_${sp.key}_${hotel.code}_${stamp()}.csv`);
          // emptyOk pulls fail fast: an empty grid never produces a download, so don't
          // sit on the full 30s — a short wait then fall through to the empty handling.
          const dlTimeout = sp.emptyOk ? 15000 : 30000;
          const { path: file, size } = await downloadCsv(page, dest, { timeout: dlTimeout, log: (m) => console.log('  ' + m) });
          const rows = readCsvRows(fs.readFileSync(file, 'utf8'));
          const header = Object.keys(rows[0] || {});
          console.log(`  ✅ ${sp.key}: CSV ${rows.length} row(s), ${size} bytes`);
          console.log(`     header: ${JSON.stringify(header.slice(0, 14))}`);
          sub[sp.key] = { rows, file };
        } catch (e) {
          // For an emptyOk pull, an absent/failed download most likely means the grid was
          // empty after all (the row-count guard missed it) — record 0 rather than abort.
          if (sp.emptyOk) {
            console.log(`  ✅ ${sp.key}: no CSV download (${e.message}) — treating as empty (0 rows)`);
            sub[sp.key] = { rows: [], empty: true };
            continue;
          }
          const act = bail(`export failed (${e.message})`);
          if (act === 'skip') continue;
          await browser.close().catch(() => {});
          return { ok: false, reason: `export-failed:${sp.key}` };
        }
      }
    }
  } catch (e) {
    console.log('  ⚠️  json-feed error:', e.message);
    await browser.close().catch(() => {});
    return { ok: false, reason: `error:${e.message}` };
  }

  await browser.close().catch(() => {});

  const { payload, summary } = report.jsonFeed.build(sub, { property: hotel.property, today: EFFECTIVE_TODAY });
  // Prefer a feed-provided headline/detail (departure and future feeds); fall back to
  // reservation's arrivals/pickups shape so that feed logs exactly as before.
  if (summary.headline) {
    console.log(`  🧮 ${report.jsonFeed.feed}: ${summary.headline}`);
    for (const line of (summary.detail || [])) console.log(`     ${line}`);
  } else {
    console.log(`  🧮 ${report.jsonFeed.feed}: arrivals=${JSON.stringify(summary.arrivals)}`
      + `  pickups=${summary.pickupAgents} agent(s), ${summary.pickupRoomNights} room-nights`);
    if (summary.inhouseView) console.log(`     in-house arrivals pass: ${summary.inhouseView}`);
    if (summary.topPickups && summary.topPickups.length) {
      console.log(`     top pickups: ${summary.topPickups.map((p) => `${p.agent}:${p.roomNights}RN/${p.reservations}`).join(' | ')}`);
    }
  }
  return { ok: true, payload, summary };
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
      const r = report.jsonFeed ? await runJsonFeedHotel(hotel, report) : await runHotel(hotel, report);
      if (UPLOAD && r.ok) {
        if (r.payload) r.upload = await pushJsonToDashboard(hotel, report, r.payload);
        else if (r.file) r.upload = await pushToDashboard(hotel, report, r.file);
      }
      results.push({ hotel: hotel.code, ...r });
    }
  } finally {
    releaseRunLock();
  }

  console.log('\n=================  SUMMARY  =================');
  for (const r of results) {
    const okDesc = r.file ? '→ ' + path.basename(r.file)
      : (r.summary ? '→ ' + (r.summary.headline || ('arrivals ' + JSON.stringify(r.summary.arrivals))) : '→ ok');
    let line = ` ${r.ok ? '✅' : '❌'} ${r.hotel}  ${r.ok ? okDesc : '(' + (r.reason || 'failed') + ')'}`;
    if (r.upload) line += r.upload.ok ? `  ⇧ uploaded${r.upload.written != null ? ' (' + r.upload.written + ')' : ''}` : `  ⇧ upload failed (${r.upload.reason})`;
    console.log(line);
  }
  console.log('============================================\n');

  // Exit non-zero if any targeted hotel's scrape failed, or (under --upload) its
  // upload failed — so a scheduler can tell a bad run from a good one.
  const allOk = results.every((r) => r.ok && (!r.upload || r.upload.ok));

  // On-demand re-pull (src/poll.js) reads this file to report each job's outcome + written
  // count. Only written when --result-json=<path> is passed; a normal run ignores it.
  if (RESULT_JSON) {
    try {
      const propOf = (code) => (targets.find((h) => h.code === code) || {}).property || null;
      const out = {
        ok: allOk,
        reportKey: REPORT_KEY,
        asOf: AS_OF || null,
        snapshotDate: (report.daily && report.daily.snapshotDate === false) ? null : (SNAPSHOT_DATE || today()),
        results: results.map((r) => ({
          hotel: r.hotel,
          property: propOf(r.hotel),
          file: r.file || null,
          ok: !!r.ok,
          reason: r.ok ? null : (r.reason || 'failed'),
          written: r.upload && r.upload.written != null ? r.upload.written : null,
          upload: r.upload
            ? { ok: !!r.upload.ok, written: r.upload.written != null ? r.upload.written : null, via: r.upload.via || null, reason: r.upload.ok ? null : (r.upload.reason || null) }
            : null,
        })),
      };
      fs.writeFileSync(RESULT_JSON, JSON.stringify(out, null, 2));
    } catch (e) { console.error('could not write --result-json:', e.message); }
  }

  process.exit(allOk ? 0 : 1);
})();
