// Browser test (needs Chromium) — proves autologin.fillCreds() finds and fills the
// username + password in the live DOM the way auto-login relies on, across the form
// shapes VHP can present. This guards a subtle bug class: passing the browser function
// to page.evaluate as a STRING (with an arg) does not call it — it must be a real
// function. Not part of `npm test` (which is browser-free); run with:
//
//   npm run test:browser
//
const { chromium } = require('playwright');
const { fillCreds, clickSubmit } = require('../src/lib/autologin');

const CASES = [
  {
    name: 'clean form (username has data-cy=username-input-login — VHP 8.7)',
    html: `<form>
      <input data-cy="username-input-login" placeholder="Username" type="text">
      <input type="password" placeholder="Password">
      <input data-cy="captcha-input-login" placeholder="Enter CAPTCHA" type="text">
    </form>`,
    wantUserDc: 'username-input-login',
  },
  {
    name: 'fallback (username has NO data-cy, only a floating label/placeholder)',
    html: `<form>
      <input placeholder="Username" type="text">
      <input type="password">
      <input data-cy="captcha-input-login" placeholder="Enter CAPTCHA" type="text">
    </form>`,
    wantUserPlaceholder: 'Username',
  },
  {
    name: 'hotelcode @-field present (must be skipped, not filled as username)',
    html: `<form>
      <input value="@bkubud" type="text">
      <input placeholder="Username" type="text">
      <input type="password">
      <input data-cy="captcha-input-login" type="text">
    </form>`,
    wantUserPlaceholder: 'Username',
  },
];

// clickSubmit must trigger AT MOST ONE real submit per call, even when the login form
// re-renders/detaches the button on submit (the Quasar/Vue SPA behavior). This guards
// the breaker invariant: one recorded failure == one real failed login.
async function runClickSubmitTests(browser) {
  let ok = true;
  const SUBMIT_CASES = [
    {
      name: 'submit button that re-renders on submit → exactly 1 submit',
      html: `<form id="f">
        <input data-cy="captcha-input-login" type="text">
        <button type="submit">LOG IN</button>
      </form>`,
    },
    {
      name: 'Quasar-style non-submit button (role/text) that re-renders → exactly 1 submit',
      html: `<form id="f">
        <input data-cy="captcha-input-login" type="text">
        <button type="button" role="button">LOG IN</button>
      </form>`,
    },
  ];
  for (const c of SUBMIT_CASES) {
    const page = await browser.newPage();
    await page.setContent(c.html);
    // Count "submits" and, on each, REPLACE the button (simulate an SPA re-render that
    // detaches the matched element) so any second click strategy would hit a fresh node.
    await page.evaluate(() => {
      window.__submits = 0;
      const bump = () => {
        window.__submits++;
        const old = document.querySelector('button');
        if (old) { const n = old.cloneNode(true); old.replaceWith(n); wire(n); }
      };
      function wire(btn) {
        if (btn.getAttribute('type') === 'submit') return; // submit handled by form
        btn.addEventListener('click', (e) => { e.preventDefault(); bump(); });
      }
      document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); bump(); });
      wire(document.querySelector('button'));
    });
    const cap = page.locator("input[data-cy='captcha-input-login']").first();
    const returned = await clickSubmit(page, cap);
    const submits = await page.evaluate(() => window.__submits);
    const good = returned === true && submits === 1;
    ok = ok && good;
    console.log(`  ${good ? 'ok' : 'FAIL'}: ${c.name} (submits=${submits}, returned=${returned})`);
    await page.close();
  }
  return ok;
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  let allOk = true;
  for (const c of CASES) {
    const page = await browser.newPage();
    await page.setContent(c.html);
    const f = await fillCreds(page, { username: 'myuser', password: 'mypass123' });
    const vals = await page.evaluate(() =>
      Array.from(document.querySelectorAll('input')).map((i) => ({ dc: i.getAttribute('data-cy') || '', ph: i.getAttribute('placeholder') || '', type: i.type, val: i.value }))
    );
    const pw = vals.find((v) => v.type === 'password');
    const cap = vals.find((v) => v.dc === 'captcha-input-login');
    const filledUser = vals.find((v) => v.val === 'myuser');

    const returnedObj = f && typeof f === 'object' && 'userOk' in f; // the undefined-return regression
    const userStuck = f.userOk && !!filledUser;
    const passStuck = f.passOk && pw && pw.val === 'mypass123';
    const captchaUntouched = cap && cap.val === '';
    const rightUser =
      (c.wantUserDc ? filledUser && filledUser.dc === c.wantUserDc : true) &&
      (c.wantUserPlaceholder ? filledUser && filledUser.ph === c.wantUserPlaceholder : true);
    const hotelcodeUntouched = c.name.includes('hotelcode') ? !!vals.find((v) => v.val === '@bkubud') : true;

    const ok = returnedObj && userStuck && passStuck && captchaUntouched && rightUser && hotelcodeUntouched;
    allOk = allOk && ok;
    console.log(`  ${ok ? 'ok' : 'FAIL'}: ${c.name}`);
    if (!ok) {
      console.log(`     returned=${JSON.stringify(f)}`);
      console.log(`     filledUser=${JSON.stringify(filledUser)} pw='${pw ? pw.val : ''}' captcha='${cap ? cap.val : ''}'`);
      console.log(`     checks: obj=${returnedObj} user=${userStuck} pass=${passStuck} capUntouched=${captchaUntouched} rightUser=${rightUser} hotelcodeUntouched=${hotelcodeUntouched}`);
    }
    await page.close();
  }
  const submitOk = await runClickSubmitTests(browser);
  allOk = allOk && submitOk;
  await browser.close();
  if (allOk) { console.log('\n✅ AUTOLOGIN BROWSER TESTS PASSED (fillCreds + clickSubmit)'); process.exit(0); }
  console.log('\n❌ AUTOLOGIN BROWSER TESTS FAILED'); process.exit(1);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
