#!/usr/bin/env node
// PROBE — VHP GL Closing "Financial Statement" dialog.
//
// We're building a NEW feed (P&L / Balance Sheet financials -> finance dashboard) against
// a page none of us can see from the cloud. This script runs on YOUR PC, attaches to the
// hotel's already-open, logged-in Chrome window (exactly like run.js), opens the dialog,
// and DUMPS its structure so we can build the real scraper + parser.
//
// It is READ-ONLY by default: it navigates and reads. It NEVER touches CLOSE MONTH /
// CLOSE YEAR / POSTING — it only clicks the "FINANCIAL STATEMENT" button (opens a dialog)
// and, with --export, ONE row's export icon (which just exports a report).
//
// Usage (run from the ScraperV2 folder):
//   node src/inspect-financial.js bkvillage                 # dump the dialog (safe, read-only)
//   node src/inspect-financial.js bkvillage --export        # also export the P&L row + sniff the file
//   node src/inspect-financial.js bkvillage --export --match="BALANCE SHEET"
//
// Paste the WHOLE output back. If --export downloads a file it's saved under output/.

const fs = require('fs');
const path = require('path');
const hotels = require('../config/hotels');
const { connect, cdpAlive, OUTPUT_DIR } = require('./lib/browser');

const GL_CLOSING_URL = 'https://e1-vhp.com/app/GL/closing';

const ARGS = process.argv.slice(2);
const HOTEL_KEY = ARGS.find((a) => !a.startsWith('--'));
const DO_EXPORT = ARGS.includes('--export');
const MATCH_ARG = (ARGS.find((a) => a.startsWith('--match=')) || '').split('=').slice(1).join('=');
const DEFAULT_MATCH = /p\s*&?\s*l|pnl|profit|consolidated/i;

function resolveHotel(key) {
  if (!key) return null;
  const k = key.toLowerCase();
  return hotels.find((h) => h.code.toLowerCase() === k || (h.property || '').toLowerCase() === k) || null;
}

// Read tag/class/attributes of an element (works for HTML and SVG nodes).
function describeEl(n) {
  const a = (name) => (n.getAttribute ? (n.getAttribute(name) || '') : '');
  return { tag: n.tagName, cls: a('class'), title: a('title') || a('aria-label'),
           src: a('src'), href: a('href'), alt: a('alt'), role: a('role') };
}

function sniff(buf) {
  if (buf.length < 4) return 'empty/tiny';
  if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) return 'legacy .xls (OLE2/BIFF — Excel 97-2003)';
  if (buf[0] === 0x50 && buf[1] === 0x4b) return '.xlsx / .zip (Open XML)';
  const t = buf.slice(0, 200).toString('latin1').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (t.startsWith('<!doctype') || t.startsWith('<html') || t.startsWith('<table') || t.startsWith('<?xml')) return 'HTML/XML';
  if (/[,;\t].*[,;\t]/.test(t.split(/\r?\n/)[0] || '')) return 'CSV/TSV-ish text';
  return 'unknown (text?)';
}

