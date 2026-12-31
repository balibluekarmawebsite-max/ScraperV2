#!/usr/bin/env node
// Scraper-driven VHP financial export (step 2 of the self-contained finance pull).
//
// Opens the GL Closing "Financial Statement" dialog, SETS the Accounting Period to a target
// month (the period probe proved we can drive this calendar), clicks that statement's
// export-to-gsheet icon, then POLLS the linked Google Sheet until it flips to the target
// period. That poll is both the "export finished" signal AND the safety gate — we only trust
// the sheet once it shows the month we asked for, so a stale month (e.g. Ubud on October) can
// never slip through.
//
//   node src/finance-export.js bkubud --statement=pnl --period=2026-11
//   node src/finance-export.js bkvillage --statement=balance_sheet --period=2026-11
//
// This DOES export (that's the point — it updates the gsheet). It ONLY ever touches the
// FINANCIAL STATEMENT dialog's period field and ONE row's export icon; it NEVER clicks CLOSE
// MONTH / CLOSE YEAR / POSTING. Heavily instrumented so the first runs show exactly what the
// export click does.

const hotels = require('../config/hotels');
const { connect, cdpAlive } = require('./lib/browser');
const { loadFinanceConfig, resolveSheet } = require('./lib/finance');
const { fetchSheetCsv, extractAccountingPeriod } = require('./lib/sheets');

const GL_CLOSING_URL = 'https://e1-vhp.com/app/GL/closing';
const VC_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

// statement -> a regex that matches that row's Description in the dialog table.
const STATEMENT_MATCH = {
  pnl: /p\s*&?\s*l|pnl|profit|consolidat/i,
  balance_sheet: /balance\s*sheet/i,
  cash_flow: /cash\s*flow/i,
};
// Buttons we may safely auto-click if a confirm pops after the export icon (NEVER close/delete).
const SAFE_CONFIRM = /^(ok|yes|export|confirm|save|download|proceed)$/i;

const ARGS = process.argv.slice(2);
const HOTEL_KEY = ARGS.find((a) => !a.startsWith('--'));
const STATEMENT = ((ARGS.find((a) => a.startsWith('--statement=')) || '').split('=')[1] || 'pnl').toLowerCase();
const PERIOD_ARG = (ARGS.find((a) => a.startsWith('--period=')) || '').split('=')[1] || '';
const POLL_MS = Number((ARGS.find((a) => a.startsWith('--poll=')) || '').split('=')[1]) || 120000;

function resolveHotel(key) {
  if (!key) return null;
  const k = key.toLowerCase();
  return hotels.find((h) => h.code.toLowerCase() === k || (h.property || '').toLowerCase() === k) || null;
}
const z = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
const fmtVhp = (d) => `${z(d.getDate())}/${z(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}`;
const ym = (y, m) => `${y}-${z(m)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- V-Calendar primitives (proven by src/probe-fs-period.js) ------------------------------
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
    } catch (_) { /* next */ }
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

async function openDialogCalendar(dialog, page) {
  const inputs = dialog.locator('input');
  const nIn = await inputs.count();
  let periodInput = null;
  for (let i = 0; i < nIn; i++) {
    const v = ((await inputs.nth(i).inputValue().catch(() => '')) || '').trim();
    if (/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(v)) { periodInput = inputs.nth(i); break; }
  }
  if (!periodInput) return null;
  for (const op of [dialog.locator('.q-field__append .q-icon').first(), dialog.locator("i[class*='calendar']").first(), periodInput]) {
    try {
      if ((await op.count()) && (await op.isVisible().catch(() => false))) {
        await op.click({ force: true }).catch(() => {});
        await page.waitForTimeout(900);
        if (await page.locator('.vc-day').first().count()) break;
      }
    } catch (_) { /* next opener */ }
  }
  return periodInput;
}

async function pollSheet(id, tab, year, month, timeoutMs) {
  const started = Date.now();
  let last = null;
  let n = 0;
  while (Date.now() - started < timeoutMs) {
    n++;
    try {
      const f = await fetchSheetCsv(id, { tab });
      const p = extractAccountingPeriod(f.csv);
      last = p;
      const secs = Math.round((Date.now() - started) / 1000);
      console.log(`   poll #${n} (+${secs}s): sheet shows ${p ? ym(p.year, p.month) : 'no period'}  (${f.bytes} bytes)`);
      if (p && p.year === year && p.month === month) return { ok: true, period: p, polls: n };
    } catch (e) { console.log(`   poll #${n}: fetch error — ${e.message}`); }
    await sleep(6000);
  }
  return { ok: false, period: last, polls: n };
}

