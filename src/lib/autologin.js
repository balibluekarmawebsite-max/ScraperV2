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
const { totp } = require('./totp');
const AL = require('../../config/autologin');

const PASS_SEL = "input[data-cy='password-input-login'], input[type='password']";
const CAPTCHA_SEL = "input[data-cy='captcha-input-login'], input[placeholder*='captcha' i]";

// VHP's "Username" is a floating LABEL, not a placeholder attribute, and the field has
// no stable data-cy/name to select on — so a CSS selector for it misses (that's why
// username came back empty while password filled). We instead find it in the browser
// the way the Python scraper does: the first visible text input that is NOT the
// hotelcode (@...) box and NOT the CAPTCHA box. We set the value via the native setter
// + input/change/blur events so Vue's v-model actually updates (a plain .value
// assignment would not). Password is matched reliably by type.
//
// NOTE: this is a real FUNCTION, not a string. Passing a function (with an arg) to
// page.evaluate serializes it and CALLS it in the browser with that arg. A string
// arrow-function would instead be evaluated as an expression and NOT called, returning
// a non-serializable function (undefined) — which was the "Cannot read 'userOk'" bug.
const FILL_CREDS_FN = (args) => {
  const username = args[0], password = args[1];
  const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1; } catch (_) { return false; } };
  const blob = (e) => ['data-cy','name','id','placeholder','aria-label','autocomplete'].map((a) => e.getAttribute(a) || '').join(' ').toLowerCase();
  const setVal = (el, v) => {
    const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (d && d.set) d.set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  };
  const isHotelcode = (e) => /hotel|property|outlet|tenant/.test(blob(e)) || (e.value || '').charAt(0) === '@';
  const isCaptcha = (e) => /captcha/.test(blob(e));
  const skip = ['password','checkbox','radio','hidden','button','submit','file','image','range','color'];

  const pass = Array.from(document.querySelectorAll("input[type='password']")).find(vis) || null;
  let passOk = false;
  if (pass) { setVal(pass, password); passOk = true; }

  let user = Array.from(document.querySelectorAll("input[data-cy='username-input-login'], input[name='username']")).find(vis) || null;
  if (!user) {
    user = Array.from(document.querySelectorAll('input')).find((e) => {
      if (!vis(e)) return false;
      if (skip.includes((e.getAttribute('type') || 'text').toLowerCase())) return false;
      return !isHotelcode(e) && !isCaptcha(e);
    }) || null;
  }
  let userOk = false, userInfo = null;
  if (user) {
    setVal(user, username);
    userOk = true;
    userInfo = { dataCy: user.getAttribute('data-cy') || '', name: user.getAttribute('name') || '', placeholder: user.getAttribute('placeholder') || '', type: user.getAttribute('type') || 'text' };
  }
  return { userOk, passOk, userInfo };
};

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

// Append a one-line record of every real submit (CAPTCHA confidence + whether the login
// was confirmed) so the model's LIVE accuracy and the lockout headroom can be measured
// and the limits tuned from DATA, not guesses. Fully guarded — telemetry must NEVER break
// or delay a login.
function logAttempt(code, rec) {
  try {
    const line = JSON.stringify({ t: new Date().toISOString(), code, ...rec }) + '\n';
    fs.appendFileSync(path.join(PROFILES_DIR, 'captcha-attempts.jsonl'), line);
  } catch (_) { /* ignore — never let logging affect the login path */ }
}

function loadCredentials(code) {
  try {
    const p = path.join(__dirname, '..', '..', 'config', 'credentials.js');
    if (!fs.existsSync(p)) return null;
    const all = require(p); // eslint-disable-line global-require
    const c = all && all[code];
    if (c && c.username && c.password) {
      const out = { username: String(c.username), password: String(c.password) };
      // Optional authenticator-app 2FA secret (base32). Carried through if present so the
      // login path can generate the 6-digit code; absent/empty means this account has no 2FA.
      const secret = c.totpSecret || c.totp || c.otpSecret;
      if (secret) out.totpSecret = String(secret);
      return out;
    }
    return null;
  } catch (_) {
    return null;
  }
}

