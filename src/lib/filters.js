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

const { isoDate, fmtVhp, resolveRange } = require('./daterange');

const MONTH_CY = 'field-month';            // Element-UI month field, shows "MM/YYYY"
const SEGMENT_CY = 'dropdown-segment-code'; // Quasar multi-select
const DRAWER_TOGGLE = '.s-page-drawer__toggle';

// Pacing between Segment Code interactions. VHP's Quasar multi-select commits selection
// changes to its server-side query model ASYNCHRONOUSLY; clicking the next step too soon can
// outrun that commit (the field shows net while SEARCH still queries the old set). So slow the
// segment steps down. Override with SCRAPER_SEG_PACE (milliseconds) to go slower or faster.
const SEG_PACE = Math.max(0, Number(process.env.SCRAPER_SEG_PACE) || 900);
const segPause = (page, mult = 1) => page.waitForTimeout(Math.round(SEG_PACE * mult));

// ---------------------------------------------------------------------------
// period -> a concrete {month, year} target for the month picker
// ---------------------------------------------------------------------------
function monthTarget(spec, now = new Date()) {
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

async function readMenuLabels(page) {
  const items = page.locator('.q-menu .q-item');
  const n = await items.count();
  if (n === 0) return null;
  const labels = [];
  for (let k = 0; k < n; k++) {
    const lab = await items.nth(k).locator('.q-item__label').first().textContent().catch(() => '');
    if (lab) labels.push(lab.trim());
  }
  return labels;
}

// Open the Segment Code multi-select. ROOT CAUSE OF THE 403-vs-368 OCCUPANCY BUG: VHP's
// Quasar multi-select only LATCHES selection changes into the reactive model it serialises
// at SEARCH when the inner [role='combobox'] holds REAL FOCUS. Opening with a force-click on
// the wrapper label (the old behaviour) popped the menu but never focused the combobox, so
// each untick stayed transient UI state — the field briefly showed the net list but SEARCH
// still queried ALL segments. The reference Python scraper (vhp.py _open_segment_menu
// ~3035-3046) focuses the combobox and opens it with a TRUSTED keystroke; mirror that here,
// falling back to a real click, then a forced click (old behaviour) only as a last resort.
async function openSegmentMenu(page) {
  const field = page.locator(`[data-cy='${SEGMENT_CY}']`).first();
  if ((await field.count()) === 0) return [];
  const combo = page.locator(`[data-cy='${SEGMENT_CY}'] [role='combobox']`).first();
  const wrapper = page
    .locator(`label.q-field:has([data-cy='${SEGMENT_CY}']), .q-select:has([data-cy='${SEGMENT_CY}'])`)
    .first();
  const haveCombo = (await combo.count()) > 0;

  const attempts = [];
  if (haveCombo) {
    // Focus the combobox, then open with a real keystroke — this is what latches the model.
    for (const key of ['ArrowDown', 'Enter', ' ']) {
      attempts.push(async () => {
        await combo.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        await combo.focus();
        await page.waitForTimeout(200);
        await page.keyboard.press(key === ' ' ? 'Space' : key);
      });
    }
  }
  attempts.push(async () => { await (haveCombo ? combo : wrapper).click({ timeout: 2000 }); }); // trusted click (also focuses)
  attempts.push(async () => { await (haveCombo ? combo : wrapper).click({ force: true }); });     // last resort (old behaviour)

  for (const open of attempts) {
    try { await open(); } catch (_) { /* try the next strategy */ }
    await page.waitForTimeout(1400); // Python waits ~1.4s for the menu to render (we used 500ms)
    const labels = await readMenuLabels(page);
    if (labels) return labels;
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

// A REAL mouse click: scroll the element to center, move the cursor to its actual
// coordinates, then click there. VHP's Segment Code multi-select IGNORES Playwright's
// synthetic/force clicks for selection commits — the checkbox flips visually but the value
// SEARCH submits does NOT change, so the report runs with ALL segments (the 403-vs-368
// occupancy bug). The reference Python scraper hit the same wall and fixed it with
// ActionChains real clicks (move_to_element -> pause -> click); this mirrors that exactly.
// Falls back to a normal then forced locator click if the box can't be measured.
async function realClick(page, locator) {
  try { await locator.scrollIntoViewIfNeeded({ timeout: 2000 }); } catch (_) { /* best effort */ }
  await page.waitForTimeout(150);
  let box = null;
  try { box = await locator.boundingBox(); } catch (_) { /* measure failed */ }
  if (box && box.width > 0 && box.height > 0) {
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    try {
      await page.mouse.move(x, y);
      await page.waitForTimeout(60);
      await page.mouse.click(x, y);
      return true;
    } catch (_) { /* fall through to locator clicks */ }
  }
  try { await locator.click({ timeout: 2000 }); return true; }
  catch (_) { try { await locator.click({ force: true }); return true; } catch (_) { return false; } }
}

async function segmentUntick(page, excludeLabels) {
  const opts = await openSegmentMenu(page);
  if (opts.length === 0) {
    console.log('    (config) Segment Code menu would not open');
    return false;
  }

  // Deterministic start: if a partial selection persisted, re-select All first.
  const startVal = (await segmentValue(page)).toUpperCase();
  if (startVal !== 'ALL') {
    console.log(`    (config) Segment Code starts as "${startVal.slice(0, 60)}" — clicking "All" to reset`);
    const all = await segmentItemByLabel(page, 'All');
    if (all) {
      await realClick(page, all);
      await segPause(page, 1.3); // let VHP apply the reset before we start unticking
    }
  } else {
    console.log('    (config) Segment Code starts as ALL (no reset click needed)');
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
    await segPause(page, 0.4);   // small settle BEFORE the click so the menu isn't mid-animation
    await realClick(page, item); // REAL click — force/synthetic clicks don't commit the selection
    await segPause(page, 1);     // give VHP time to commit THIS de-select before the next one
    const item2 = await segmentItemByLabel(page, lbl);
    const after = item2 ? await itemChecked(item2) : null;
    console.log(`    (config) Segment Code: ${JSON.stringify(lbl)} checkbox ${before} -> ${after}`);
  }

  // Commit + close. The combobox we opened + focused must BLUR for QSelect to fire its
  // popup-hide — that is the event that latches the selection into VHP's reactive model.
  // Escape first (it goes to the focused combobox), then an explicit blur, then read the
  // field back and decide whether the untick actually HELD (net) or reverted (gross/all).
  const combo = page.locator(`[data-cy='${SEGMENT_CY}'] [role='combobox']`).first();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(350);
    if ((await page.locator('.q-menu:visible').count()) === 0) break;
  }
  await combo.evaluate((el) => el.blur()).catch(() => {});
  await segPause(page, 1); // let the popup-hide commit the selection into VHP's query model
  const finalVal = ((await segmentValue(page)) || '').trim();
  const net = !!finalVal && !/^all\b/i.test(finalVal) && !tokens.some((t) => norm(finalVal).includes(t));
  console.log(`    (config) Segment Code committed as: ${finalVal.slice(0, 100) || '(blank)'} -> ${net ? 'NET' : 'STILL GROSS/ALL'}`);
  return net;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// orchestrator: apply a whole `filters` spec, return the month tag (or null)
// ---------------------------------------------------------------------------
// `today` is the effective "today" (default: the real clock). run.js passes EFFECTIVE_TODAY
// so an on-demand re-pull (--as-of) resolves the SAME month / date window that day's live
// run would have, keeping the month picker, the To-Date and the range deterministic.
async function applyFilters(page, filters, today = new Date()) {
  if (!filters) return { monthTag: null, periodOk: null, segmentNet: null };
  console.log('  ⚙️  applying report filters...');
  console.log(`    (panel) ${await ensureFilterPanelOpen(page)}`);

  let tag = null;
  let periodOk = null; // whether the month picker was set AND verified (null = no month filter)
  if (filters.monthPicker) {
    const target = monthTarget(filters.monthPicker, today);
    if (target) {
      periodOk = await setMonthPicker(page, target); // propagated so the caller can gate on a wrong window
      tag = monthTag(target); // name the file by the intended period, deterministically
    }
  }

  // single-select dropdowns (e.g. reservation's status switch = "Reservation" or "In
  // House Guest"). These change WHICH rows the server returns, so a failed one is as
  // bad as a wrong date window. We AND each result into periodOk (like the date range):
  // a SUCCESSFUL switch positively verifies the view — so a dropdown-only filter (e.g.
  // the In-House arrivals pass, which has no date field) still passes the caller's gate
  // — while a FAILED switch forces periodOk false so the gate refuses the wrong view.
  if (filters.dropdowns) {
    for (const [label, value] of Object.entries(filters.dropdowns)) {
      const ok = await setDropdown(page, label, value);
      periodOk = periodOk === null ? ok : (periodOk && ok);
    }
  }

  // single "To Date" picker (e.g. the departure Expected-Departure view, which has one
  // date field rather than a From-Until range). Resolve the wanted day from to_days
  // (offset from today) and AND the result into periodOk, exactly like the date range —
  // a failed set forces periodOk false so the caller's gate refuses a wrong window.
  if (filters.toDate) {
    const off = filters.toDate.to_days != null ? filters.toDate.to_days : (filters.toDate.days || 0);
    const r = resolveRange({ from_days: off, to_days: off }, today);
    const tOk = r ? await setSingleDate(page, filters.toDateLabel || 'To Date', r.start) : false;
    periodOk = periodOk === null ? tOk : (periodOk && tOk);
  }

  // date-type radio (e.g. cancellation's "Cancel Date") BEFORE the range, so the
  // server filters on the right date column. If the radio can't be set, the whole
  // window is unverified (VHP would filter by the wrong date, e.g. Check-in instead
  // of Cancel) — mark periodOk false so the caller's gate blocks the upload.
  if (filters.dateMode) {
    const modeOk = await setDateMode(page, filters.dateMode);
    if (!modeOk) periodOk = false;
  }

  // V-Calendar "From - Until" range, resolved from the report's period spec
  // (e.g. { days_back:1, include_today:false } = yesterday only). periodOk gates
  // the upload just like the month picker does.
  if (filters.period) {
    const range = resolveRange(filters.period, today);
    if (range) {
      const dOk = await setDateRange(page, range.start, range.end);
      periodOk = periodOk === null ? dOk : (periodOk && dOk);
    }
  }

  for (const [label, want] of Object.entries(filters.checkboxes || {})) {
    await setCheckbox(page, label, want);
  }

  let segmentNet = null; // null = report has no segment filter; true/false = untick held / didn't
  if (filters.segmentUntick && filters.segmentUntick.length) {
    segmentNet = await segmentUntick(page, filters.segmentUntick);
    if (!segmentNet) {
      // The commit sometimes needs a second pass (re-focus the combobox, re-untick, re-blur).
      console.log('    (config) Segment Code untick did not latch — retrying once...');
      segmentNet = await segmentUntick(page, filters.segmentUntick);
    }
  }

  return { monthTag: tag, periodOk, segmentNet };
}

// ---------------------------------------------------------------------------
// 5. date-type radio — e.g. cancellation's "Cancel Date" vs "Check-in Date".
//    Ports vhp.py `_select_radio`/`select_date_mode`: match a Quasar role=radio
//    by its accessible name, click it (or its inner bits), verify aria-checked.
// ---------------------------------------------------------------------------
async function setDateMode(page, label) {
  await ensureFilterPanelOpen(page); // the radios live in the left filter panel
  const want = norm(label);

  // Primary: Playwright accessible-name match (stable across re-renders).
  let radio = page.getByRole('radio', { name: new RegExp(escapeRe(label), 'i') }).first();
  let found = false;
  try { await radio.waitFor({ state: 'visible', timeout: 12000 }); found = true; } catch (_) { /* fall back */ }

  // Fallback: scan every role=radio by aria-label / visible text.
  if (!found) {
    const radios = page.locator("[role='radio']");
    const n = await radios.count();
    for (let i = 0; i < n; i++) {
      const el = radios.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const al = norm((await el.getAttribute('aria-label').catch(() => '')) || '');
      const tx = norm((await el.textContent().catch(() => '')) || '');
      if (al === want || tx === want || (al && al.includes(want)) || (tx && tx.includes(want))) {
        radio = el; found = true; break;
      }
    }
  }
  if (!found) { console.log(`    (date-mode) radio ${JSON.stringify(label)} NOT FOUND`); return false; }

  const checked = async () => (await radio.getAttribute('aria-checked').catch(() => null)) === 'true';
  if (await checked()) { console.log(`    (date-mode) ${JSON.stringify(label)} already selected`); return true; }
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const c of [radio, radio.locator('.q-radio__inner').first(), radio.locator('.q-radio__bg').first()]) {
      try {
        if ((await c.count()) && (await c.isVisible().catch(() => false))) {
          await c.click({ force: true });
          await page.waitForTimeout(400);
        }
      } catch (_) { /* try next click target */ }
      if (await checked()) { console.log(`    (date-mode) ${JSON.stringify(label)} selected`); return true; }
    }
  }
  const ok = await checked();
  console.log(`    (date-mode) ${JSON.stringify(label)} -> ${ok ? 'selected' : 'NOT selected'}`);
  return ok;
}

// ---------------------------------------------------------------------------
// 6. V-Calendar date RANGE picker — the "From - Until" field on cancellation /
//    reservation. Ports vhp.py's V-Calendar helpers: read the visible panes'
//    titles (".vc-title" = e.g. "November 2026"), page with the month arrows,
//    and click a day by its exact cell class (".id-YYYY-MM-DD.in-month").
//    VHP shows dates DD/MM/YY; we verify the field reads back start & end.
// ---------------------------------------------------------------------------
const DATE_CY = 'field-date'; // config.py's data-cy for the cancellation date field
const VC_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

// The months currently shown, each as (year*12 + month) so they compare as ints.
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
      if ((await el.count()) && (await el.isVisible().catch(() => false))) {
        await el.click({ force: true });
        return true;
      }
    } catch (_) { /* try next selector */ }
  }
  return false;
}

