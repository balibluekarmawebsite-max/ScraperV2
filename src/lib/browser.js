// Shared browser helpers.
//
// Two ways to get a browser for a hotel:
//
//  1. PERSISTENT (preferred) — a Chrome launched DETACHED with its own profile
//     and a DevTools port, so it keeps running after this Node process exits.
//     Runs re-attach to it over CDP (connect) and leave it open, so you log in
//     ONCE and every later run reuses that live, logged-in window.
//       spawnDetached(hotel, url)  -> start/ensure the window
//       connect(hotel)             -> attach Playwright to it
//       cdpAlive(port)             -> is a window already listening?
//
//  2. THROWAWAY (fallback / old login.js) — a normal Playwright window that
//     closes when the script ends.
//       launch(hotelCode)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..', '..');
const PROFILES_DIR = path.join(ROOT, 'profiles');
const OUTPUT_DIR = path.join(ROOT, 'output');

function profileDir(hotelCode) {
  return path.join(PROFILES_DIR, hotelCode);
}

function cdpEndpoint(port) {
  return `http://127.0.0.1:${port}`;
}

// Resolve to true if a CDP-enabled Chrome is already listening on this port.
function cdpAlive(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(`${cdpEndpoint(port)}/json/version`, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Start a DETACHED Chrome for this hotel (own profile + DevTools port) if one
// isn't already running, and wait until its CDP endpoint answers. Because it's
// detached + unref'd, it keeps running after THIS process exits — that's what
// lets the login survive between runs. Returns { already, port }.
async function spawnDetached(hotel, startUrl, { index = 0 } = {}) {
  const { code, port } = hotel;
  if (await cdpAlive(port)) return { already: true, port };

  fs.mkdirSync(profileDir(code), { recursive: true });
  const exe = chromium.executablePath(); // the Chromium that `npx playwright install` fetched
  // Stagger each hotel's window (by its position in the list) so the three don't
  // stack exactly on top of each other — otherwise you only ever see the front one.
  const posX = 30 + index * 140;
  const posY = 30 + index * 60;
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir(code)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1600,940',
    `--window-position=${posX},${posY}`,
    startUrl || 'about:blank',
  ];
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref(); // don't keep Node alive waiting on Chrome, and let Chrome outlive Node

  for (let i = 0; i < 40; i++) { // up to ~20s for the window + CDP to come up
    if (await cdpAlive(port)) return { already: false, port };
    await sleep(500);
  }
  throw new Error(`Chrome for ${code} did not expose DevTools on port ${port}`);
}

// Attach Playwright to the hotel's already-open Chrome over CDP. Returns the
// browser + its default context + first page. Caller should call browser.close()
// when done: over CDP that only DISCONNECTS — the real window stays open.
async function connect(hotel) {
  if (!(await cdpAlive(hotel.port))) {
    throw new Error(`no live window for ${hotel.code} on port ${hotel.port} — run \`node src/open.js\` first`);
  }
  // Global slow-mode: delay EVERY Playwright action (click, type, press) by this many ms, so
  // VHP's slow Quasar controls have time to react to each step. Override with SCRAPER_SLOWMO;
  // 0 disables it. A modest default keeps filter clicks from outrunning VHP's commits.
  const slowMo = Math.max(0, Number(process.env.SCRAPER_SLOWMO) || 120);
  const browser = await chromium.connectOverCDP(cdpEndpoint(hotel.port), { slowMo });
  const context = browser.contexts()[0] || (await browser.newContext());
  const page = context.pages()[0] || (await context.newPage());
  // Bring the attached tab to the FOREGROUND. Over CDP we attach to an existing
  // tab that may be a BACKGROUND tab; Chrome throttles background tabs
  // (document.hidden pauses requestAnimationFrame + throttles timers), and VHP's
  // Quasar report paints its controls via rAF / CSS transitions — so in a hidden
  // tab the XHRs fire (prepareMain16bl) but the filter panel / checkboxes / Segment
  // field / SEARCH button NEVER render, and the whole pull finds nothing. Activating
  // the tab lifts that throttle so the report actually paints.
  await page.bringToFront().catch(() => {});
  return { browser, context, page };
}

// Throwaway window (closes with the script). headless defaults to false so you
// can solve CAPTCHA + 2FA. Used by login.js and as a last-resort fallback.
async function launch(hotelCode, { headless = false } = {}) {
  fs.mkdirSync(profileDir(hotelCode), { recursive: true });
  const context = await chromium.launchPersistentContext(profileDir(hotelCode), {
    headless,
    acceptDownloads: false,
    // A roomy window keeps VHP's left filter panel (month picker, Segment Code,
    // checkboxes) and the SEARCH button on-screen, so filter clicks land.
    viewport: { width: 1600, height: 900 },
    args: ['--window-size=1600,980'],
  });
  const page = context.pages()[0] || (await context.newPage());
  return { context, page };
}

module.exports = {
  launch,
  connect,
  spawnDetached,
  cdpAlive,
  cdpEndpoint,
  profileDir,
  PROFILES_DIR,
  OUTPUT_DIR,
  ROOT,
};
