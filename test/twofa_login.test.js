// twofa_login.test.js — unit-test the Node-side 2FA ORCHESTRATION (handle2fa), with a mock
// page. The field finder/filler (TWOFA_FN) runs inside the browser (uses document/window), so
// it is validated live with `node src/test-login.js <code>`; here we lock in the decisions
// handle2fa makes around it: when it fills + submits, when it hands off, and that it never
// throws. The real safety property (one submit per attempt, breaker-capped) lives in
// attemptAutoLogin and is covered by the browser one-submit test.
const assert = require('assert');
const { handle2fa } = require('../src/lib/autologin');

let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  \u2713', msg); pass++; };

// A mock Playwright page. `scan` is returned for TWOFA_FN 'scan' calls, `fill` merged in for
// 'fill' calls, `text` for the page-text (pageSays2fa) call. `throwEval` makes evaluate reject.
function makePage({ text = '', scan = {}, fill = {}, throwEval = false } = {}) {
  const state = { pressedEnter: 0, clicked: 0 };
  const noButton = {
    first: () => ({ count: async () => 0, isVisible: async () => false, click: async () => { state.clicked++; } }),
  };
  const page = {
    _state: state,
    async evaluate(_fn, args) {
      if (throwEval) throw new Error('evaluate boom');
      if (Array.isArray(args)) { // TWOFA_FN([mode, digits, allowWeak])
        const base = { present: false, passPresent: false, boxes: 0, best: null, dump: [], filled: false };
        return args[0] === 'fill' ? { ...base, ...scan, ...fill } : { ...base, ...scan };
      }
      return text; // pageSays2fa body-text fn
    },
    async waitForTimeout() { /* instant */ },
    keyboard: { press: async () => { state.pressedEnter++; } },
    getByRole: () => noButton,
    locator: () => noButton,
  };
  return page;
}

const VALID = 'JBSWY3DPEHPK3PXP'; // valid base32 authenticator secret
const quiet = () => {}; // swallow the [auto-login] log lines

(async () => {
  console.log('2FA orchestration (handle2fa):');

  // A) No 2FA screen (logged straight in): must be a no-op -> 'none'.
  {
    const r = await handle2fa(makePage({ text: 'Occupancy dashboard', scan: { present: false, passPresent: false } }), { username: 'u', password: 'p', totpSecret: VALID }, 'bkx', quiet);
    ok(r === 'none', `no 2FA field -> 'none' (got '${r}')`);
  }

  // B) 2FA present + valid secret: fills, submits, returns 'done'. With buttons absent,
  //    clickVerify must fall back to pressing Enter exactly once.
  {
    const page = makePage({ text: 'Two-Factor Authentication', scan: { present: true, best: { info: { dataCy: 'otp-input' }, score: 100 } }, fill: { filled: true } });
    const r = await handle2fa(page, { username: 'u', password: 'p', totpSecret: VALID }, 'bkx', quiet);
    ok(r === 'done', `2FA + valid secret -> 'done' (got '${r}')`);
    ok(page._state.pressedEnter === 1, 'submitted exactly once (Enter fallback) when no verify button');
  }

  // C) 2FA present but NO secret for this hotel: hand to a human -> 'no-secret'.
  {
    const r = await handle2fa(makePage({ text: 'two-factor', scan: { present: true, best: { info: {}, score: 100 } } }), { username: 'u', password: 'p' }, 'bkx', quiet);
    ok(r === 'no-secret', `2FA + no totpSecret -> 'no-secret' (got '${r}')`);
  }

  // D) 2FA present + a truthy-but-invalid secret: totp() throws -> caught -> 'bad-secret'.
  {
    const r = await handle2fa(makePage({ text: 'two-factor', scan: { present: true, best: { info: {}, score: 100 } } }), { username: 'u', password: 'p', totpSecret: '!!!!' }, 'bkx', quiet);
    ok(r === 'bad-secret', `2FA + invalid secret -> 'bad-secret' (got '${r}')`);
  }

  // E) 2FA field found but the fill didn't take: hand off -> 'fill-failed' (no submit).
  {
    const page = makePage({ text: 'two-factor', scan: { present: true, best: { info: {}, score: 100 } }, fill: { filled: false } });
    const r = await handle2fa(page, { username: 'u', password: 'p', totpSecret: VALID }, 'bkx', quiet);
    ok(r === 'fill-failed', `2FA fill failed -> 'fill-failed' (got '${r}')`);
    ok(page._state.pressedEnter === 0 && page._state.clicked === 0, 'did NOT submit when the code could not be filled');
  }

  // F) page.evaluate throws throughout: must never throw, degrade to 'none'.
  {
    let threw = false; let r;
    try { r = await handle2fa(makePage({ throwEval: true }), { username: 'u', password: 'p', totpSecret: VALID }, 'bkx', quiet); } catch (_) { threw = true; }
    ok(!threw, 'never throws even when page.evaluate rejects');
    ok(r === 'none', `evaluate failure degrades to 'none' (got '${r}')`);
  }

  console.log(`\n  ALL ${pass} 2FA-orchestration assertions PASSED\n`);
})().catch((e) => { console.error('\n  FAILED:', e.message, '\n'); process.exit(1); });