(async () => {
  const hotel = resolveHotel(HOTEL_KEY);
  if (!hotel) {
    console.error(`usage: node src/finance-export.js <hotel> --statement=pnl|balance_sheet|cash_flow --period=YYYY-MM\n  hotels: ${hotels.map((h) => h.code).join(', ')}`);
    process.exit(2);
  }
  const matcher = STATEMENT_MATCH[STATEMENT];
  if (!matcher) { console.error(`unknown --statement=${STATEMENT} (pnl | balance_sheet | cash_flow)`); process.exit(2); }
  const m = /^(\d{4})-(\d{1,2})$/.exec(PERIOD_ARG);
  if (!m) { console.error('need --period=YYYY-MM, e.g. --period=2026-11'); process.exit(2); }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const first = new Date(year, month - 1, 1);
  const last = new Date(year, month, 0);

  // Resolve the sheet id/tab (for the verify poll) from config/finance.js.
  let sheet = null;
  try { sheet = resolveSheet(loadFinanceConfig(), hotel.property, STATEMENT); } catch (_) { /* optional */ }
  const pollTab = sheet && sheet.tab ? sheet.tab : (STATEMENT === 'pnl' ? 'CONSILIDATION (IDR)' : STATEMENT === 'balance_sheet' ? 'BS-Rp' : 'CASH FLOW');

  console.log(`\n=== VHP financial export — ${hotel.code} (${hotel.property}) / ${STATEMENT} / ${ym(year, month)} ===`);
  console.log(`target period: ${fmtVhp(first)} - ${fmtVhp(last)}`);
  console.log(`verify sheet : ${sheet && sheet.id ? `${sheet.id} (tab "${pollTab}")` : 'NONE in config — will skip the sheet verify'}`);

  if (!(await cdpAlive(hotel.port))) { console.error(`❌ no live window for ${hotel.code} on port ${hotel.port}. Open + log in first.`); process.exit(1); }
  const { page } = await connect(hotel);

  console.log(`\n→ ${GL_CLOSING_URL}`);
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

  // [2] Set the Accounting Period.
  console.log('[2] setting the Accounting Period …');
  const periodInput = await openDialogCalendar(dialog, page);
  if (!periodInput) { console.log('   ❌ Accounting Period field not found — aborting (nothing exported).'); process.exit(1); }
  const okStart = await clickVcDay(page, first);
  await page.waitForTimeout(600);
  const okEnd = await clickVcDay(page, last);
  await page.waitForTimeout(600);
  const shownPeriod = ((await periodInput.inputValue().catch(() => '')) || '').trim();
  const periodOk = shownPeriod.includes(fmtVhp(first)) && shownPeriod.includes(fmtVhp(last));
  console.log(`   period now = "${shownPeriod}" (start=${okStart}, end=${okEnd}) -> ${periodOk ? 'OK' : 'NOT SET'}`);
  if (!periodOk) { console.log('   ❌ could not set the period — aborting so we do NOT export the wrong month.'); process.exit(1); }

  // [3] Find the statement row and click its export icon.
  const rows = dialog.locator('table tbody tr, .q-table tbody tr, .q-virtual-scroll__content tr');
  const nRows = await rows.count();
  let targetIdx = -1;
  let targetCells = null;
  for (let i = 0; i < nRows; i++) {
    const cells = (await rows.nth(i).locator('td').allInnerTexts().catch(() => [])).map((c) => c.replace(/\s+/g, ' ').trim());
    if (cells.some((c) => matcher.test(c))) { targetIdx = i; targetCells = cells; break; }
  }
  if (targetIdx < 0) {
    console.log(`[3] ❌ no row matched ${matcher} for ${STATEMENT}. Rows:`);
    for (let i = 0; i < nRows; i++) console.log(`      row[${i}] = ${JSON.stringify((await rows.nth(i).locator('td').allInnerTexts().catch(() => [])).map((c) => c.replace(/\s+/g, ' ').trim()))}`);
    process.exit(1);
  }
  console.log(`[3] matched ${STATEMENT} row ${targetIdx}: ${JSON.stringify(targetCells)}`);
  const dialogsBefore = await page.locator('.q-dialog').count().catch(() => 0);
  const ctl = rows.nth(targetIdx).locator('td').last().locator("a, button, img, [role=button], [class*=btn], [class*=export], .q-icon, i").first();
  console.log(`[4] clicking the export icon (found=${await ctl.count()}) …`);
  const dlP = page.waitForEvent('download', { timeout: 8000 }).catch(() => null);
  const popupP = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null);
  if (await ctl.count()) await ctl.click({ force: true }).catch((e) => console.log(`   (click) ${e.message}`));
  else await rows.nth(targetIdx).locator('td').last().click({ force: true }).catch(() => {});
  await page.waitForTimeout(2000);

  // [5] Report + handle whatever the export produced (toast / confirm / download / popup).
  const [dl, popup] = await Promise.all([dlP, popupP]);
  if (dl) console.log(`[5] a DOWNLOAD started: ${dl.suggestedFilename ? dl.suggestedFilename() : '?'} (export may be a file, not a gsheet push — tell me and I'll adjust)`);
  if (popup) { console.log(`[5] a NEW TAB opened: ${popup.url()}`); await popup.close().catch(() => {}); }
  const dialogsAfter = await page.locator('.q-dialog').count().catch(() => 0);
  if (dialogsAfter > dialogsBefore) {
    const confirm = page.locator('.q-dialog').last();
    const text = ((await confirm.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const btns = (await confirm.locator('button').allInnerTexts().catch(() => [])).map((s) => s.trim()).filter(Boolean);
    console.log(`[5] a confirm dialog appeared: "${text}"  buttons=${JSON.stringify(btns)}`);
    const okBtn = confirm.locator('button').filter({ hasText: SAFE_CONFIRM }).first();
    if (await okBtn.count()) {
      const label = (await okBtn.innerText().catch(() => '')).trim();
      console.log(`   auto-accepting with the "${label}" button …`);
      await okBtn.click().catch((e) => console.log(`   (confirm click) ${e.message}`));
      await page.waitForTimeout(1500);
    } else {
      console.log('   (no clearly-safe button — leaving it; if an export confirm is on screen, click its OK/Yes yourself)');
    }
  } else {
    // Look for a toast / notification that often signals a gsheet export.
    const toast = ((await page.locator('.q-notification, .q-notification__message, [class*=toast]').allInnerTexts().catch(() => [])) || []).map((s) => s.trim()).filter(Boolean);
    console.log(`[5] no new dialog. toast/notification text: ${JSON.stringify(toast)}`);
  }

  // [6] Verify: poll the linked sheet until it shows the target period.
  if (sheet && sheet.id) {
    console.log(`[6] verifying — polling the Google Sheet until it shows ${ym(year, month)} (up to ${Math.round(POLL_MS / 1000)}s) …`);
    const res = await pollSheet(sheet.id, pollTab, year, month, POLL_MS);
    if (res.ok) console.log(`\n✅ EXPORT CONFIRMED — the sheet now shows ${ym(res.period.year, res.period.month)} after ${res.polls} poll(s). Ready to post with:\n   node src/finance.js --hotels=${hotel.code} --statements=${STATEMENT}`);
    else console.log(`\n⚠️  sheet did NOT reach ${ym(year, month)} within ${Math.round(POLL_MS / 1000)}s (last seen: ${res.period ? ym(res.period.year, res.period.month) : 'none'}). Could be gviz caching OR the export needs a different click — paste [4]/[5] above.`);
  } else {
    console.log('[6] no sheet id in config — skipping the verify poll. Check the sheet by hand, then post.');
  }

  console.log('\n=== export run done — paste this WHOLE output back ===');
  process.exit(0);
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
