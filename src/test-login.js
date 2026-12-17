// test-login.js — run ONE real auto-login attempt for a single hotel and report the result.
//
//   node src/test-login.js bkvillage
//
// Use this to validate auto-login (including the new authenticator 2FA step) end-to-end on
// ONE hotel before trusting it unattended. It goes through the SAME circuit-breaker-capped
// path the scraper uses, so it submits AT MOST one login (and one 2FA code). The breaker is
// just a file (profiles/.captcha_<code>.json); because this is a test you asked for, it
// RE-ARMS auto-login first (removes that file) — you can't test a tripped breaker.
//
// The window for <code> must be OPEN and sitting on the VHP login page:
//   node src/open.js <code>      (opens/kept-open by keepalive)
// If it's already logged in there's nothing to test — log out first, or just trust it.
const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const { chromium } = require('playwright');
const { cdpAlive, cdpEndpoint, PROFILES_DIR } = require('./lib/browser');
const { attemptAutoLogin, statePath } = require('./lib/autologin');

// A plain report page (has a SEARCH button) so confirmLoggedIn can POSITIVELY verify the session.
const LOGIN_CHECK = { url: 'https://e1-vhp.com/fr/report/yearly-forecast-of-room-occupancy' };
const code = process.argv[2] || 'bkvillage';
const hotel = hotels.find((h) => h.code === code);

(async () => {
  if (!hotel) { console.error('unknown hotel:', code); process.exit(1); }
  if (!(await cdpAlive(hotel.port))) {
    console.error(`no open window for ${code} on port ${hotel.port} — run: node src/open.js ${code}`);
    process.exit(1);
  }

  // Re-arm auto-login for this test (you can't test it while the breaker is tripped).
  try {
    const p = statePath(code);
    if (fs.existsSync(p)) { fs.unlinkSync(p); console.log(`  (re-armed auto-login: removed ${path.basename(p)})`); }
  } catch (_) { /* ignore */ }

  console.log(`\n  Running ONE real auto-login for ${code} (breaker-capped — submits at most once).\n`);
  const browser = await chromium.connectOverCDP(cdpEndpoint(hotel.port));
  const page = browser.contexts()[0].pages()[0];

  const ok = await attemptAutoLogin(page, hotel, LOGIN_CHECK).catch((e) => { console.error('  auto-login error:', e.message); return false; });
  console.log(ok
    ? `\n  \u2705 ${code}: auto-login CONFIRMED (passed 2FA if VHP asked for it).\n`
    : `\n  \u274C ${code}: auto-login did not confirm — see the [auto-login ${code}] lines above.\n`);

  // Show what the 2FA step saw (last "2fa" line), so the selector can be tuned if needed.
  try {
    const lines = fs.readFileSync(path.join(PROFILES_DIR, 'captcha-attempts.jsonl'), 'utf8').trim().split('\n');
    const last2fa = [...lines].reverse().find((l) => l.includes('"event":"2fa"'));
    if (last2fa) console.log(`  last 2FA scan: ${last2fa}\n`);
    else console.log('  (no 2FA screen was detected — either there is no 2FA, or it was not reached)\n');
  } catch (_) { /* no log yet */ }

  if (!ok) console.log(`  If this tripped the breaker, re-arm before the next try:\n    del profiles\\.captcha_${code}.json   (Windows)\n  file: ${statePath(code)}\n`);

  await browser.close().catch(() => {});
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error('ERR:', e.message); process.exit(1); });
