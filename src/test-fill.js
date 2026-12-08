// test-fill.js — SAFE validation of the auto-login FILL step. It fills username +
// password and the CNN's CAPTCHA guess into the live login form, but NEVER clicks
// LOG IN / submits — so it cannot fail a login or lock the account. Use it to confirm
// the username now fills and the CAPTCHA reads correctly BEFORE enabling real
// auto-login.
//
//   node src/test-fill.js bkubud
//
// Afterwards, LOOK at the browser window: username + password + CAPTCHA should all be
// filled, and the filled CAPTCHA digits should match the image. Nothing is submitted;
// if you want to, you can click LOG IN yourself.
const path = require('path');
const hotels = require('../config/hotels');
const { chromium } = require('playwright');
const { cdpAlive, cdpEndpoint } = require('./lib/browser');
const { fillCreds } = require('./lib/autologin');
const captcha = require('./lib/captcha');

const CAPTCHA_SEL = "input[data-cy='captcha-input-login'], input[placeholder*='captcha' i]";
const code = process.argv[2] || 'bkubud';
const hotel = hotels.find((h) => h.code === code);

function loadCredentials(c) {
  try {
    const all = require(path.join(__dirname, '..', 'config', 'credentials.js')); // eslint-disable-line global-require
    const cc = all && all[c];
    if (cc && cc.username && cc.password) return { username: String(cc.username), password: String(cc.password) };
  } catch (_) { /* ignore */ }
  return null;
}

(async () => {
  if (!hotel) { console.error('unknown hotel:', code); process.exit(1); }
  const creds = loadCredentials(code);
  if (!creds) {
    console.error(`no credentials for ${code} in config/credentials.js`);
    console.error('  copy config\\credentials.example.js to config\\credentials.js and fill it in.');
    process.exit(1);
  }
  if (!(await cdpAlive(hotel.port))) {
    console.error(`no open window for ${code} on port ${hotel.port} — run: node src/open.js ${code}`);
    process.exit(1);
  }
  if (!captcha.available()) { console.error('CAPTCHA model not loaded (src/model/)'); process.exit(1); }

  const browser = await chromium.connectOverCDP(cdpEndpoint(hotel.port));
  const page = browser.contexts()[0].pages()[0];

  console.log('\n  This FILLS the login form but DOES NOT submit — safe, no lockout risk.\n');

  // 1) username + password (robust finder, Vue-safe) — the fix under test.
  const f = await fillCreds(page, creds);
  console.log('  username found + filled :', f.userOk ? 'YES' : 'NO ', f.userInfo ? JSON.stringify(f.userInfo) : '');
  console.log('  password found + filled :', f.passOk ? 'YES' : 'NO');

  // 2) CAPTCHA read + fill (no submit).
  const { digits, confidence } = await captcha.readCaptcha(page);
  if (digits) {
    try { await page.locator(CAPTCHA_SEL).first().fill(digits); } catch (_) { /* leave unfilled */ }
    const gate = confidence >= 0.97 ? 'OK, would auto-submit' : 'BELOW 0.97 — auto-login would refresh & retry instead';
    console.log(`  CAPTCHA read + filled   : ${digits}   (confidence ${confidence.toFixed(4)} — ${gate})`);
  } else {
    console.log('  CAPTCHA read            : (not confident / not found)');
  }

  console.log(`\n  Now LOOK at the ${code} window: username, password and CAPTCHA should be filled.`);
  console.log('  Compare the filled CAPTCHA digits to the image above the box. NOTHING was submitted.\n');

  await browser.close().catch(() => {});
  process.exit(0);
})().catch((e) => { console.error('ERR:', e.message); process.exit(1); });
