// Drive VHP's GL Closing "Financial Statement" dialog to export a statement for a target
// month, then verify the linked Google Sheet flipped to that period. This is the reusable
// core proven by src/probe-fs-period.js (calendar driving) and exercised live by
// src/finance-export.js; finance.js --export-first calls exportStatement() so a finance pull
// sets the period and re-exports itself instead of trusting whatever month a human last left
// in the sheet.
//
// It ONLY ever touches the FINANCIAL STATEMENT dialog's period field and ONE row's export
// icon (+ the "Sure to export? Yes" confirm). It NEVER touches CLOSE MONTH / CLOSE YEAR /
// POSTING.

const { fetchSheetCsv, extractAccountingPeriod } = require('./sheets');

const GL_CLOSING_URL = 'https://e1-vhp.com/app/GL/closing';
const VC_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

// statement -> a regex matching that row's Description in the dialog table.
const STATEMENT_MATCH = {
  pnl: /\bpnl\b|p\s*&\s*l|profit|consolidat/i, // PNL / P&L / PROFIT / CONSOLIDAT — NOT a stray "pl" inside a word
  balance_sheet: /balance\s*sheet/i,
  cash_flow: /cash\s*flow/i,
};
// The tab whose period we poll to confirm the export, when the caller gives no explicit tab.
const DEFAULT_POLL_TAB = { pnl: 'CONSILIDATION (IDR)', balance_sheet: 'BS-Rp', cash_flow: 'CASH FLOW' };
// Confirm buttons we may safely auto-click after the export icon (NEVER close/delete/no).
const SAFE_CONFIRM = /^(ok|yes|export|confirm|save|download|proceed)$/i;
const DEFAULT_POLL_MS = 120000;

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
    } catch (_) { /* next selector */ }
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

// Open the Accounting Period calendar inside the dialog; returns the period input locator.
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

// Poll the linked sheet until its accounting period == {year,month}, or timeout.
async function pollSheet(id, tab, year, month, timeoutMs, log) {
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
      log(`   poll #${n} (+${secs}s): sheet shows ${p ? ym(p.year, p.month) : 'no period'}  (${f.bytes} bytes)`);
      if (p && p.year === year && p.month === month) return { ok: true, period: p, polls: n };
    } catch (e) { log(`   poll #${n}: fetch error — ${e.message}`); }
    await sleep(6000);
  }
  return { ok: false, period: last, polls: n };
}

// Export one statement for a target month and (if a sheetId is given) verify the sheet.
// Returns { ok, period, reason }. `page` is an already-connected VHP window for the hotel.
async function exportStatement(page, { statement, year, month, sheetId = null, pollTab = null, pollMs = DEFAULT_POLL_MS, log = console.log }) {
  const matcher = STATEMENT_MATCH[statement];
  if (!matcher) return { ok: false, reason: `unknown statement "${statement}"` };
  const first = new Date(year, month - 1, 1);
  const last = new Date(year, month, 0);
  const tab = pollTab || DEFAULT_POLL_TAB[statement] || null;

  await page.goto(GL_CLOSING_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => log(`  (goto) ${e.message}`));
  await page.waitForTimeout(2500);

  const btn = page.locator('button:has-text("FINANCIAL STATEMENT"), button:has-text("Financial Statement")').first();
  if (!(await btn.count())) return { ok: false, reason: 'FINANCIAL STATEMENT button not found' };
  await btn.click();
  await page.waitForTimeout(2000);
  const dialog = page.locator('.q-dialog, [role=dialog], .modal').first();
  await dialog.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});

  // Set the period.
  const periodInput = await openDialogCalendar(dialog, page);
  if (!periodInput) return { ok: false, reason: 'Accounting Period field not found' };
  await clickVcDay(page, first);
  await page.waitForTimeout(600);
  await clickVcDay(page, last);
  await page.waitForTimeout(600);
  const shown = ((await periodInput.inputValue().catch(() => '')) || '').trim();
  if (!(shown.includes(fmtVhp(first)) && shown.includes(fmtVhp(last)))) {
    return { ok: false, reason: `could not set period (field shows "${shown}") — refusing to export the wrong month` };
  }
  log(`   period set: ${shown}`);

  // Find the statement row and click its export icon.
  const rows = dialog.locator('table tbody tr, .q-table tbody tr, .q-virtual-scroll__content tr');
  const nRows = await rows.count();
  let idx = -1;
  for (let i = 0; i < nRows; i++) {
    const cells = (await rows.nth(i).locator('td').allInnerTexts().catch(() => [])).map((c) => c.replace(/\s+/g, ' ').trim());
    if (cells.some((c) => matcher.test(c))) { idx = i; break; }
  }
  if (idx < 0) return { ok: false, reason: `no row matched ${statement} in the dialog` };
  const ctl = rows.nth(idx).locator('td').last().locator("a, button, img, [role=button], [class*=btn], [class*=export], .q-icon, i").first();
  if (await ctl.count()) await ctl.click({ force: true }).catch(() => {});
  else await rows.nth(idx).locator('td').last().click({ force: true }).catch(() => {});
  await page.waitForTimeout(2000);

  // Accept the "Sure to export? Yes" confirm.
  const confirm = page.locator('.q-dialog').last();
  const okBtn = confirm.locator('button').filter({ hasText: SAFE_CONFIRM }).first();
  if (await okBtn.count()) {
    log(`   confirming export ("${(await okBtn.innerText().catch(() => '')).trim()}") …`);
    await okBtn.click().catch(() => {});
    await page.waitForTimeout(1500);
  }

  // Verify by polling the sheet (ground truth that the right month landed).
  if (!sheetId) return { ok: true, period: { year, month }, reason: 'exported (no sheet verify — no id given)' };
  log(`   verifying sheet shows ${ym(year, month)} …`);
  const res = await pollSheet(sheetId, tab, year, month, pollMs, log);
  if (res.ok) return { ok: true, period: res.period, reason: `sheet confirmed ${ym(res.period.year, res.period.month)}` };
  return { ok: false, period: res.period, reason: `sheet did not reach ${ym(year, month)} within ${Math.round(pollMs / 1000)}s (last ${res.period ? ym(res.period.year, res.period.month) : 'none'})` };
}

module.exports = { exportStatement, STATEMENT_MATCH, DEFAULT_POLL_TAB, GL_CLOSING_URL };
