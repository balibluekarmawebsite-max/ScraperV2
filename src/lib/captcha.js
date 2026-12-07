// captcha.js — grab VHP's login CAPTCHA from the page and read it with the CNN.
//
// VHP paints the 6 digits on a <canvas> (~150x40) just LEFT of the "Enter CAPTCHA"
// input. We locate that canvas, read its pixels straight out of the browser (draw it
// onto a 150x40 canvas, getImageData, take the R channel), and hand that to the CNN.
// Reading pixels in-page means no PNG decoder / image library is needed in Node.
const cnn = require('./captchaCnn');

// Runs IN THE BROWSER. Returns the CAPTCHA as a 150x40 R-channel array (length
// 6000, row-major), or null. Mirrors captcha._find_captcha_image: prefer the canvas
// on the same row as the CAPTCHA input and to its left; else the widest canvas.
const GRAB_JS = `(() => {
  const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1; } catch (_) { return false; } };
  const wide = (c) => c.getBoundingClientRect().width;
  const input = Array.from(document.querySelectorAll("input[data-cy='captcha-input-login'], input[placeholder*='captcha' i], input[name*='captcha' i]")).find(vis) || null;
  let canvases = Array.from(document.querySelectorAll('canvas')).filter((c) => vis(c) && wide(c) >= 40);
  let target = null;
  if (input && canvases.length) {
    const ir = input.getBoundingClientRect();
    const iy = ir.top + ir.height / 2, ix = ir.left, ih = ir.height;
    const rowLeft = canvases.filter((c) => {
      const r = c.getBoundingClientRect();
      const cy = r.top + r.height / 2;
      return Math.abs(cy - iy) <= Math.max(ih, 24) && r.left < ix;
    });
    if (rowLeft.length) target = rowLeft.reduce((a, b) => (wide(b) > wide(a) ? b : a));
  }
  if (!target && canvases.length) target = canvases.reduce((a, b) => (wide(b) > wide(a) ? b : a));
  if (!target) return null;
  try {
    const tmp = document.createElement('canvas');
    tmp.width = 150; tmp.height = 40;
    const ctx = tmp.getContext('2d');
    ctx.drawImage(target, 0, 0, 150, 40);
    const data = ctx.getImageData(0, 0, 150, 40).data; // RGBA, row-major
    const r = new Array(6000);
    for (let i = 0; i < 6000; i++) r[i] = data[i * 4]; // R channel
    return r;
  } catch (_) { return null; } // tainted canvas / read failure
})()`;

// Click VHP's small "refresh CAPTCHA" control (just left of the digit canvas) to load
// a NEW image WITHOUT reloading the page or submitting. Returns true if the canvas
// pixels actually changed. Best-effort; used to avoid submitting a low-confidence read.
const REFRESH_JS = `(() => {
  const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1; } catch (_) { return false; } };
  const canvases = Array.from(document.querySelectorAll('canvas')).filter((c) => vis(c) && c.getBoundingClientRect().width >= 40);
  if (!canvases.length) return false;
  const canvas = canvases.reduce((a, b) => (b.getBoundingClientRect().width > a.getBoundingClientRect().width ? b : a));
  const cr = canvas.getBoundingClientRect();
  const cmid = cr.top + cr.height / 2, cx = cr.left;
  const btns = Array.from(document.querySelectorAll("button, .q-btn, [role='button']"));
  for (const b of btns) {
    if (!vis(b)) continue;
    const r = b.getBoundingClientRect();
    const bmid = r.top + r.height / 2;
    // small, same row, just to the LEFT of the digit canvas (the refresh icon)
    if (r.width > 0 && r.width <= 60 && r.left < cx && cx - r.left < 90 && Math.abs(bmid - cmid) <= 28) {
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

// Is the CAPTCHA input already non-empty? (a human may be typing — back off)
async function captchaBoxHasText(page) {
  try {
    const el = page.locator("input[data-cy='captcha-input-login'], input[placeholder*='captcha' i]").first();
    if ((await el.count()) === 0) return false;
    return ((await el.inputValue().catch(() => '')) || '').trim().length > 0;
  } catch (_) { return false; }
}

module.exports = { readCaptcha, refreshCaptcha, captchaBoxHasText, available: cnn.available };
