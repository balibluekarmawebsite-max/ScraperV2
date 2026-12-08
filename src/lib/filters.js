// Apply a report's VHP filter settings before SEARCH.
//
// This is a Playwright port of the production Python scraper
// (vhpscraperdata/vhp.py): same VHP DOM hooks, same order of operations.
//   1. expand the left filter panel (Quasar drawer) so controls are reachable
//   2. month picker  -> the report's period (e.g. January of this year)
//   3. checkboxes    -> e.g. "Show Revenue" ON
//   4. Segment Code  -> untick COMPLIMENT / HOUSE USE so numbers are NET
//
// Every function is best-effort and logs what it did; a failed filter does not
// throw — the caller decides whether to carry on. VHP is a Vue/Quasar +
// Element-UI SPA, so each step waits and verifies by reading the control back.

const MONTH_CY = 'field-month';            // Element-UI month field, shows "MM/YYYY"
const SEGMENT_CY = 'dropdown-segment-code'; // Quasar multi-select
const DRAWER_TOGGLE = '.s-page-drawer__toggle';

// ---------------------------------------------------------------------------
// period -> a concrete {month, year} target for the month picker
// ---------------------------------------------------------------------------
function monthTarget(spec) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1; // 1..12
  if (spec === 'calendar_year') return { month: 1, year: y };
  if (spec === 'current_month_this_year') return { month: m, year: y };
  if (spec === 'next_calendar_year') return { month: 1, year: y + 1 };
  if (spec === 'current_month_next_year') return { month: m, year: y + 1 };
  if (spec && typeof spec === 'object' && spec.month) {
    const [yy, mm] = String(spec.month).split('-').map(Number);
    return { month: mm, year: yy };
  }
  return null;
}

// "MMYYYY" tag for the output filename (matches VHP's own fromMonth format).
function monthTag(target) {
  return `${String(target.month).padStart(2, '0')}${target.year}`;
}

function monthMatches(shown, t) {
  let m = /(\d{1,2})\s*[/\-]\s*(\d{4})/.exec(shown || '');
  if (m) return Number(m[1]) === t.month && Number(m[2]) === t.year;
  m = /(\d{4})\s*[/\-]\s*(\d{1,2})/.exec(shown || ''); // YYYY-MM form
  if (m) return Number(m[1]) === t.year && Number(m[2]) === t.month;
  return false;
}

// Dismiss any open Quasar popup / Element calendar so a leftover overlay can't
// block the next control or SEARCH (ESC twice: the popup + its proxy).
async function closeOverlays(page) {
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(250);
  }
}

// ---------------------------------------------------------------------------
// 1. filter panel (Quasar drawer) — make sure it's expanded
// ---------------------------------------------------------------------------
async function ensureFilterPanelOpen(page) {
  const toggle = page.locator(DRAWER_TOGGLE).first();
  if ((await toggle.count()) === 0) return 'no filter-panel toggle (old layout)';
  // chevron-double-right = closed, chevron-double-left = open.
  const state = async () => {
    try {
      const cls = await toggle.locator('i.q-icon').first().getAttribute('class');
      if (!cls) return 'unknown';
      if (cls.includes('chevron-double-right')) return 'closed';
      if (cls.includes('chevron-double-left')) return 'open';
      return 'unknown';
    } catch (_) { return 'unknown'; }
  };
  if ((await state()) === 'open') return 'filter panel already open';
  for (let attempt = 0; attempt < 2; attempt++) {
    await toggle.click({ force: true }).catch(() => {});
    const end = Date.now() + 6000;
    while (Date.now() < end) {
      await page.waitForTimeout(300);
      if ((await state()) === 'open') {
        await page.waitForTimeout(600); // let controls finish laying out
        return 'expanded filter panel';
      }
    }
  }
  return `clicked drawer toggle but state=${await state()}`;
}

