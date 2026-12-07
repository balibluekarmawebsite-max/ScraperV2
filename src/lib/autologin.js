// autologin.js — automatically log back in to VHP when a window has logged out.
//
// Ported from the production Python scraper (vhp.attempt_auto_login + its circuit
// breaker). Fills username/password, reads the CAPTCHA with the trained model
// (src/lib/captcha.js), and submits — but ONLY under strict safety limits, because a
// wrong CAPTCHA is a failed login and failed logins can LOCK the account:
//
//   • master switch + per-hotel cooldown + circuit breaker (auto-OFF after N fails
//     until a human logs in), stored in profiles/.captcha_<code>.json;
//   • exactly ONE submit per call; the attempt is counted as a FAILURE up front and
//     only cleared on a CONFIRMED login, so a crash can't drop or fake it;
//   • only submits a CAPTCHA read at >= minConfidence (else refreshes the image and
//     re-reads — no login attempt); backs off if a human is typing the CAPTCHA.
//
// Returns true ONLY when a positive logged-in state is confirmed. Never throws.
const fs = require('fs');
const path = require('path');
const { PROFILES_DIR } = require('./browser');
const captcha = require('./captcha');
const AL = require('../../config/autologin');

const USER_SEL = "input[data-cy='username-input-login'], input[placeholder='Username'], input[name='username']";
const PASS_SEL = "input[data-cy='password-input-login'], input[type='password']";
const CAPTCHA_SEL = "input[data-cy='captcha-input-login'], input[placeholder*='captcha' i]";
const SUBMIT_SEL = "button[data-cy='btn-submit'], button[type='submit']";

const nowSec = () => Math.floor(Date.now() / 1000);
const FRESH = () => ({ last_attempt: 0, failures: 0, disabled: false });

function statePath(code) {
  return path.join(PROFILES_DIR, `.captcha_${code}.json`);
}

// Read breaker state. Returns the state object, or null if the file EXISTS but is
// unreadable/corrupt (which must BLOCK auto-login — fail safe). A missing file is a
// genuine fresh start.
function readState(code) {
  const p = statePath(code);
  try {
    if (!fs.existsSync(p)) return FRESH();
  } catch (_) {
    return null;
  }
  try {
    const st = JSON.parse(fs.readFileSync(p, 'utf8'));
    return st && typeof st === 'object' ? st : null;
  } catch (_) {
    return null; // exists but corrupt -> blocked
  }
}

// Write breaker state atomically (tmp + rename). Returns true only if it landed.
function writeState(code, st) {
  const p = statePath(code);
  const tmp = p + '.tmp';
  try {
    fs.mkdirSync(PROFILES_DIR, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(st));
    fs.renameSync(tmp, p);
    return true;
  } catch (_) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    return false;
  }
}

// A human-readable reason auto-login must NOT run now, else null.
function captchaBlocked(code) {
  if (!AL.enabled) return 'auto-login is disabled (config/autologin.js: enabled=false)';
  const st = readState(code);
  if (st === null) {
    return 'breaker state file unreadable/corrupt — refusing to auto-login until a human logs in or the file is removed';
  }
  if (st.disabled) {
    return `auto-login OFF after ${st.failures || 0} failed login(s) in a row — log in by hand once to re-enable`;
  }
  const waited = nowSec() - (st.last_attempt || 0);
  if (waited < AL.cooldownSec) return `in cooldown (${Math.ceil(AL.cooldownSec - waited)}s to go)`;
  return null;
}

// Count ONE attempt as a FAILURE (pessimistic) + set cooldown; trip the breaker at
// maxFailures. Returns { st, persisted }. If persisted is false the caller must NOT
// submit (an un-recordable attempt would be uncounted, i.e. unbounded).
function recordFailure(code) {
  let st = readState(code);
  if (st === null || typeof st !== 'object') st = FRESH();
  st.failures = (st.failures || 0) + 1;
  st.last_attempt = nowSec();
  if (st.failures >= AL.maxFailures) st.disabled = true;
  return { st, persisted: writeState(code, st) };
}

// Re-arm auto-login after we OBSERVE a logged-in window: clear the count/cooldown/
// off flag (and overwrite a corrupt file). Only writes when there's something to fix.
function resetBreaker(code) {
  const st = readState(code);
  if (st === null || st.failures || st.disabled || st.last_attempt) {
    writeState(code, FRESH());
  }
}

function loadCredentials(code) {
  try {
    const p = path.join(__dirname, '..', '..', 'config', 'credentials.js');
    if (!fs.existsSync(p)) return null;
    const all = require(p); // eslint-disable-line global-require
    const c = all && all[code];
    if (c && c.username && c.password) return { username: String(c.username), password: String(c.password) };
    return null;
  } catch (_) {
    return null;
  }
}

async function visible(loc) {
  try { return (await loc.count()) > 0 && (await loc.isVisible().catch(() => false)); } catch (_) { return false; }
}

