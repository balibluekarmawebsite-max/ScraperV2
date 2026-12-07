// Keep each hotel's VHP window logged in by refreshing it while no run is active.
//
//   node src/keepalive.js                -> all hotels, refresh every 8 min
//   node src/keepalive.js bkubud         -> just one (or several)
//   node src/keepalive.js --every 6      -> refresh every 6 minutes
//
// VHP logs a window out after a stretch of inactivity. A periodic cache-bypassing
// reload re-contacts VHP with the saved session cookie, resetting that idle timer —
// so the window stays logged in between runs. Start it once (e.g. in its own
// terminal) and leave it running; Ctrl+C to stop.
//
// It is deliberately careful:
//   • it SKIPS a cycle while a run is in progress (run.js holds a lock), and
//   • it never reloads a window that's on the LOGIN page, so it can't wipe a
//     username / CAPTCHA / 2FA you're in the middle of typing.
const hotels = require('../config/hotels');
const { chromium } = require('playwright');
const { cdpAlive, cdpEndpoint } = require('./lib/browser');
const { isRunActive } = require('./lib/lock');

const argv = process.argv.slice(2);
let intervalMin = 8;
const everyIdx = argv.indexOf('--every');
if (everyIdx !== -1) {
  intervalMin = Number(argv[everyIdx + 1]) || intervalMin;
  argv.splice(everyIdx, 2);
}
const FILTER = argv;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = () => new Date().toLocaleTimeString();

async function refreshOne(hotel) {
  if (!(await cdpAlive(hotel.port))) {
    console.log(`   •  ${hotel.code}: no window open — skip`);
    return;
  }
  let browser;
  try {
    browser = await chromium.connectOverCDP(cdpEndpoint(hotel.port));
    const ctx = browser.contexts()[0];
    const page = ctx && ctx.pages()[0];
    if (!page) {
      console.log(`   •  ${hotel.code}: no page — skip`);
      return;
    }
    // Don't disturb a window that's on the login page (a human may be mid-login).
    const url = page.url() || '';
    const hasPwd = (await page.locator('input[type="password"]').first().count().catch(() => 0)) > 0;
    if (/\/login/i.test(url) || hasPwd) {
      console.log(`   •  ${hotel.code}: on the login page — skip (won't disturb a login)`);
      return;
    }
    // Cache-bypassing reload so VHP is really re-contacted (a cached reload might
    // not reset the server-side idle timer).
    const session = await ctx.newCDPSession(page);
    await session.send('Page.reload', { ignoreCache: true });
    console.log(`   ✅ ${hotel.code}: refreshed`);
  } catch (e) {
    console.log(`   •  ${hotel.code}: refresh error (${e.message})`);
  } finally {
    if (browser) await browser.close().catch(() => {}); // disconnect only; window stays open
  }
}

(async () => {
  const targets = FILTER.length ? hotels.filter((h) => FILTER.includes(h.code)) : hotels;
  if (!targets.length) {
    console.error('No matching hotels for:', FILTER.join(', '));
    process.exit(1);
  }

  console.log(`Keep-alive started — ${targets.map((h) => h.code).join(', ')}, every ${intervalMin} min.`);
  console.log('Leave this window running. Press Ctrl+C to stop.\n');

  for (;;) {
    if (isRunActive()) {
      console.log(`[${clock()}] a run is in progress — skipping this refresh cycle`);
    } else {
      console.log(`[${clock()}] refreshing...`);
      for (const hotel of targets) await refreshOne(hotel);
    }
    await sleep(intervalMin * 60 * 1000);
  }
})();