async function main() {
  const hotel = resolveHotel(HOTEL_KEY);
  if (!hotel) {
    console.error(`usage: node src/inspect-financial.js <hotel> [--export] [--match="TEXT"]\n  hotels: ${hotels.map((h) => h.code).join(', ')}`);
    process.exit(2);
  }
  console.log(`\n=== FINANCIAL STATEMENT probe — ${hotel.code} (${hotel.property}, port ${hotel.port}) ===`);

  if (!(await cdpAlive(hotel.port))) {
    console.error(`❌ no live window for ${hotel.code} on port ${hotel.port}.\n   Open + log in that hotel's window first (startup.bat / your usual open step), then retry.`);
    process.exit(1);
  }
  const { page } = await connect(hotel);

  // 1) Navigate to GL Closing (same logged-in window; harmless — daily runs re-navigate anyway).
  console.log(`\n→ navigating to ${GL_CLOSING_URL}`);
  await page.goto(GL_CLOSING_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log(`  (goto) ${e.message}`));
  await page.waitForTimeout(2500);
  console.log(`  tab title : ${await page.title().catch(() => '?')}`);
  console.log(`  tab url   : ${page.url()}`);
  const banner = await page.locator('text=/BLUE KARMA/i').first().textContent().catch(() => null);
  console.log(`  property  : ${banner ? banner.trim() : '(not found — is this the right window / logged in?)'}`);
  const lastClose = await page.locator('text=/Last Close/i').first().textContent().catch(() => null);
  if (lastClose) console.log(`  ${lastClose.trim()}`);

  // 2) Click FINANCIAL STATEMENT.
  const btn = page.locator('button:has-text("FINANCIAL STATEMENT"), button:has-text("Financial Statement")').first();
  if (!(await btn.count())) {
    const labels = (await page.locator('button').allInnerTexts().catch(() => [])).map((s) => s.trim()).filter(Boolean);
    console.log(`\n❌ FINANCIAL STATEMENT button not found. Buttons on page:\n  ${JSON.stringify(labels)}`);
    process.exit(1);
  }
  console.log('\n[1] clicking FINANCIAL STATEMENT …');
  await btn.click();
  await page.waitForTimeout(2000);

  // 3) Dump the dialog.
  const dialog = page.locator('.q-dialog, [role=dialog], .modal').first();
  await dialog.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  const dlgVisible = await dialog.isVisible().catch(() => false);
  console.log(`[2] dialog visible: ${dlgVisible}`);
  const scope = dlgVisible ? dialog : page;

  // Accounting Period field(s)
  const inputs = scope.locator('input');
  const nInputs = await inputs.count();
  const inVals = [];
  for (let i = 0; i < nInputs; i++) {
    inVals.push({ i, value: await inputs.nth(i).inputValue().catch(() => '?'), ph: await inputs.nth(i).getAttribute('placeholder').catch(() => '') });
  }
  console.log(`[3] inputs in dialog (${nInputs}): ${JSON.stringify(inVals)}`);

  // Table rows: cells + the LAST cell's HTML (reveals the export control precisely).
  const rows = scope.locator('table tbody tr, .q-table tbody tr, .q-virtual-scroll__content tr');
  const nRows = await rows.count();
  console.log(`[4] statement rows: ${nRows}`);
  const rowDump = [];
  for (let i = 0; i < nRows; i++) {
    const r = rows.nth(i);
    const cells = (await r.locator('td').allInnerTexts().catch(() => [])).map((c) => c.replace(/\s+/g, ' ').trim());
    const lastTd = r.locator('td').last();
    let lastHtml = await lastTd.innerHTML().catch(() => '');
    lastHtml = lastHtml.replace(/\s+/g, ' ').trim().slice(0, 500);
    // describe each clickable in the last cell
    const clicks = lastTd.locator('a, button, img, svg, i, [role=button], [class*=btn], [class*=export]');
    const nClk = await clicks.count();
    const clkInfo = [];
    for (let j = 0; j < Math.min(nClk, 10); j++) {
      clkInfo.push(await clicks.nth(j).evaluate(describeEl).catch(() => ({})));
    }
    rowDump.push({ i, cells, lastCellClickables: clkInfo, lastCellHtml: lastHtml });
  }
  console.log('[5] rows:\n' + JSON.stringify(rowDump, null, 2));

  // OK / CANCEL buttons (in case export is "select rows -> OK")
  const dlgBtns = (await scope.locator('button').allInnerTexts().catch(() => [])).map((s) => s.trim()).filter(Boolean);
  console.log(`[6] dialog buttons: ${JSON.stringify(dlgBtns)}`);

  // 4) Optional export of one row.
  if (DO_EXPORT) {
    let matcher = DEFAULT_MATCH;
    if (MATCH_ARG) matcher = new RegExp(MATCH_ARG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const target = rowDump.find((r) => r.cells.some((c) => matcher.test(c)));
    if (!target) {
      console.log(`\n[export] no row matched ${matcher}. Re-run with --match="EXACT TEXT FROM A ROW".`);
    } else {
      console.log(`\n[export] matched row ${target.i}: ${JSON.stringify(target.cells)}`);
      const r = rows.nth(target.i);
      const ctl = r.locator('td').last().locator('a, button, img, [role=button], [class*=btn]').first();
      const haveCtl = await ctl.count();
      console.log(`[export] clicking the export control in the last cell (found=${haveCtl})…`);
      const popupP = page.waitForEvent('popup', { timeout: 20000 }).catch(() => null);
      const dlP = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      if (haveCtl) await ctl.click().catch((e) => console.log(`  (click ctl) ${e.message}`));
      else await r.locator('td').last().click().catch((e) => console.log(`  (click cell) ${e.message}`));
      const [popup, dl] = await Promise.all([popupP, dlP]);
      if (dl) {
        const fn = (dl.suggestedFilename() || 'financial-export.bin').replace(/[^\w.\- ]+/g, '_');
        fs.mkdirSync(OUTPUT_DIR, { recursive: true });
        const dest = path.join(OUTPUT_DIR, `fs-probe-${hotel.code}-${fn}`);
        await dl.saveAs(dest).catch((e) => console.log(`  (saveAs) ${e.message}`));
        const buf = fs.existsSync(dest) ? fs.readFileSync(dest) : Buffer.alloc(0);
        console.log(`[export] ⬇ DOWNLOAD saved: ${dest} (${buf.length} bytes)`);
        console.log(`[export] magic   : ${buf.slice(0, 8).toString('hex')}`);
        console.log(`[export] sniff   : ${sniff(buf)}`);
        const kind = sniff(buf);
        if (/text|csv|html|xml/i.test(kind)) {
          const text = buf.toString('utf8').replace(/^\uFEFF/, '');
          console.log('[export] first 60 lines ↓↓↓\n' + text.split(/\r?\n/).slice(0, 60).join('\n') + '\n[export] ↑↑↑ end');
        } else {
          console.log('[export] binary file — I will read its structure next (we may add an xls parser, or attach this folder).');
        }
      } else if (popup) {
        await popup.waitForLoadState('domcontentloaded').catch(() => {});
        console.log(`[export] ↗ NEW TAB opened: ${popup.url()}`);
        await popup.close().catch(() => {});
      } else {
        console.log('[export] nothing within 20s — no download and no new tab. The icon may open an inline menu or need the row selected + OK. Paste [5]/[6] above and I will adjust.');
      }
    }
  }

  console.log('\n=== probe done — paste this WHOLE output back ===');
  process.exit(0);
}

main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
