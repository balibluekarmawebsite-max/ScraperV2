// Keep each hotel's VHP window open and logged in between runs.
//
//   node src/keepalive.js                 -> all hotels, refresh every 8 min (gentle)
//   node src/keepalive.js --heal          -> ALSO re-open closed windows + auto-log-in
//                                            logged-out ones (the unattended startup mode)
//   node src/keepalive.js bkubud          -> just one (or several)
//   node src/keepalive.js --every 6       -> refresh every 6 minutes
//   node src/keepalive.js --heal --once   -> do ONE heal+refresh cycle and exit (for boot
//                                            / testing); without --once it loops forever
//
// VHP logs a window out after a stretch of inactivity. A periodic cache-bypassing reload
// re-contacts VHP with the saved session cookie, resetting that idle timer, so a
// logged-in window stays logged in between runs.
//
// WITHOUT --heal it is deliberately gentle (the original behaviour): it refreshes only
// windows that are already open AND logged in, and never touches a window on the login
// page — so it can't wipe a username / CAPTCHA / 2FA a human is mid-way through typing.
//
// WITH --heal it becomes SELF-HEALING for unattended use (the logon task, see SCHEDULE.md):
//   • a CLOSED window (e.g. after a reboot) is re-opened, then
//   • a LOGGED-OUT window is auto-logged-in (password + CAPTCHA), via the SAME circuit-
//     breaker-capped path src/run.js uses — so a dropped session is recovered on its own.
// Auto-login still backs off by itself the instant it sees text in the CAPTCHA box (a human
// is logging in), and the shared breaker still caps total failed logins well under VHP's
// lockout threshold, so --heal adds no lockout risk.
//
// It always SKIPS a cycle while a run is in progress (src/run.js holds a lock), so it
// never fights the 6 AM pull.
const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const { chromium } = require('playwright');
const { cdpAlive, cdpEndpoint, connect, spawnDetached, PROFILES_DIR } = require('./lib/browser');
const { isRunActive } = require('./lib/lock');
const { attemptAutoLogin } = require('./lib/autologin');

const argv = process.argv.slice(2);
let intervalMin = 8;
const everyIdx = argv.indexOf('--every');
if (everyIdx !== -1) {
  intervalMin = Number(argv[everyIdx + 1]) || intervalMin;
  argv.splice(everyIdx, 2);
}
const HEAL = argv.includes('--heal');
const ONCE = argv.includes('--once');
const FILTER = argv.filter((a) => !a.startsWith('--'));

// A plain report page (has a SEARCH button) so auto-login's confirmLoggedIn can POSITIVELY
// verify the session — the telephone-operator page has no SEARCH, so don't use it here.
const LOGIN_CHECK = { url: 'https://e1-vhp.com/fr/report/yearly-forecast-of-room-occupancy' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = () => new Date().toLocaleTimeString();

// --- single-instance guard: a second keepalive would double every reload and (in --heal)
// double-spend the shared login breaker, so refuse to start if one is already running.
const PID_FILE = path.join(PROFILES_DIR, '.keepalive.pid');
function anotherInstanceAlive() {
  try {
    const old = Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim());
    if (!old || old === process.pid) return false;
    try { process.kill(old, 0); return true; }      // pid exists
    catch (e) { return e.code === 'EPERM'; }         // exists but not ours to signal
  } catch (_) { return false; }                      // no/again unreadable pid file
}
function claimInstanceLock() {
  try { fs.mkdirSync(PROFILES_DIR, { recursive: true }); fs.writeFileSync(PID_FILE, String(process.pid)); } catch (_) { /* best-effort */ }
  const release = () => { try { if (Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim()) === process.pid) fs.unlinkSync(PID_FILE); } catch (_) { /* ignore */ } };
  process.on('exit', release);
  process.on('SIGINT', () => { release(); process.exit(0); });
  process.on('SIGTERM', () => { release(); process.exit(0); });
}