// Confirm a POSITIVE logged-in state. This gate is load-bearing for the circuit
// breaker: it is the ONLY thing that clears a recorded failure, so a false "logged
// in" would erase failures and let auto-login hammer the account. So we don't trust
// mere absence of the login form — we require a positive signal: after the form goes
// away, we load the report and confirm its SEARCH button actually renders (you only
// see that when truly signed in). A wrong CAPTCHA keeps the form up -> this returns
// false and the recorded failure stands.
async function confirmLoggedIn(page, report) {
  // 1. Wait for the login form to disappear (password gone, not on /login).
  const end = Date.now() + 20000;
  let gone = false;
  let streak = 0;
  while (Date.now() < end) {
    await page.waitForTimeout(600);
    let ok = false;
    try {
      const url = (page.url() || '').toLowerCase();
      const pwVisible = await visible(page.locator(PASS_SEL).first());
      ok = !pwVisible && !url.includes('/login');
    } catch (_) {
      ok = false;
    }
    streak = ok ? streak + 1 : 0;
    if (streak >= 2) { gone = true; break; }
  }
  if (!gone) return false; // still on the login form -> login failed

  // 2. POSITIVE check: load the report and confirm the SEARCH button renders (and we
  //    weren't bounced back to a login form). This is what proves we're really in.
  try {
    await page.goto(report.url, { waitUntil: 'domcontentloaded' });
  } catch (_) {
    return false;
  }
  const end2 = Date.now() + 15000;
  while (Date.now() < end2) {
    try {
      if ((await page.getByRole('button', { name: /search/i }).first().count()) > 0) return true;
      if (await visible(page.locator(PASS_SEL).first())) return false; // bounced back to login
    } catch (_) { /* keep waiting */ }
    await page.waitForTimeout(500);
  }
  return false;
}

// Try to auto-log-in the current (login) page for `hotel`. Returns true only if a
// logged-in state is confirmed. Never throws.
async function attemptAutoLogin(page, hotel, report) {
  const code = hotel.code;
  const log = (m) => console.log(`     [auto-login ${code}] ${m}`);

  const reason = captchaBlocked(code);
  if (reason) { log(reason); return false; }
  if (!captcha.available()) { log('CAPTCHA model not loaded (src/model/) — handing to a human'); return false; }

  const creds = loadCredentials(code);
  if (!creds) { log('no credentials in config/credentials.js — handing to a human'); return false; }

  // Wait briefly for the login form + CAPTCHA box.
  let pass;
  let cap;
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    pass = page.locator(PASS_SEL).first();
    cap = page.locator(CAPTCHA_SEL).first();
    if ((await visible(pass)) && (await visible(cap))) break;
    await page.waitForTimeout(400);
  }
  if (!(await visible(pass)) || !(await visible(cap))) { log('login form / CAPTCHA box not found'); return false; }
  const user = page.locator(USER_SEL).first();
  const submit = page.locator(SUBMIT_SEL).first();

  // Never fight a human already typing the CAPTCHA.
  if (await captcha.captchaBoxHasText(page)) { log('CAPTCHA box already has text — a human is logging in; backing off'); return false; }

  // Fill username/password EXACTLY (fill clears first, so no autofill concatenation).
  try {
    if (await visible(user)) await user.fill(creds.username);
    await pass.fill(creds.password);
  } catch (e) { log(`could not fill username/password: ${e.message}`); return false; }

  // Read the CAPTCHA; if not confident, REFRESH (new image, no submit) and re-read.
  let digits = null;
  for (let t = 0; t < AL.solveTries; t++) {
    if (await captcha.captchaBoxHasText(page)) { log('a human started typing — backing off'); return false; }
    const { digits: d, confidence } = await captcha.readCaptcha(page);
    if (d && confidence >= AL.minConfidence) { digits = d; log(`CAPTCHA read confidently (conf ${confidence.toFixed(3)})`); break; }
    if (t < AL.solveTries - 1) {
      const refreshed = await captcha.refreshCaptcha(page);
      if (!refreshed) break;
    }
  }
  if (!digits) { log(`CAPTCHA not read confidently in ${AL.solveTries} tries — handing to a human`); return false; }

  // TOCTOU guard: a human may have started typing during the read.
  if (await captcha.captchaBoxHasText(page)) { log('a human started typing during the read — backing off'); return false; }

  // Count the attempt as a FAILURE up front (sets cooldown + advances the breaker).
  const { st, persisted } = recordFailure(code);
  if (!persisted) { log('could not save breaker state (disk full/locked?) — NOT submitting'); return false; }

  // Re-assert creds right before submit (in case the browser re-autofilled), then
  // fill the CAPTCHA and submit.
  try {
    if (await visible(user)) await user.fill(creds.username);
    await pass.fill(creds.password);
    await cap.fill(digits);
    if (await visible(submit)) await submit.click();
    else await cap.press('Enter');
  } catch (e) { log(`could not submit the login: ${e.message}`); return false; }

  if (await confirmLoggedIn(page, report)) {
    resetBreaker(code); // confirmed in -> clear the recorded failure
    log(`logged in OK (CAPTCHA '${digits}' accepted)`);
    return true;
  }

  // Not confirmed -> the up-front failure stands.
  if (st.disabled) log(`login FAILED — ${st.failures} fails in a row; auto-login now OFF until a human logs in`);
  else log(`login FAILED (CAPTCHA '${digits}' likely misread) — handing to a human (fail ${st.failures}/${AL.maxFailures})`);
  return false;
}

module.exports = {
  attemptAutoLogin,
  // exported for the safety unit test:
  captchaBlocked,
  recordFailure,
  resetBreaker,
  readState,
  statePath,
};