async function visible(loc) {
  try { return (await loc.count()) > 0 && (await loc.isVisible().catch(() => false)); } catch (_) { return false; }
}

// Fill username + password robustly in the browser. ALWAYS returns an object
// { userOk, passOk, userInfo } (never undefined), so callers can't crash on it.
async function fillCreds(page, creds) {
  try {
    const r = await page.evaluate(FILL_CREDS_FN, [creds.username, creds.password]);
    return r && typeof r === 'object' ? r : { userOk: false, passOk: false, userInfo: null };
  } catch (_) { return { userOk: false, passOk: false, userInfo: null }; }
}

// Click the LOG IN button a few robust ways; fall back to pressing Enter in the
// CAPTCHA box (VHP submits the form on Enter). Returns true if a submit was triggered.
async function clickSubmit(page, cap) {
  // First RESOLVE the LOG IN button without clicking — count()/isVisible() have no side
  // effects. Then do EXACTLY ONE side-effecting submit: click it once, OR press Enter
  // once if no button was found. We must never issue a second click/Enter after the
  // first has been dispatched: a click that submits and THEN throws (the Vue form
  // re-renders/detaches the button) would otherwise fall through to another strategy and
  // double-submit — and since the breaker counts only ONE failure per call, a double
  // real-submit would let failed logins exceed maxFailures and approach an account lockout.
  const strategies = [
    () => page.locator("button[data-cy='btn-submit'], button[type='submit']"),
    () => page.getByRole('button', { name: /log\s*in|sign\s*in|masuk|login/i }),
    () => page.locator('button:has-text("LOG IN"), button:has-text("Login"), button:has-text("Sign In")'),
  ];
  let btn = null;
  for (const make of strategies) {
    try {
      const loc = make().first();
      if ((await loc.count()) > 0 && (await loc.isVisible())) { btn = loc; break; }
    } catch (_) { /* resolve-only; try next */ }
  }
  if (btn) {
    // One robust click: Playwright retries actionability internally within the timeout,
    // so we don't need (and must not add) a second click of our own.
    try { await btn.click({ timeout: 5000 }); } catch (_) { /* may have already dispatched — NEVER retry */ }
    return true;
  }
  try { await cap.press('Enter'); return true; } catch (_) { return false; }
}

// After the CAPTCHA is accepted, VHP SOMETIMES pops an "Information" modal ON TOP of the
// login form — e.g. "Your license is valid until : dd/mm/yyyy. Please contact ... Technical
// Support ..." with a single OK button — and the login does NOT finish until OK is clicked.
// Left un-clicked, the form stays up, confirmLoggedIn never sees it disappear, and the
// attempt is wrongly recorded as a FAILED login — twice in a row trips the breaker and
// disables auto-login (exactly the bkvillage symptom). So whenever this benign info popup is
// showing, click its OK to let the login proceed. Detection is deliberately narrow (the
// licence / "valid until" / technical-support wording) so we never dismiss a dialog that
// needs real attention, and we only ever click a button labelled exactly "OK". Returns true
// if it clicked OK. Never throws.
async function dismissInfoDialog(page) {
  try {
    const txt = await page.evaluate(() => ((document.body && document.body.innerText) || '')).catch(() => '');
    if (!/licen[sc]e\s+is\s+valid\s+until|valid\s+until\s*:|contact\s+your.*technical\s+support/i.test(txt)) return false;
    for (const make of [
      () => page.getByRole('button', { name: /^\s*ok\s*$/i }),
      () => page.locator(".q-dialog button, .q-dialog__inner button, .el-message-box__btns button, [role='dialog'] button")
        .filter({ hasText: /^\s*ok\s*$/i }),
    ]) {
      try {
        const b = make().first();
        if ((await b.count()) > 0 && (await b.isVisible().catch(() => false))) {
          await b.click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(500);
          return true;
        }
      } catch (_) { /* try the next target */ }
    }
  } catch (_) { /* ignore — best effort, must never break the login path */ }
  return false;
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
    // VHP may have popped the "license valid until / Information" modal over the form after
    // accepting the CAPTCHA; click its OK so the login can actually complete. Without this the
    // form never goes away and we would wrongly record a failed login (tripping the breaker).
    await dismissInfoDialog(page);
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
    await dismissInfoDialog(page); // the info popup can also ride in on the report load
    try {
      if ((await page.getByRole('button', { name: /search/i }).first().count()) > 0) return true;
      if (await visible(page.locator(PASS_SEL).first())) return false; // bounced back to login
    } catch (_) { /* keep waiting */ }
    await page.waitForTimeout(500);
  }
  return false;
}