// ---------------------------------------------------------------------------
// 2. month picker
// ---------------------------------------------------------------------------
async function setMonthPicker(page, target) {
  const want = `${String(target.month).padStart(2, '0')}/${target.year}`;
  const input = page
    .locator(`[data-cy='${MONTH_CY}'] input, [data-cy='${MONTH_CY}'] .el-input__inner`)
    .first();
  try {
    await input.waitFor({ state: 'visible', timeout: 15000 });
  } catch (_) {
    console.log(`    (month) no month picker [data-cy='${MONTH_CY}'] found`);
    return false;
  }
  const shownNow = await input.inputValue().catch(() => '');
  console.log(`    (month) want ${want} | field now shows: ${shownNow || '(blank)'}`);

  // Strategy 1: type MM/YYYY into the editable input, commit with Enter.
  try {
    await input.click();
    await page.waitForTimeout(200);
    await input.press('Control+a');
    await input.press('Delete');
    await input.type(want, { delay: 40 });
    await page.waitForTimeout(300);
    await input.press('Enter');
    await page.waitForTimeout(700);
  } catch (e) {
    console.log(`    (month) typing failed: ${e.message}`);
  }
  await closeOverlays(page);
  let shown = await input.inputValue().catch(() => '');
  if (monthMatches(shown, target)) {
    console.log(`    (month) set to ${want} by typing (shows: ${shown})`);
    return true;
  }

  // Strategy 2: the panel — page the year, then click the month cell by position
  // (Jan..Dec = cells 0..11, locale-independent).
  console.log(`    (month) typing didn't stick (shows ${shown || '(blank)'}); trying the panel`);
  try {
    await input.click();
    await page.waitForTimeout(400);
    for (let i = 0; i < 30; i++) {
      const label = await page
        .locator('.el-date-picker__header-label, .el-picker-panel__header')
        .first()
        .textContent()
        .catch(() => '');
      const ym = /(\d{4})/.exec(label || '');
      const yr = ym ? Number(ym[1]) : null;
      if (yr === null || yr === target.year) break;
      const arrow = target.year < yr ? '.el-icon-d-arrow-left' : '.el-icon-d-arrow-right';
      const btn = page.locator(arrow).first();
      if ((await btn.count()) === 0) break;
      await btn.click().catch(() => {});
      await page.waitForTimeout(200);
    }
    const cells = page.locator('.el-month-table td');
    if ((await cells.count()) >= 12) {
      await cells.nth(target.month - 1).click({ force: true });
      await page.waitForTimeout(400);
      await closeOverlays(page);
    }
  } catch (e) {
    console.log(`    (month) panel strategy error: ${e.message}`);
  }
  shown = await input.inputValue().catch(() => '');
  const ok = monthMatches(shown, target);
  console.log(
    ok
      ? `    (month) set to ${want} via panel (shows: ${shown})`
      : `    (month) WARNING could not set month to ${want} (shows ${shown || '(blank)'})`
  );
  return ok;
}

// ---------------------------------------------------------------------------
// 3. checkbox (Quasar) — found by its visible label, set by aria-checked
// ---------------------------------------------------------------------------
async function setCheckbox(page, label, want) {
  // A .q-checkbox whose text contains the label (case-insensitive).
  const box = page
    .locator('.q-checkbox', { hasText: new RegExp(escapeRe(label), 'i') })
    .first();
  if ((await box.count()) === 0) {
    console.log(`    (config) checkbox ${JSON.stringify(label)}: not found`);
    return false;
  }
  const checked = (await box.getAttribute('aria-checked')) === 'true';
  if (checked === Boolean(want)) {
    console.log(`    (config) checkbox ${JSON.stringify(label)} -> ${want ? 'on' : 'off'} (already)`);
    return false;
  }
  await box.click({ force: true });
  await page.waitForTimeout(300);
  console.log(`    (config) checkbox ${JSON.stringify(label)} -> ${want ? 'on' : 'off'}`);
  return true;
}

// ---------------------------------------------------------------------------
// 4. Segment Code — select everything EXCEPT the given labels
// ---------------------------------------------------------------------------
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

async function segmentValue(page) {
  for (const css of [`[data-cy='${SEGMENT_CY}'] .ellipsis`, `[data-cy='${SEGMENT_CY}']`]) {
    const el = page.locator(css).first();
    if ((await el.count()) > 0) {
      const t = (await el.textContent().catch(() => '') || '').trim();
      if (t) return t;
    }
  }
  return '';
}

