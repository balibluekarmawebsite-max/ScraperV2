#!/usr/bin/env node
// PROBE — can the scraper DRIVE the GL Closing "Financial Statement" Accounting Period
// calendar? This is step 1 of the "scraper sets the period, then exports" feature. It opens
// the dialog, dumps the period field + calendar DOM, then tries to set the Accounting Period
// to a target month using the SAME V-Calendar day-cell driving the daily reports already use
// (src/lib/filters.js clickVcDay). It reports whether the field ends up on the right range.
//
// READ-ONLY and SAFE: it NEVER clicks an export icon and NEVER clicks OK, so nothing is
// exported or committed. It clicks CANCEL at the end to discard the uncommitted period.
//
// Usage (run from ScraperV2, with that hotel's window open + logged in):
//   node src/probe-fs-period.js bkubud --period=2026-11
//
// Paste the WHOLE output back.

const hotels = require('../config/hotels');
const { connect, cdpAlive } = require('./lib/browser');

const GL_CLOSING_URL = 'https://e1-vhp.com/app/GL/closing';
const VC_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

const ARGS = process.argv.slice(2);
const HOTEL_KEY = ARGS.find((a) => !a.startsWith('--'));
const PERIOD_ARG = (ARGS.find((a) => a.startsWith('--period=')) || '').split('=')[1] || '';

function resolveHotel(key) {
  if (!key) return null;
  const k = key.toLowerCase();
  return hotels.find((h) => h.code.toLowerCase() === k || (h.property || '').toLowerCase() === k) || null;
}
const z = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
const fmtVhp = (d) => `${z(d.getDate())}/${z(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}`;