// Tend one hotel's window: open it if closed (--heal), log it in if logged out (--heal),
// else cache-bypass reload to reset VHP's idle timer. Never throws.
async function tendHotel(hotel) {
  // 1) Closed window — re-open it (only in --heal; otherwise leave it be).
  if (!(await cdpAlive(hotel.port))) {
    if (!HEAL) { console.log(`   •  ${hotel.code}: no window open — skip`); return; }
    console.log(`   🪟 ${hotel.code}: no window open — opening...`);
    try {
      await spawnDetached(hotel, `https://e1-vhp.com/login?hotelcode=${hotel.code}`, { index: hotels.indexOf(hotel) });
      await sleep(2500);
    } catch (e) { console.log(`   ❌ ${hotel.code}: could not open a window (${e.message})`); return; }
  }

  let browser;
  try {
    const conn = await connect(hotel);
    browser = conn.browser;
    const { context, page } = conn;
    await page.waitForTimeout(500);

    const url = page.url() || '';
    const hasPwd = (await page.locator('input[type="password"]').first().count().catch(() => 0)) > 0;
    const onLogin = /\/login/i.test(url) || hasPwd;

    if (onLogin) {
      if (!HEAL) { console.log(`   •  ${hotel.code}: on the login page — skip (won't disturb a login)`); return; }
      // Self-heal: auto-login. attemptAutoLogin backs off on its own if the CAPTCHA box
      // already has text (a human is mid-login) and is capped by the shared breaker.
      console.log(`   🔑 ${hotel.code}: logged out — attempting auto-login...`);
      const ok = await attemptAutoLogin(page, hotel, LOGIN_CHECK).catch((e) => { console.log(`   ⚠️  ${hotel.code}: auto-login error (${e.message})`); return false; });
      console.log(ok
        ? `   🔓 ${hotel.code}: auto-login OK — session restored`
        : `   ❗ ${hotel.code}: could not auto-recover the session (log in by hand in its window)`);
      return;
    }

    // Logged in — cache-bypassing reload so VHP is really re-contacted (a cached reload
    // might not reset the server-side idle timer).
    const session = await context.newCDPSession(page);
    await session.send('Page.reload', { ignoreCache: true });
    console.log(`   ✅ ${hotel.code}: refreshed`);
  } catch (e) {
    console.log(`   •  ${hotel.code}: refresh error (${e.message})`);
  } finally {
    if (browser) await browser.close().catch(() => {}); // disconnect only; the window stays open
  }
}

(async () => {
  const targets = FILTER.length ? hotels.filter((h) => FILTER.includes(h.code)) : hotels;
  if (!targets.length) {
    console.error('No matching hotels for:', FILTER.join(', '));
    process.exit(1);
  }

  if (anotherInstanceAlive()) {
    console.log(`keep-alive is already running (pid in ${PID_FILE}) — exiting this instance.`);
    console.log('(Stop the running one first if you want to start a fresh keep-alive.)');
    process.exit(0);
  }
  claimInstanceLock();

  const mode = HEAL ? 'self-healing (opens + logs in)' : 'gentle (refresh only)';
  console.log(`Keep-alive started — ${targets.map((h) => h.code).join(', ')}, every ${intervalMin} min, ${mode}.`);
  if (!ONCE) console.log('Leave this running. Press Ctrl+C to stop.');
  console.log('');

  for (;;) {
    if (isRunActive()) {
      console.log(`[${clock()}] a run is in progress — skipping this cycle`);
    } else {
      console.log(`[${clock()}] ${HEAL ? 'tending' : 'refreshing'}...`);
      for (const hotel of targets) {
        // Re-check before each hotel so a run that starts mid-cycle (e.g. the 6 AM pull)
        // pauses keep-alive promptly instead of reloading a window run.js is using.
        if (isRunActive()) { console.log(`[${clock()}] a run started — pausing keep-alive this cycle`); break; }
        await tendHotel(hotel);
      }
    }
    if (ONCE) break;
    await sleep(intervalMin * 60 * 1000);
  }
})();