// Click one day. Pages left/right until the target month is on screen, then
// clicks the in-month cell for that exact date.
async function clickVcDay(page, date, maxNav = 30) {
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

// Find the date field and click it open; returns the field locator (for
// reading the value back) or null. Prefers the documented data-cy, then any
// q-field whose input value already looks like a DD/MM/YY date.
async function openDateField(page) {
  let field = page.locator(`[data-cy='${DATE_CY}']`).first();
  if (!(await field.count()) || !(await field.isVisible().catch(() => false))) {
    field = null;
    const qfields = page.locator('.q-field');
    const n = await qfields.count();
    for (let i = 0; i < n; i++) {
      const qf = qfields.nth(i);
      if (!(await qf.isVisible().catch(() => false))) continue;
      const v = (await qf.locator('input').first().inputValue().catch(() => '')) || '';
      if (/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(v)) { field = qf; break; }
    }
  }
  if (!field) return null;
  for (const op of [
    field.locator('.q-field__append .q-icon').first(),
    field.locator("i[class*='calendar']").first(),
    field.locator('.q-field__control').first(),
    field.locator('input').first(),
    field,
  ]) {
    try {
      if ((await op.count()) && (await op.isVisible().catch(() => false))) {
        await op.click({ force: true });
        await page.waitForTimeout(800);
        if (await page.locator('.vc-day, .q-date').first().count()) return field;
      }
    } catch (_) { /* try next opener */ }
  }
  return field;
}

// All DD/MM/YY tokens inside the field (its inputs, else its text).
async function dateFieldValue(field) {
  try {
    const vals = [];
    const self = await field.inputValue().catch(() => null); // field might BE the input
    if (self) vals.push(self.trim());
    const inputs = field.locator('input');
    const n = await inputs.count();
    for (let i = 0; i < n; i++) {
      const v = ((await inputs.nth(i).inputValue().catch(() => '')) || '').trim();
      if (v && !vals.includes(v)) vals.push(v);
    }
    if (vals.length) return vals.join(' ');
    return ((await field.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
  } catch (_) { return ''; }
}

function dmyKey(d) { return [d.getDate(), d.getMonth() + 1, d.getFullYear() % 100].join('/'); }
function rangeMatches(shown, start, end) {
  const found = new Set();
  const re = /(\d{1,2})\/(\d{1,2})\/(\d{2,4})/g;
  let m;
  while ((m = re.exec(shown || '')) !== null) found.add([Number(m[1]), Number(m[2]), Number(m[3]) % 100].join('/'));
  return found.has(dmyKey(start)) && found.has(dmyKey(end));
}

// Set the "From - Until" range by clicking start then end in the V-Calendar.
// start === end (cancellation = yesterday only) just clicks the same day twice.
async function setDateRange(page, start, end) {
  await ensureFilterPanelOpen(page);
  const field = await openDateField(page);
  if (!field) { console.log('    (date) no Date field found'); return false; }

  const opened = await page.locator('.vc-day').first().waitFor({ state: 'visible', timeout: 5000 })
    .then(() => true).catch(() => false);
  if (!opened) {
    console.log('    (date) V-Calendar did not open (no .vc-day) — unsupported picker');
    await closeOverlays(page);
    return false;
  }
  await page.waitForTimeout(700); // let the panes settle

  if (!(await clickVcDay(page, start))) console.log(`    (date) could not click start ${isoDate(start)}`);
  await page.waitForTimeout(600);
  if (!(await clickVcDay(page, end))) console.log(`    (date) could not click end ${isoDate(end)}`);
  await page.waitForTimeout(500);
  await closeOverlays(page);

  const shown = await dateFieldValue(field);
  const ok = rangeMatches(shown, start, end);
  console.log(`    (date) want ${fmtVhp(start)} - ${fmtVhp(end)} | field shows: ${shown || '(blank)'} -> ${ok ? 'OK' : 'NOT verified'}`);
  return ok;
}

// Set a SINGLE-date q-field (e.g. the departure 'To Date') to `date`, shown DD/MM/YY.
// Located by its visible label (or data-cy), then set by TYPING, falling back to opening its
// V-Calendar and clicking the day — verifying the field reads the date back. Ports vhp.py's
// set_single_date. Returns true only when the field shows the wanted date (or the calendar
// day was clicked and the field is still blank — an async render, trusted like the Python).
async function setSingleDate(page, label, date) {
  await ensureFilterPanelOpen(page);
  const want = fmtVhp(date); // DD/MM/YY

  // Locate the field: data-cy first, then the floating label, then any q-field text.
  let field = page.locator(`.q-field:has([data-cy=${JSON.stringify(label)}])`).first();
  if (!(await field.count())) {
    field = page.locator('.q-field', { has: page.locator('.q-field__label', { hasText: new RegExp(escapeRe(label), 'i') }) }).first();
  }
  if (!(await field.count())) {
    field = page.locator(`label.q-field:has-text(${JSON.stringify(label)})`).first();
  }
  if (!(await field.count())) {
    // telephone-operator "To Date": label is an external heading above the field.
    field = byExternalLabel(page, label, 'q-field');
  }
  if (!(await field.count())) { console.log(`    (to-date) ${JSON.stringify(label)} field NOT FOUND`); return false; }

  const matches = (str) => {
    const re = /(\d{1,2})\/(\d{1,2})\/(\d{2,4})/g;
    let m;
    while ((m = re.exec(str || '')) !== null) {
      if ([Number(m[1]), Number(m[2]), Number(m[3]) % 100].join('/') === dmyKey(date)) return true;
    }
    return false;
  };

  const shown0 = await dateFieldValue(field);
  console.log(`    (to-date) want ${want} | ${JSON.stringify(label)} shows: ${shown0 || '(blank)'}`);
  if (matches(shown0)) return true; // already set

  // 1) Type into an editable input (CTRL+A / clear, then type + Enter).
  const editable = field.locator('input:not([readonly])').first();
  if ((await editable.count()) && (await editable.isVisible().catch(() => false))) {
    try {
      await editable.click();
      await editable.fill('');
      await editable.type(want, { delay: 20 });
      await editable.press('Enter');
      await page.waitForTimeout(600);
    } catch (_) { /* fall through to the calendar */ }
    await closeOverlays(page);
    if (matches(await dateFieldValue(field))) { console.log(`    (to-date) set ${want} by typing`); return true; }
  }

  // 2) Open THIS field's V-Calendar (same openers as openDateField) and click the day.
  let opened = false;
  for (const op of [
    field.locator('.q-field__append .q-icon').first(),
    field.locator("i[class*='calendar']").first(),
    field.locator('.q-field__control').first(),
    field.locator('input').first(),
    field,
  ]) {
    try {
      if ((await op.count()) && (await op.isVisible().catch(() => false))) {
        await op.click({ force: true });
        await page.waitForTimeout(700);
        if (await page.locator('.vc-day, .q-date').first().count()) { opened = true; break; }
      }
    } catch (_) { /* try the next opener */ }
  }
  if (!opened) { console.log(`    (to-date) could not open the calendar for ${JSON.stringify(label)}`); return false; }

  const clicked = await clickVcDay(page, date);
  await page.waitForTimeout(500);
  await closeOverlays(page);
  const shown1 = await dateFieldValue(field);
  let ok = matches(shown1);
  if (!ok && !shown1 && clicked) ok = true; // calendar clicked, field blank (async) -> trust it
  console.log(`    (to-date) want ${want} | field shows: ${shown1 || '(blank)'} -> ${ok ? 'OK' : 'NOT verified'}`);
  return ok;
}

// ---------------------------------------------------------------------------
// 7. single-select dropdown (Quasar q-select) — e.g. reservation's status switch.
//    The `key` is EITHER a data-cy attribute (e.g. 'reservation-status-input' —
//    that control has NO visible label, so data-cy is the only handle) OR a
//    visible label text. We try data-cy first, then label. The control is opened,
//    the matching .q-item clicked, and the field's displayed value read back to
//    VERIFY. Ports vhp.py's `_select_dropdown`. Returns true only when the field
//    reads back `value`.
// ---------------------------------------------------------------------------
async function dropdownValue(field) {
  for (const css of ['.q-field__native', '.ellipsis', '.q-field__input']) {
    const el = field.locator(css).first();
    if ((await el.count())) {
      const t = ((await el.textContent().catch(() => '')) || '').trim();
      if (t) return t;
    }
  }
  return ((await field.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
}

// Locate a Quasar control by an EXTERNAL label — a heading leaf whose text IS `label`,
// sitting ABOVE the control rather than inside it. VHP's operational pages (the
// telephone-operator Display switch and its To Date picker) render the label this way,
// with no label inside the q-field and no data-cy, so the in-field locators miss them.
// Mirrors the Python vhp._dropdown_field step 2: find the leaf whose normalized text
// equals the label, then the first following element of class `cls` ('q-select' or
// 'q-field'). Returns a locator (which may resolve to 0 elements).
function byExternalLabel(page, label, cls) {
  const up = JSON.stringify(String(label).toUpperCase()); // double-quoted XPath literal
  const LO = 'abcdefghijklmnopqrstuvwxyz';
  const UP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const leaf = `//*[not(*) and translate(normalize-space(.),'${LO}','${UP}')=${up}]`;
  const xp = `(${leaf}/following::*[contains(concat(' ',normalize-space(@class),' '),' ${cls} ')])[1]`;
  return page.locator(`xpath=${xp}`).first();
}

async function setDropdown(page, label, value) {
  await ensureFilterPanelOpen(page);
  const want = norm(value);

  // Locate the q-select. `label` may be a data-cy attribute (preferred: controls
  // like reservation's status switch have NO visible label) or a visible label
  // text. Try data-cy first — the enclosing .q-select/label.q-field so value
  // read-back and clicking work — then fall back to the floating label, then to
  // any q-select/q-field whose text mentions the label.
  let field = null;
  const byCy = page.locator(
    `.q-select:has([data-cy=${JSON.stringify(label)}]), label.q-field:has([data-cy=${JSON.stringify(label)}])`
  ).first();
  if (await byCy.count()) {
    field = byCy;
  } else {
    const direct = page.locator(`[data-cy=${JSON.stringify(label)}]`).first();
    if (await direct.count()) field = direct;
  }
  if (!field) {
    const byLabel = page.locator('.q-select', {
      has: page.locator('.q-field__label', { hasText: new RegExp(escapeRe(label), 'i') }),
    }).first();
    if (await byLabel.count()) {
      field = byLabel;
    } else {
      const byText = page.locator(`label.q-field:has-text(${JSON.stringify(label)}), .q-select:has-text(${JSON.stringify(label)})`).first();
      if (await byText.count()) field = byText;
    }
  }
  if (!field || !(await field.count())) {
    // VHP operational pages (telephone-operator "Display"): the label is an external
    // heading above the q-select, so the in-field locators above miss it.
    const ext = byExternalLabel(page, label, 'q-select');
    if (await ext.count()) { field = ext; console.log(`    (dropdown) ${JSON.stringify(label)} found by external heading`); }
  }
  if (!field || !(await field.count())) {
    console.log(`    (dropdown) ${JSON.stringify(label)} field NOT FOUND`);
    return false;
  }

  const cur = await dropdownValue(field);
  if (want && norm(cur).includes(want)) {
    console.log(`    (dropdown) ${JSON.stringify(label)} already = ${JSON.stringify(cur)}`);
    return true;
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    await field.click({ force: true }).catch(() => {});
    await page.waitForTimeout(500);
    const items = page.locator('.q-menu .q-item');
    const n = await items.count();
    if (!n) { await closeOverlays(page); continue; } // menu didn't open — retry

    let picked = null;
    const labels = [];
    for (let k = 0; k < n; k++) {
      const it = items.nth(k);
      const raw = ((await it.locator('.q-item__label').first().textContent().catch(() => '')) || '')
        || ((await it.textContent().catch(() => '')) || '');
      labels.push(raw.replace(/\s+/g, ' ').trim());
      if (!picked) {
        const ln = norm(raw);
        if (ln === want || (ln && want && ln.includes(want))) picked = it;
      }
    }
    if (!picked) {
      console.log(`    (dropdown) ${JSON.stringify(value)} not among ${JSON.stringify(labels.slice(0, 40))}`);
      await closeOverlays(page);
      return false; // options won't change on retry
    }
    await picked.scrollIntoViewIfNeeded().catch(() => {});
    await picked.click({ force: true });
    await page.waitForTimeout(500);
    await closeOverlays(page);
    const now = await dropdownValue(field);
    if (norm(now).includes(want)) {
      console.log(`    (dropdown) ${JSON.stringify(label)} -> ${JSON.stringify(now)}`);
      return true;
    }
  }
  console.log(`    (dropdown) ${JSON.stringify(label)} could NOT be set to ${JSON.stringify(value)}`);
  return false;
}

module.exports = {
  applyFilters, segmentUntick, monthTarget, monthTag, ensureFilterPanelOpen,
  setDateMode, setDateRange, setDropdown, setSingleDate,
};