// --- V-Calendar primitives (faithful copies of src/lib/filters.js, kept inline so this
//     probe is self-contained; promoted to a shared lib once proven) -----------------------
async function vcDisplayedMonths(page) {
  const titles = page.locator('.vc-title');
  const n = await titles.count();
  const out = [];
  for (let i = 0; i < n; i++) {
    const words = ((await titles.nth(i).textContent().catch(() => '')) || '').trim().split(/\s+/);
    if (words.length >= 2) {
      const mi = VC_MONTHS.indexOf(words[0].toLowerCase());
      const yr = Number(words[words.length - 1]);
      if (mi >= 0 && Number.isFinite(yr)) out.push(yr * 12 + (mi + 1));
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

async function vcClickArrow(page, dir) {
  const sels = dir === 'left'
    ? ['.vc-arrow.is-left', '.vc-prev', "[class*='vc-arrow'][class*='left']"]
    : ['.vc-arrow.is-right', '.vc-next', "[class*='vc-arrow'][class*='right']"];
  for (const s of sels) {
    const el = page.locator(s).first();
    try {
      if ((await el.count()) && (await el.isVisible().catch(() => false))) { await el.click({ force: true }); return true; }
    } catch (_) { /* try next selector */ }
  }
  return false;
}

async function clickVcDay(page, date, maxNav = 24) {
  const iso = isoDate(date);
  const wantYM = date.getFullYear() * 12 + (date.getMonth() + 1);
  const inner = page.locator(`.id-${iso}.in-month .vc-day-content`).first();
  const cell = page.locator(`.id-${iso}.in-month`).first();
  for (let i = 0; i < maxNav; i++) {
    const shown = await vcDisplayedMonths(page);
    if (shown.length) {
      if (wantYM < shown[0]) { await vcClickArrow(page, 'left'); }
      else if (wantYM > shown[shown.length - 1]) { await vcClickArrow(page, 'right'); }
      else {
        if ((await inner.count()) && (await inner.isVisible().catch(() => false))) { await inner.click({ force: true }); return true; }
        if ((await cell.count()) && (await cell.isVisible().catch(() => false))) { await cell.click({ force: true }); return true; }
      }
    }
    await page.waitForTimeout(400);
  }
  if (await inner.count()) { await inner.click({ force: true }).catch(() => {}); return true; }
  return false;
}

async function dumpCalendar(page, tag, firstIso) {
  const vcDays = await page.locator('.vc-day').count().catch(() => 0);
  const vcTitles = await page.locator('.vc-title').allInnerTexts().catch(() => []);
  const vcArrows = await page.locator("[class*='vc-arrow']").count().catch(() => 0);
  const qdate = await page.locator('.q-date').count().catch(() => 0);
  const sampleDay = await page.locator('.vc-day.in-month').first().getAttribute('class').catch(() => null);
  const idCell = await page.locator(`.id-${firstIso}`).count().catch(() => 0);
  console.log(`   [${tag}] .vc-day=${vcDays}  .vc-title=${JSON.stringify(vcTitles)}  vc-arrows=${vcArrows}  .q-date=${qdate}`);
  console.log(`   [${tag}] sample in-month class=${JSON.stringify(sampleDay)}  .id-${firstIso} present=${idCell}`);
}

(async () => {
  const hotel = resolveHotel(HOTEL_KEY);
  if (!hotel) {
    console.error(`usage: node src/probe-fs-period.js <hotel> --period=YYYY-MM\n  hotels: ${hotels.map((h) => h.code).join(', ')}`);
    process.exit(2);
  }
  const m = /^(\d{4})-(\d{1,2})$/.exec(PERIOD_ARG);
  if (!m) { console.error('need --period=YYYY-MM, e.g. --period=2026-11'); process.exit(2); }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const first = new Date(year, month - 1, 1);
  const last = new Date(year, month, 0); // day 0 of next month = last day of THIS month
  const firstIso = isoDate(first);

  console.log(`\n=== FS period probe — ${hotel.code} (${hotel.property}, port ${hotel.port}) ===`);
  console.log(`target period: ${fmtVhp(first)} - ${fmtVhp(last)}  (${firstIso} .. ${isoDate(last)})`);

  if (!(await cdpAlive(hotel.port))) {
    console.error(`❌ no live window for ${hotel.code} on port ${hotel.port}. Open + log in that window first, then retry.`);
    process.exit(1);
  }
  const { page } = await connect(hotel);

  console.log(`\n→ navigating to ${GL_CLOSING_URL}`);
  await page.goto(GL_CLOSING_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log(`  (goto) ${e.message}`));
  await page.waitForTimeout(2500);
  const lastClose = await page.locator('text=/Last Close/i').first().textContent().catch(() => null);
  if (lastClose) console.log(`  ${lastClose.trim()}`);

  const btn = page.locator('button:has-text("FINANCIAL STATEMENT"), button:has-text("Financial Statement")').first();
  if (!(await btn.count())) { console.log('❌ FINANCIAL STATEMENT button not found'); process.exit(1); }
  console.log('\n[1] opening FINANCIAL STATEMENT dialog …');
  await btn.click();
  await page.waitForTimeout(2000);
  const dialog = page.locator('.q-dialog, [role=dialog], .modal').first();
  await dialog.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});

  // Find the Accounting Period field = a dialog input whose value looks like a DD/MM/YY date.
  const inputs = dialog.locator('input');
  const nIn = await inputs.count();
  let periodInput = null;
  let before = '';
  for (let i = 0; i < nIn; i++) {
    const v = ((await inputs.nth(i).inputValue().catch(() => '')) || '').trim();
    if (/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(v)) { periodInput = inputs.nth(i); before = v; break; }
  }
  if (!periodInput) {
    console.log('[2] Accounting Period field NOT FOUND. All dialog inputs:');
    for (let i = 0; i < nIn; i++) console.log(`      input[${i}] = "${await inputs.nth(i).inputValue().catch(() => '?')}"`);
    process.exit(1);
  }
  console.log(`[2] Accounting Period field found — value BEFORE = "${before}"`);

  console.log('[3] calendar DOM BEFORE opening:');
  await dumpCalendar(page, 'before', firstIso);

  console.log('[4] opening the period calendar …');
  let opened = false;
  const openers = [
    dialog.locator('.q-field__append .q-icon').first(),
    dialog.locator("i[class*='calendar']").first(),
    periodInput,
  ];
  for (const op of openers) {
    try {
      if ((await op.count()) && (await op.isVisible().catch(() => false))) {
        await op.click({ force: true }).catch(() => {});
        await page.waitForTimeout(900);
        if (await page.locator('.vc-day, .q-date').first().count()) { opened = true; break; }
      }
    } catch (_) { /* try next opener */ }
  }
  console.log(`   calendar opened: ${opened}`);
  console.log('[4b] calendar DOM AFTER opening:');
  await dumpCalendar(page, 'after-open', firstIso);

  console.log(`[5] setting range ${fmtVhp(first)} → ${fmtVhp(last)} via V-Calendar clicks …`);
  const okStart = await clickVcDay(page, first);
  await page.waitForTimeout(600);
  const okEnd = await clickVcDay(page, last);
  await page.waitForTimeout(600);
  console.log(`   clicked start=${okStart}, end=${okEnd}`);

  const after = ((await periodInput.inputValue().catch(() => '')) || '').trim();
  const want = `${fmtVhp(first)} - ${fmtVhp(last)}`;
  console.log(`[6] Accounting Period AFTER = "${after}"   (wanted "${want}")`);
  const matched = after.includes(fmtVhp(first)) && after.includes(fmtVhp(last));
  console.log(`   => ${matched ? '✅ PERIOD SET CORRECTLY — the scraper can drive this calendar' : '❌ did NOT match — paste the dumps above so I can adjust the selectors'}`);

  console.log('\n[7] READ-ONLY: NOT clicking export, NOT clicking OK. Clicking CANCEL to discard …');
  const cancel = dialog.locator('button:has-text("CANCEL"), button:has-text("Cancel")').first();
  if (await cancel.count()) await cancel.click().catch(() => {});

  console.log('\n=== probe done — paste this WHOLE output back ===');
  process.exit(0);
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