async function openSegmentMenu(page) {
  const field = page.locator(`[data-cy='${SEGMENT_CY}']`).first();
  if ((await field.count()) === 0) return [];
  // Click the enclosing clickable control; the native div is often "not visible".
  const clickable = page
    .locator(`label.q-field:has([data-cy='${SEGMENT_CY}']), .q-select:has([data-cy='${SEGMENT_CY}'])`)
    .first();
  const target = (await clickable.count()) > 0 ? clickable : field;
  for (let i = 0; i < 3; i++) {
    await target.click({ force: true }).catch(() => {});
    await page.waitForTimeout(500);
    const items = page.locator('.q-menu .q-item');
    if ((await items.count()) > 0) {
      const labels = [];
      const n = await items.count();
      for (let k = 0; k < n; k++) {
        const lab = await items
          .nth(k)
          .locator('.q-item__label')
          .first()
          .textContent()
          .catch(() => '');
        if (lab) labels.push(lab.trim());
      }
      return labels;
    }
  }
  return [];
}

async function segmentItemByLabel(page, label) {
  const want = norm(label);
  const items = page.locator('.q-menu .q-item');
  const n = await items.count();
  for (let k = 0; k < n; k++) {
    const lab = await items
      .nth(k)
      .locator('.q-item__label')
      .first()
      .textContent()
      .catch(() => '');
    if (norm(lab) === want) return items.nth(k);
  }
  return null;
}

async function itemChecked(item) {
  try {
    const cb = item.locator("[role='checkbox']").first();
    return (await cb.getAttribute('aria-checked')) === 'true';
  } catch (_) { return null; }
}

async function segmentUntick(page, excludeLabels) {
  const opts = await openSegmentMenu(page);
  if (opts.length === 0) {
    console.log('    (config) Segment Code menu would not open');
    return false;
  }

  // Deterministic start: if a partial selection persisted, re-select All first.
  if ((await segmentValue(page)).toUpperCase() !== 'ALL') {
    const all = await segmentItemByLabel(page, 'All');
    if (all) {
      await all.click({ force: true });
      await page.waitForTimeout(600);
    }
  }

  const tokens = (excludeLabels || []).map(norm).filter(Boolean);
  const targets = opts.filter(
    (lbl) => lbl.toUpperCase() !== 'ALL' && tokens.some((t) => norm(lbl).includes(t))
  );
  if (targets.length === 0) {
    console.log(
      `    (config) Segment Code: nothing matched ${JSON.stringify(excludeLabels)} in ${JSON.stringify(opts.slice(0, 40))}`
    );
  }

  for (const lbl of targets) {
    const item = await segmentItemByLabel(page, lbl);
    if (!item) {
      console.log(`    (config) Segment Code: option ${JSON.stringify(lbl)} not found`);
      continue;
    }
    const before = await itemChecked(item);
    await item.scrollIntoViewIfNeeded().catch(() => {});
    await item.click({ force: true });
    await page.waitForTimeout(400);
    const item2 = await segmentItemByLabel(page, lbl);
    const after = item2 ? await itemChecked(item2) : null;
    console.log(`    (config) Segment Code: ${JSON.stringify(lbl)} checkbox ${before} -> ${after}`);
  }

  // Close the dropdown fully so it can't bleed into SEARCH.
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(300);
    if ((await page.locator('.q-menu:visible').count()) === 0) break;
  }
  console.log(`    (config) Segment Code now shows: ${(await segmentValue(page)).slice(0, 80) || '(blank)'}`);
  return true;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// orchestrator: apply a whole `filters` spec, return the month tag (or null)
// ---------------------------------------------------------------------------
async function applyFilters(page, filters) {
  if (!filters) return { monthTag: null, periodOk: null };
  console.log('  ⚙️  applying report filters...');
  console.log(`    (panel) ${await ensureFilterPanelOpen(page)}`);

  let tag = null;
  let periodOk = null; // whether the month picker was set AND verified (null = no month filter)
  if (filters.monthPicker) {
    const target = monthTarget(filters.monthPicker);
    if (target) {
      periodOk = await setMonthPicker(page, target); // propagated so the caller can gate on a wrong window
      tag = monthTag(target); // name the file by the intended period, deterministically
    }
  }

  for (const [label, want] of Object.entries(filters.checkboxes || {})) {
    await setCheckbox(page, label, want);
  }

  if (filters.segmentUntick && filters.segmentUntick.length) {
    await segmentUntick(page, filters.segmentUntick);
  }

  return { monthTag: tag, periodOk };
}

module.exports = { applyFilters, monthTarget, monthTag, ensureFilterPanelOpen };
