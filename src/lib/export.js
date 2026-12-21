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

// Classify a round toolbar icon button by its icon glyph / CSS class / label, so we
// click the PRINTER and never the refresh or the eye/preview. VHP's Arrival Guest
// report shows FOUR toolbar icons (refresh, print, print, preview) instead of the
// single print button the other reports show; clicking the preview can pop a
// print/preview window that stalls a headful run. Reads the icon's TEXT (Material
// Icons put the glyph name there, e.g. "print") AND its class (icon fonts like MDI /
// FontAwesome put it there, e.g. "mdi-printer", "fa-print"), plus title/aria-label.
function classifyToolbarButton(meta) {
  const s = `${meta.icon} ${meta.cls} ${meta.title} ${meta.text}`.toLowerCase();
  const has = (...words) => words.some((w) => s.includes(w));
  // Top app-bar icons (global search, notifications, app launcher, home, account) precede
  // the table in document order too, but are NEVER the report's export button — tag them
  // 'nav' so the fallback can't wander up into the header. Seen live on Arrival Guest:
  // mdi-magnify, mdi-bell, mdi-apps as buttons 0-2 before the report toolbar.
  if (has('magnify', 'mdi-bell', 'mdi-apps', 'notification', 'mdi-home', 'account', 'mdi-cog', 'mdi-menu', 'logout')) return 'nav';
  if (has('print', 'csv', 'export', 'download', 'save_alt', 'file_download')) return 'print';
  if (has('refresh', 'sync', 'autorenew', 'cached', 'replay', 'reload')) return 'refresh';
  if (has('visibility', 'remove_red_eye', 'preview', 'pageview', 'eye')) return 'preview';
  return 'other';
}

// Wait up to 3s for the floating Quasar menu to animate in and return its rows.
// Quasar teleports .q-menu to <body> only while a menu is open, so '.q-menu .q-item'
// is exactly the currently-open menu. Falls back to menuitem roles and any VISIBLE
// .q-item (mirrors the Python scraper's _MENU_ITEM_XPATHS), in case a VHP menu renders
// its rows in a different container. Returns a locator (count 0 if nothing opened).
async function openMenuItems(page) {
  const selectors = ['.q-menu .q-item', '.q-menu [role="menuitem"]', '.q-item:visible'];
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    for (const sel of selectors) {
      const loc = page.locator(sel);
      if (await loc.count()) return loc;
    }
    await page.waitForTimeout(200);
  }
  return page.locator('.q-menu .q-item');
}

