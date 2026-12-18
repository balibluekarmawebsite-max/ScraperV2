// export.js — drive VHP's native "Export to CSV" and capture the downloaded file.
//
// The cancellation feed uploads VHP's NATIVE CSV verbatim. The dashboard's
// /api/daily/cancellation parser was built for that exact file (22 columns, a
// UTF-8 BOM, a blank spacer row, a header row, then rows, then a TOTAL line;
// Room Rate thousand-separated like "7,062,000.00"; dates DD/MM/YY; a derived
// "Reservation Status" column), so rather than rebuild all that from the JSON —
// where it would silently drift — we click the report's printer/export toolbar
// button, pick the CSV row, and save the file Chrome downloads.
//
// Ports vhp.py export_print_csv / _pick_csv_item.
const fs = require('fs');
const path = require('path');

// Choose which open-menu row is the CSV export: exact "Print CSV" first, then any
// row mentioning both PRINT and CSV, then any row mentioning CSV (so VHP's actual
// "Export to CSV" wording matches too). Returns the row index, or -1 if none.
// Pure on purpose — unit-tested in test/export.test.js.
function pickCsvIndex(labels) {
  const up = (labels || []).map((t) => (t || '').toUpperCase());
  let i = up.indexOf('PRINT CSV');
  if (i >= 0) return i;
  i = up.findIndex((t) => t.includes('PRINT') && t.includes('CSV'));
  if (i >= 0) return i;
  return up.findIndex((t) => t.includes('CSV'));
}

// Open VHP's printer menu (the right-most round toolbar button that sits before
// the report table) and click the CSV export row. Returns true once clicked.
async function clickExportCsv(page, log = () => {}) {
  await page.keyboard.press('Escape').catch(() => {}); // clear any stray menu
  const buttons = page.locator(
    "xpath=(//div[contains(@class,'q-table__container')])[1]/preceding::button[contains(@class,'q-btn--round')]",
  );
  const n = await buttons.count();
  if (!n) { log('(export) no round toolbar buttons found before the table'); return false; }
  for (let i = n - 1; i >= 0; i--) { // the printer is the right-most icon; try it first
    const btn = buttons.nth(i);
    try { await btn.scrollIntoViewIfNeeded(); await btn.click({ force: true }); } catch (_) { continue; }
    const items = page.locator('.q-menu .q-item');
    const end = Date.now() + 3000;
    while (Date.now() < end && !(await items.count())) await page.waitForTimeout(200);
    const c = await items.count();
    if (!c) continue;
    const labels = [];
    for (let j = 0; j < c; j++) {
      labels.push(((await items.nth(j).textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim());
    }
    log(`(export) menu: ${JSON.stringify(labels.slice(0, 12))}`);
    const pick = pickCsvIndex(labels);
    if (pick >= 0) { await items.nth(pick).click({ force: true }); return true; }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(300);
  }
  log('(export) no CSV row found in any toolbar menu');
  return false;
}

// SEARCH must have already populated the table. Arms a one-shot download wait,
// clicks the CSV export, and saves the file to destPath. Returns { path, size }.
// Throws if the menu row isn't found, no download arrives, or the file is empty.
async function downloadCsv(page, destPath, { timeout = 30000, log = () => {} } = {}) {
  const waitDl = page.waitForEvent('download', { timeout });
  let clicked = false;
  try {
    clicked = await clickExportCsv(page, log);
  } catch (e) {
    waitDl.catch(() => {}); // don't leave the wait as an unhandled rejection
    throw e;
  }
  if (!clicked) {
    waitDl.catch(() => {});
    throw new Error('Export to CSV menu item not found');
  }
  let dl;
  try {
    dl = await waitDl;
  } catch (e) {
    throw new Error(`no download arrived after Export to CSV (${e.message})`);
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  await dl.saveAs(destPath);
  const size = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
  if (!size) throw new Error('downloaded CSV is empty');
  return { path: destPath, size };
}

// Read an exported CSV as TEXT for a JSON upload, mirroring the old Python scraper's
// _read_text (daily_json.py): strip VHP's UTF-8 BOM (so the dashboard parser sees a clean
// first column name), and fall back to latin1 for the odd non-UTF-8 byte in a guest name —
// so a PII value is never mangled into the U+FFFD replacement char. Strips the BOM at the
// BYTE level first, so it also works on the latin1 fallback path. Pure (unit-tested).
function readCsvText(filePath) {
  let buf = fs.readFileSync(filePath);
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) buf = buf.slice(3); // strip UTF-8 BOM bytes
  const utf8 = buf.toString('utf8');
  return utf8.includes('\uFFFD') ? buf.toString('latin1') : utf8; // invalid UTF-8 -> cp1252/latin-1 family
}

module.exports = { pickCsvIndex, clickExportCsv, downloadCsv, readCsvText };
