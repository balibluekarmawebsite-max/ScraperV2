// debug-login.js — inspect the VHP login form. SAFE: it never fills or submits, so
// it can't cause a failed login. Use it to fix the username selector and the CAPTCHA
// preprocessing.
//
//   node src/debug-login.js bkubud
//
// It prints every input's attributes, every <canvas> and every <img>, says whether the
// CAPTCHA it found is a canvas or an image, saves that image (raw + the 150x40 the
// model actually sees) into output/, and prints what the CNN reads it as. Open the
// saved PNGs to see what the model is being fed, and compare the reading to the digits
// shown in the window.
const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const { chromium } = require('playwright');
const { cdpAlive, cdpEndpoint, OUTPUT_DIR } = require('./lib/browser');
const cnn = require('./lib/captchaCnn');

const code = process.argv[2] || 'bkubud';
const hotel = hotels.find((h) => h.code === code);

// Runs in the browser. Dumps form controls + both kinds of image, and grabs the chosen
// CAPTCHA image (canvas OR img) the same way captcha.js does.
const DEBUG_JS = `(() => {
  const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1; } catch (_) { return false; } };
  const W = (e) => e.getBoundingClientRect().width;
  const imgOk = (e) => e.tagName !== 'IMG' || (e.complete && e.naturalWidth > 0);

  const inputs = Array.from(document.querySelectorAll('input')).map((e) => {
    const r = e.getBoundingClientRect();
    return {
      type: e.getAttribute('type') || '', dataCy: e.getAttribute('data-cy') || '',
      name: e.getAttribute('name') || '', id: e.id || '',
      placeholder: e.getAttribute('placeholder') || '', autocomplete: e.getAttribute('autocomplete') || '',
      valueLen: (e.value || '').length, startsAt: (e.value || '').charAt(0) === '@', visible: vis(e),
      x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
    };
  });
  const canvases = Array.from(document.querySelectorAll('canvas')).map((c) => {
    const r = c.getBoundingClientRect();
    return { intrinsicW: c.width, intrinsicH: c.height, dispW: Math.round(r.width), dispH: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top), visible: vis(c) };
  });
  const imgs = Array.from(document.querySelectorAll('img')).map((im) => {
    const r = im.getBoundingClientRect();
    const src = im.getAttribute('src') || '';
    return { srcKind: src.slice(0, 5) === 'data:' ? 'data-url' : (src ? 'url' : 'none'), srcHead: src.slice(0, 48), naturalW: im.naturalWidth, naturalH: im.naturalHeight, dispW: Math.round(r.width), dispH: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top), complete: im.complete, visible: vis(im) };
  });

  // Choose the CAPTCHA image exactly like captcha.js (canvas OR loaded img).
  const sources = Array.from(document.querySelectorAll('canvas, img')).filter((e) => vis(e) && imgOk(e) && W(e) >= 40);
  const capInput = Array.from(document.querySelectorAll("input[data-cy='captcha-input-login'], input[placeholder*='captcha' i], input[name*='captcha' i]")).find(vis) || null;
  let target = null;
  if (capInput && sources.length) {
    const ir = capInput.getBoundingClientRect(); const iy = ir.top + ir.height / 2, ix = ir.left, ih = ir.height;
    const rl = sources.filter((e) => { const r = e.getBoundingClientRect(); return Math.abs((r.top + r.height / 2) - iy) <= Math.max(ih, 24) && r.left < ix; });
    if (rl.length) target = rl.reduce((a, b) => (W(b) > W(a) ? b : a));
  }
  if (!target && sources.length) target = sources.reduce((a, b) => (W(b) > W(a) ? b : a));

  let rawPng = null, smallPng = null, r = null, chosen = null;
  if (target) {
    const tr = target.getBoundingClientRect();
    const iw = target.tagName === 'IMG' ? target.naturalWidth : target.width;
    const ih2 = target.tagName === 'IMG' ? target.naturalHeight : target.height;
    chosen = { tag: target.tagName, intrinsicW: iw, intrinsicH: ih2, dispW: Math.round(tr.width), dispH: Math.round(tr.height) };
    try {
      if (target.tagName === 'IMG') {
        const nat = document.createElement('canvas'); nat.width = iw || 150; nat.height = ih2 || 40;
        nat.getContext('2d').drawImage(target, 0, 0); rawPng = nat.toDataURL('image/png');
      } else { rawPng = target.toDataURL('image/png'); }
    } catch (_) {}
    try {
      const tmp = document.createElement('canvas'); tmp.width = 150; tmp.height = 40;
      const ctx = tmp.getContext('2d'); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(target, 0, 0, 150, 40);
      smallPng = tmp.toDataURL('image/png');
      const data = ctx.getImageData(0, 0, 150, 40).data; r = new Array(6000);
      for (let i = 0; i < 6000; i++) r[i] = data[i * 4];
    } catch (_) {}
  }
  return { url: location.href, inputs, canvases, imgs, chosen, rawPng, smallPng, r };
})()`;

function savePng(dataUrl, file) {
  if (!dataUrl || !dataUrl.includes(',')) return false;
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(file, Buffer.from(dataUrl.split(',', 2)[1], 'base64'));
  return true;
}

(async () => {
  if (!hotel) { console.error('unknown hotel:', code); process.exit(1); }
  if (!(await cdpAlive(hotel.port))) {
    console.error(`no open window for ${code} on port ${hotel.port} — run: node src/open.js ${code}`);
    process.exit(1);
  }
  const browser = await chromium.connectOverCDP(cdpEndpoint(hotel.port));
  const page = browser.contexts()[0].pages()[0];
  const d = await page.evaluate(DEBUG_JS);

  console.log('\nURL:', d.url);
  console.log('\n=== INPUTS (the username field is the first visible text input that is NOT @hotelcode / captcha) ===');
  for (const i of d.inputs) console.log('  ', JSON.stringify(i));
  console.log('\n=== CANVASES ===');
  if (!d.canvases.length) console.log('   (none)');
  for (const c of d.canvases) console.log('  ', JSON.stringify(c));
  console.log('\n=== IMAGES ===');
  if (!d.imgs.length) console.log('   (none)');
  for (const im of d.imgs) console.log('  ', JSON.stringify(im));
  console.log('\n=== CHOSEN CAPTCHA IMAGE ===');
  console.log('  ', JSON.stringify(d.chosen), d.chosen ? `(it is an <${d.chosen.tag.toLowerCase()}>)` : '(nothing found!)');

  const rawFile = path.join(OUTPUT_DIR, `captcha_raw_${code}.png`);
  const smallFile = path.join(OUTPUT_DIR, `captcha_150x40_${code}.png`);
  if (savePng(d.rawPng, rawFile)) console.log('\n  saved raw image   ->', rawFile);
  if (savePng(d.smallPng, smallFile)) console.log('  saved 150x40 (what the model sees) ->', smallFile);

  if (Array.isArray(d.r) && d.r.length === 6000) {
    const res = cnn.predict(d.r);
    console.log('\n=== CNN READING ===');
    console.log('   digits:', res.digits, '| confidence:', res.confidence.toFixed(4));
    console.log('   >>> compare this to the digits actually shown in the browser window <<<');
  } else {
    console.log('\n   (could not grab CAPTCHA pixels — is the login form showing?)');
  }

  await browser.close().catch(() => {});
  process.exit(0);
})().catch((e) => { console.error('ERR:', e.message); process.exit(1); });