// --- Authenticator-app (TOTP) 2FA --------------------------------------------------------
// After a correct password + CAPTCHA, VHP may show a "two-factor" screen asking for the
// 6-digit code from the account's authenticator app. The scraper answers it itself: it holds
// the same base32 secret (config/credentials.js -> totpSecret) and generates the SAME code the
// phone shows (src/lib/totp.js). This step runs between the login submit and confirmLoggedIn,
// fills the code and submits EXACTLY ONCE (mirroring clickSubmit's one-submit discipline). It
// is a careful no-op whenever there is no fillable 2FA field — so accounts without 2FA, a
// remembered device, or a login form still up after a wrong CAPTCHA are all unchanged — and it
// NEVER throws. The generated code is never logged; only field metadata is, for diagnostics.

// Narrow page-text signal that we are really on a 2FA screen (never matches a report's
// "Segment Code" or an ordinary form). It lets us fill a 2FA field that has weak/no identifying
// attributes; without it, we only fill a field that carries a STRONG OTP signal of its own.
const TWOFA_TEXT_RE = /two[-\s]?factor|2fa\b|authenticat|verification\s*code|verify\s*your\s*identity|one[-\s]?time\s*(?:code|password)|google\s*authenticator|enter\s*the\s*(?:6|six)[-\s]?digit|security\s*code|kode\s*(?:otp|verifikasi)/i;