// Open VHP's printer menu and click the CSV export row. On the 4-icon Arrival Guest
// toolbar we try the PRINTER icon(s) LEFT->RIGHT (the user-marked print button is the
// left printer) and NEVER touch refresh/preview; single-button reports fall back to any
// unlabeled icon (right->left, where the printer usually sits). Logs every toolbar icon
// it sees, so a miss on a new page is diagnosable from the run log. Returns true once a
// CSV row is clicked.
async function clickExportCsv(page, log = () => {}) {
  await page.keyboard.press('Escape').catch(() => {}); // clear any stray menu
  // Neutralize the native print dialog so a mis-identified button can't hang headful Chrome.
  await page.evaluate(() => { try { window.print = () => {}; } catch (_) {} }).catch(() => {});

  const buttons = page.locator(
    "xpath=(//div[contains(@class,'q-table__container')])[1]/preceding::button[contains(@class,'q-btn--round')]",
  );
  const n = await buttons.count();
  if (!n) { log('(export) no round toolbar buttons found before the table'); return false; }

  // Read + classify each button's icon/label.
  const metas = [];
  for (let i = 0; i < n; i++) {
    let m = { icon: '', cls: '', title: '', text: '' };
    try {
      m = await buttons.nth(i).evaluate((el) => {
        const ic = el.querySelector('i, .q-icon, svg, use, img, [class*="icon"]');
        const img = el.querySelector('img');
        const use = el.querySelector('use');
        const svgTitle = el.querySelector('svg title');
        // Fold any <img> alt/src, <use> href and <svg><title> into cls so image-icon
        // buttons (e.g. VHP's "LnL" print plugin, whose <i> carries no glyph text) can
        // still be classified by name instead of coming back as an unreadable "?".
        const extra = [
          img && (img.getAttribute('alt') || ''), img && (img.getAttribute('src') || ''),
          use && (use.getAttribute('href') || use.getAttribute('xlink:href') || ''),
          svgTitle && (svgTitle.textContent || ''),
        ].filter(Boolean).join(' ');
        return {
          icon: ((ic && ic.textContent) || '').replace(/\s+/g, ' ').trim(),
          cls: (((ic && ic.getAttribute('class')) || '') + ' ' + extra).replace(/\s+/g, ' ').trim(),
          title: (el.getAttribute('title') || el.getAttribute('aria-label') || '').trim(),
          text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        };
      });
    } catch (_) { /* keep defaults */ }
    metas.push(Object.assign({ i, kind: classifyToolbarButton(m) }, m));
  }
  log(`(export) toolbar icons: ${JSON.stringify(metas.map((m) => ({ i: m.i, kind: m.kind, icon: m.icon || m.cls || m.title || '?' })))}`);

  // Printer icons first (left->right), then unlabeled 'other' icons (right->left).
  // refresh/preview are never clicked. If NOTHING classified as a printer, fall back to
  // the 'other' icons so single-button reports (whose icon font we couldn't read) still work.
  const prints = metas.filter((m) => m.kind === 'print').map((m) => m.i);
  const others = metas.filter((m) => m.kind === 'other').map((m) => m.i).reverse();
  const order = prints.length ? prints.concat(others) : others;
  if (!order.length) { log('(export) only refresh/preview icons detected — no printer button to click'); return false; }

  for (const idx of order) {
    const btn = buttons.nth(idx);
    try { await btn.scrollIntoViewIfNeeded(); await btn.click({ force: true }); } catch (_) { continue; }
    const items = await openMenuItems(page);
    const c = await items.count();
    if (!c) { await page.keyboard.press('Escape').catch(() => {}); await page.waitForTimeout(300); continue; }
    const labels = [];
    for (let j = 0; j < c; j++) {
      labels.push(((await items.nth(j).textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim());
    }
    log(`(export) button[${idx}] menu: ${JSON.stringify(labels.slice(0, 12))}`);
    const pick = pickCsvIndex(labels);
    if (pick >= 0) { await items.nth(pick).click({ force: true }); return true; }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(300);
  }
  log('(export) no CSV row found in any printer-button menu');
  return false;
}

// SEARCH must have already populated the table. Arms a one-shot download wait,
// clicks the CSV export, and saves the file to destPath. Returns { path, size }.
// Throws if the menu row isn't found, no download arrives, or the file is empty.
async function downloadCsv(page, destPath, { timeout = 30000, log = () => {} } = {}) {
  // If a toolbar button opens a preview in a NEW tab, close it so it can't steal focus
  // or the download — we only ever want the CSV that the printer menu downloads.
  const onPopup = (p) => { p.close().catch(() => {}); };
  page.on('popup', onPopup);
  const cleanup = () => { try { page.off('popup', onPopup); } catch (_) {} };

  const waitDl = page.waitForEvent('download', { timeout });
  let clicked = false;
  try {
    clicked = await clickExportCsv(page, log);
  } catch (e) {
    waitDl.catch(() => {}); // don't leave the wait as an unhandled rejection
    cleanup();
    throw e;
  }
  if (!clicked) {
    waitDl.catch(() => {});
    cleanup();
    throw new Error('Export to CSV menu item not found');
  }
  let dl;
  try {
    dl = await waitDl;
  } catch (e) {
    cleanup();
    throw new Error(`no download arrived after Export to CSV (${e.message})`);
  }
  cleanup();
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
