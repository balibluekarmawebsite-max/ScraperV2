// captcha.js — grab VHP's login CAPTCHA from the page and read it with the CNN.
//
// VHP shows the 6 CAPTCHA digits as an IMAGE just LEFT of the "Enter CAPTCHA" input.
// That image may be a <canvas> OR an <img> (data-URL / same-origin PNG) depending on
// the VHP build, so we look at BOTH. (Reading only <canvas> was a bug: if VHP uses an
// <img>, we'd grab some unrelated canvas and the CNN would confidently misread it.)
// We locate the image nearest-and-left-of the CAPTCHA input, draw it onto a 150x40
// canvas, read the R channel, and hand that to the CNN — so no PNG decoder is needed
// in Node.
const cnn = require('./captchaCnn');

// Shared in-browser snippet: sets `target` to the CAPTCHA image element (a <canvas>
// or a loaded <img>), or null. Prefers the image on the CAPTCHA input's row and to
// its left; else the widest wide-enough image. Also defines vis()/W() for callers.
const FIND_SRC = `
  const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1; } catch (_) { return false; } };
  const W = (e) => e.getBoundingClientRect().width;
  const imgOk = (e) => e.tagName !== 'IMG' || (e.complete && e.naturalWidth > 0);
  const sources = Array.from(document.querySelectorAll('canvas, img')).filter((e) => vis(e) && imgOk(e) && W(e) >= 40);
  const capInput = Array.from(document.querySelectorAll("input[data-cy='captcha-input-login'], input[placeholder*='captcha' i], input[name*='captcha' i]")).find(vis) || null;
  let target = null;
  if (capInput && sources.length) {
    const ir = capInput.getBoundingClientRect();
    const iy = ir.top + ir.height / 2, ix = ir.left, ih = ir.height;
    const rowLeft = sources.filter((e) => {
      const r = e.getBoundingClientRect();
      const cy = r.top + r.height / 2;
      return Math.abs(cy - iy) <= Math.max(ih, 24) && r.left < ix;
    });
    if (rowLeft.length) target = rowLeft.reduce((a, b) => (W(b) > W(a) ? b : a));
  }
  if (!target && sources.length) target = sources.reduce((a, b) => (W(b) > W(a) ? b : a));
`;

// Runs IN THE BROWSER. Returns the CAPTCHA as a 150x40 R-channel array (length 6000,
// row-major), or null. High-quality downscale to match PIL's resize on the trained
// model's inputs.
const GRAB_JS = `(() => {
  ${FIND_SRC}
  if (!target) return null;
  try {
    const tmp = document.createElement('canvas');
    tmp.width = 150; tmp.height = 40;
    const ctx = tmp.getContext('2d');
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(target, 0, 0, 150, 40);
    const data = ctx.getImageData(0, 0, 150, 40).data; // RGBA, row-major
    const r = new Array(6000);
    for (let i = 0; i < 6000; i++) r[i] = data[i * 4]; // R channel
    return r;
  } catch (_) { return null; } // tainted canvas / read failure
})()`;

// Click VHP's small "refresh CAPTCHA" control (just left of the image) to load a NEW
// image WITHOUT reloading the page or submitting. Returns true if it clicked something.
// Best-effort; used to avoid submitting a low-confidence read.
const REFRESH_JS = `(() => {
  ${FIND_SRC}
  if (!target) return false;
  const cr = target.getBoundingClientRect();
  const cmid = cr.top + cr.height / 2, cx = cr.left;
  const btns = Array.from(document.querySelectorAll("button, .q-btn, [role='button'], .q-icon, i"));
  for (const b of btns) {
    if (!vis(b)) continue;
    const r = b.getBoundingClientRect();
    const bmid = r.top + r.height / 2;
    // small, same row, just to the LEFT of the image (the refresh icon)
    if (r.width > 0 && r.width <= 60 && r.left < cx && cx - r.left < 110 && Math.abs(bmid - cmid) <= 28) {
      b.click();
      return true;
    }
  }
  return false;
})()`;

async function readCaptcha(page) {
  let rArr = null;
  try { rArr = await page.evaluate(GRAB_JS); } catch (_) { rArr = null; }
  if (!Array.isArray(rArr) || rArr.length !== 6000) return { digits: null, confidence: 0 };
  return cnn.predict(rArr);
}

async function refreshCaptcha(page) {
  try {
    const before = await page.evaluate(GRAB_JS);
    const clicked = await page.evaluate(REFRESH_JS);
    if (!clicked) return false;
    for (let i = 0; i < 12; i++) { // wait up to ~3.6s for the image to actually change
      await page.waitForTimeout(300);
      const now = await page.evaluate(GRAB_JS);
      if (now && before && pixelsDiffer(now, before)) return true;
    }
    return false;
  } catch (_) { return false; }
}

// Do two R-channel arrays differ? (element-wise with early-exit — cheaper than
// stringifying two 6000-element arrays each poll).
function pixelsDiffer(a, b) {
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true;
  return false;
}

// Clear the CAPTCHA input (wipes stale browser autofill / Vue-persisted values) so
// auto-login doesn't mistake leftover text for a human typing and back off. Vue-safe
// (native setter + input/change/blur). Returns true if a box was found and cleared.
const CLEAR_CAPTCHA_FN = () => {
  const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1; } catch (_) { return false; } };
  const el = Array.from(document.querySelectorAll("input[data-cy='captcha-input-login'], input[placeholder*='captcha' i], input[name*='captcha' i]")).find(vis);
  if (!el) return false;
  const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
  if (d && d.set) d.set.call(el, ''); else el.value = '';
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.dispatchEvent(new Event('blur', { bubbles: true }));
  return true;
};

async function clearCaptchaBox(page) {
  try { return !!(await page.evaluate(CLEAR_CAPTCHA_FN)); } catch (_) { return false; }
}

// Is the CAPTCHA input already non-empty? (a human may be typing — back off)
async function captchaBoxHasText(page) {
  try {
    const el = page.locator("input[data-cy='captcha-input-login'], input[placeholder*='captcha' i]").first();
    if ((await el.count()) === 0) return false;
    return ((await el.inputValue().catch(() => '')) || '').trim().length > 0;
  } catch (_) { return false; }
}

module.exports = { readCaptcha, refreshCaptcha, clearCaptchaBox, captchaBoxHasText, available: cnn.available };