// Browser-side finder/filler for the 2FA code field. Always returns a plain object (never a
// function/undefined), like FILL_CREDS_FN. mode 'scan' is resolve-only (no side effects);
// mode 'fill' sets the value via the native setter + input/change events so Vue's v-model
// updates. allowWeak permits a sole, attribute-less field ONLY when the caller has already
// confirmed 2FA page text. NOTE: a real FUNCTION (see the FILL_CREDS_FN note).
const TWOFA_FN = (args) => {
  const mode = args[0];
  const digits = args[1] || '';
  const allowWeak = !!args[2];
  const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1; } catch (_) { return false; } };
  const attr = (e, a) => e.getAttribute(a) || '';
  const blob = (e) => ['data-cy', 'name', 'id', 'placeholder', 'aria-label', 'autocomplete', 'inputmode', 'type'].map((a) => attr(e, a)).join(' ').toLowerCase();
  const setVal = (el, v) => {
    const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (d && d.set) d.set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  };
  const skip = ['password', 'checkbox', 'radio', 'hidden', 'button', 'submit', 'file', 'image', 'range', 'color'];
  const isHotelcode = (e) => /hotel|property|outlet|tenant/.test(blob(e)) || (e.value || '').charAt(0) === '@';
  const isCaptcha = (e) => /captcha/.test(blob(e));
  // report/filter fields that must NEVER be mistaken for the OTP box
  const isFilter = (e) => /segment|filter|search|month|year|date|period|outlet|room\b|rate|revenue|occupan|currency/.test(blob(e));
  const OTP_RE = /otp|2fa|mfa|totp|token|one[-_ ]?time|onetime|verif|authenticat|two[-_ ]?factor|\bcode\b|\bpin\b|digit/;
  const info = (e) => ({ dataCy: attr(e, 'data-cy'), name: attr(e, 'name'), id: attr(e, 'id'), placeholder: attr(e, 'placeholder'), ariaLabel: attr(e, 'aria-label'), type: attr(e, 'type') || 'text', inputmode: attr(e, 'inputmode'), autocomplete: attr(e, 'autocomplete'), maxlength: attr(e, 'maxlength'), valueLen: (e.value || '').length });

  const allInputs = Array.from(document.querySelectorAll('input')).filter(vis).filter((e) => !skip.includes((attr(e, 'type') || 'text').toLowerCase()));
  const passPresent = Array.from(document.querySelectorAll("input[type='password']")).some(vis);
  const dump = allInputs.map(info);
  const candidates = allInputs.filter((e) => !isHotelcode(e) && !isCaptcha(e));

  // 6-box OTP UIs: several single-character inputs.
  const boxes = candidates.filter((e) => parseInt(attr(e, 'maxlength') || '0', 10) === 1 && !isFilter(e));
  const hasBoxes = boxes.length >= 4 && boxes.length <= 8;

  const scored = candidates.map((e) => {
    let s = 0;
    if (/one-time-code/.test(attr(e, 'autocomplete'))) s += 100;
    if (OTP_RE.test(blob(e))) s += 80;
    const im = attr(e, 'inputmode'); const ty = attr(e, 'type');
    if (im === 'numeric' || ty === 'tel' || ty === 'number') s += 20;
    const ml = parseInt(attr(e, 'maxlength') || '0', 10);
    if (ml >= 4 && ml <= 8) s += 20;
    if (isFilter(e)) s -= 200;
    return { e, s };
  }).sort((a, b) => b.s - a.s);
  const best = scored.length ? scored[0] : null;

  let target = null;
  if (hasBoxes) target = 'boxes';
  else if (best && best.s >= 80) target = best.e;                                       // strong OTP signal
  else if (allowWeak && best && best.s > 0) target = best.e;                             // weak signal + 2FA page text
  else if (allowWeak && candidates.length === 1 && !passPresent) target = candidates[0]; // sole field + 2FA page text

  let filled = false;
  if (mode === 'fill' && target && digits) {
    if (target === 'boxes') {
      for (let i = 0; i < digits.length && i < boxes.length; i++) {
        try { boxes[i].focus(); } catch (_) { /* ignore */ }
        setVal(boxes[i], digits[i]);
        boxes[i].dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: digits[i] }));
        boxes[i].dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: digits[i] }));
      }
      filled = true;
    } else {
      try { target.focus(); } catch (_) { /* ignore */ }
      setVal(target, digits);
      filled = true;
    }
  }

  return { present: !!target, passPresent, boxes: hasBoxes ? boxes.length : 0, best: best ? { info: info(best.e), score: best.s } : null, dump, filled };
};

async function twofaScan(page, mode, digits, allowWeak) {
  try {
    const r = await page.evaluate(TWOFA_FN, [mode, digits || '', !!allowWeak]);
    return r && typeof r === 'object' ? r : { present: false, passPresent: false, boxes: 0, best: null, dump: [], filled: false };
  } catch (_) { return { present: false, passPresent: false, boxes: 0, best: null, dump: [], filled: false }; }
}

async function pageSays2fa(page) {
  try {
    const txt = await page.evaluate(() => ((document.body && document.body.innerText) || '')).catch(() => '');
    return TWOFA_TEXT_RE.test(txt);
  } catch (_) { return false; }
}

// Click a Verify/Continue/Submit button ONCE (fall back to Enter). Same one-submit discipline
// as clickSubmit: resolve a button without side effects, then do exactly one click OR one Enter.
async function clickVerify(page) {
  const strategies = [
    () => page.getByRole('button', { name: /verify|continue|confirm|submit|log\s*in|sign\s*in|lanjut|masuk|kirim|verifikasi/i }),
    () => page.locator("button[type='submit'], button[data-cy*='submit' i], button[data-cy*='verify' i], button[data-cy*='confirm' i]"),
    () => page.locator('button:has-text("Verify"), button:has-text("Continue"), button:has-text("Confirm"), button:has-text("Submit")'),
  ];
  for (const make of strategies) {
    try {
      const loc = make().first();
      if ((await loc.count()) > 0 && (await loc.isVisible())) {
        try { await loc.click({ timeout: 5000 }); } catch (_) { /* may have dispatched — never retry */ }
        return true;
      }
    } catch (_) { /* try next */ }
  }
  try { await page.keyboard.press('Enter'); return true; } catch (_) { return false; }
}

// Orchestrate the 2FA step after a login submit. Returns a short status string; never throws.
// 'none' means no fillable 2FA field (proceed as normal); 'done' means a code was filled and
// submitted; the rest ('no-secret'/'bad-secret'/'fill-failed'/'error') hand off to a human.
async function handle2fa(page, creds, code, log) {
  try {
    // Wait briefly for a 2FA screen to render after the submit. Exit early once it's clearly a
    // logged-in page (left the login form, no 2FA field/text) so a no-2FA login stays fast.
    let scan = { present: false, passPresent: true, boxes: 0, best: null, dump: [], filled: false };
    let is2fa = false;
    let clear = 0;
    const end = Date.now() + 6000;
    while (Date.now() < end) {
      is2fa = await pageSays2fa(page);
      scan = await twofaScan(page, 'scan', '', is2fa);
      if (scan.present) break;
      if (!is2fa && !scan.passPresent) { if (++clear >= 2) break; } else clear = 0;
      await page.waitForTimeout(400);
    }

    if (scan.present || is2fa) {
      logAttempt(code, { event: '2fa', present: scan.present, is2faText: is2fa, boxes: scan.boxes, best: scan.best, inputs: scan.dump });
      log(`2FA screen: field=${scan.best ? JSON.stringify(scan.best.info) : (scan.boxes ? `${scan.boxes} boxes` : 'none found')} (pageText2FA=${is2fa})`);
    }
    if (!scan.present) return 'none'; // not a fillable 2FA screen -> let confirmLoggedIn decide

    if (!creds.totpSecret) { log('2FA required but no totpSecret for this hotel in credentials.js — handing to a human'); return 'no-secret'; }
    let digits;
    try { digits = totp(creds.totpSecret); } catch (e) { log(`could not generate the 2FA code — check totpSecret in credentials.js (${e.message})`); return 'bad-secret'; }

    const r = await twofaScan(page, 'fill', digits, is2fa);
    if (!r.filled) { log('found a 2FA field but could not fill it — handing to a human'); return 'fill-failed'; }
    log('2FA code filled — submitting');
    await clickVerify(page);
    return 'done';
  } catch (e) {
    try { log(`2FA step error (${e.message})`); } catch (_) { /* ignore */ }
    return 'error';
  }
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

  // Wipe any stale browser-autofill / Vue-persisted value from the CAPTCHA box (e.g. a
  // previous session's guess the browser restored on load) BEFORE the human-typing
  // check, so leftover text doesn't make us back off on every run.
  await captcha.clearCaptchaBox(page);

  // Never fight a human already typing the CAPTCHA.
  if (await captcha.captchaBoxHasText(page)) { log('CAPTCHA box already has text — a human is logging in; backing off'); return false; }

  // Fill username + password (robust username finder; Vue-safe value set). If the
  // username field can't be found, STOP and hand to a human — submitting with an empty
  // username is a guaranteed failed login and would waste a circuit-breaker attempt.
  {
    const f = await fillCreds(page, creds);
    if (!f.passOk) { log('could not find the password field — handing to a human'); return false; }
    if (!f.userOk) { log('username field not found — handing to a human (run `node src/debug-login.js ' + code + '` to inspect the form)'); return false; }
    log(`filled username [${f.userInfo.dataCy || f.userInfo.name || f.userInfo.placeholder || f.userInfo.type}] + password`);
  }

  // Read the CAPTCHA at >= minConfidence, REFRESHING the image (no submit) up to solveTries
  // times to find a cleanly-readable one. Returns {digits, confidence}, the string 'human'
  // if the box has text (someone is logging in by hand), or null if nothing read confidently.
  const readConfident = async () => {
    for (let t = 0; t < AL.solveTries; t++) {
      if (await captcha.captchaBoxHasText(page)) return 'human';
      const { digits: d, confidence } = await captcha.readCaptcha(page);
      if (d && confidence >= AL.minConfidence) return { digits: d, confidence };
      if (t < AL.solveTries - 1 && !(await captcha.refreshCaptcha(page))) break;
    }
    return null;
  };

  // Submit AT MOST maxSubmitsPerRun times, each on a FRESH CAPTCHA image. The breaker state
  // is SHARED across every feed and run for this hotel, so the TOTAL failed logins can never
  // exceed maxFailures however they're grouped — that one cap, kept well under VHP's lockout
  // threshold, is the real safety limit. The retry here only lets a misread recover in the
  // SAME run (so the first feed's data isn't lost); it never adds exposure, because every
  // submit still advances the shared breaker and we STOP the moment it trips. A confirmed
  // login resets the breaker (and VHP's own counter).
  const maxSubmits = Math.max(1, AL.maxSubmitsPerRun || 1);
  for (let attempt = 1; attempt <= maxSubmits; attempt++) {
    const read = await readConfident();
    if (read === 'human') { log('CAPTCHA box has text — a human is logging in; backing off'); return false; }
    if (!read) { log(`CAPTCHA not read confidently in ${AL.solveTries} tries — handing to a human`); return false; }
    log(`CAPTCHA read confidently (conf ${read.confidence.toFixed(3)})${attempt > 1 ? ` [retry ${attempt - 1}]` : ''}`);

    // Count the attempt as a FAILURE up front (advances the shared breaker + cooldown), so a
    // crash mid-submit can never leave an un-counted attempt that slips past maxFailures.
    const { st, persisted } = recordFailure(code);
    if (!persisted) { log('could not save breaker state (disk full/locked?) — NOT submitting'); return false; }

    // Re-assert creds right before submit (VHP may have re-autofilled/cleared a field), then
    // fill the CAPTCHA and submit EXACTLY ONCE.
    let submitted = false;
    try {
      await fillCreds(page, creds);
      await cap.fill(read.digits);
      submitted = await clickSubmit(page, cap);
    } catch (e) { log(`could not submit the login: ${e.message}`); return false; }
    if (!submitted) { log('could not find the LOG IN button to submit'); return false; }

    // If VHP shows an authenticator-app 2FA screen after the password + CAPTCHA, answer it
    // with a freshly-generated TOTP code. No-op (returns 'none') when there is no 2FA field,
    // so accounts without 2FA — and the "CAPTCHA was wrong, form still up" case — are
    // unchanged. confirmLoggedIn is still the ONLY thing that clears the recorded failure.
    const twofa = await handle2fa(page, creds, code, log);

    const ok = await confirmLoggedIn(page, report);
    logAttempt(code, { confidence: Number(read.confidence.toFixed(3)), digits: read.digits, attempt, twofa, ok });
    if (ok) {
      resetBreaker(code); // confirmed in -> clear the recorded failure(s)
      log(`logged in OK (CAPTCHA '${read.digits}' accepted${attempt > 1 ? `, attempt ${attempt}` : ''})`);
      return true;
    }

    // Failed. If the SHARED breaker just tripped, STOP — never submit past maxFailures.
    if (st.disabled) { log(`login FAILED — ${st.failures} fails in a row; auto-login now OFF until a human logs in`); return false; }

    // Budget remains and the breaker hasn't tripped: drop our wrong digits, load a NEW image
    // and retry in this same run. If we're out of per-run budget, hand to a human.
    if (attempt < maxSubmits) {
      await captcha.clearCaptchaBox(page);
      if (!(await captcha.refreshCaptcha(page))) { log('could not refresh the CAPTCHA — handing to a human'); return false; }
      log(`CAPTCHA '${read.digits}' likely misread — refreshing and retrying (fail ${st.failures}/${AL.maxFailures})`);
    } else {
      log(`login FAILED (CAPTCHA '${read.digits}' likely misread) — handing to a human (fail ${st.failures}/${AL.maxFailures})`);
    }
  }
  return false;
}

module.exports = {
  attemptAutoLogin,
  dismissInfoDialog, // used by run.js to clear VHP's "license valid until" popup on the live session
  fillCreds, // used by src/test-fill.js (safe, no-submit validation)
  clickSubmit, // exported for the browser test (one-submit-per-call property)
  handle2fa, // exported for the 2FA unit/integration test
  loadCredentials, // exported so tests can check totpSecret plumbing
  // exported for the safety unit test:
  captchaBlocked,
  recordFailure,
  resetBreaker,
  readState,
  statePath,
};
