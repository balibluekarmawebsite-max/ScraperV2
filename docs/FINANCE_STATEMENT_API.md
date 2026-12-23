# Finance Dashboard — Financial Statement API

**Give this to the finance dashboard agent so it can build the ingest endpoint.**

ScraperV2 downloads VHP's financial statements (P&L, Balance Sheet, optionally Cash Flow)
per property per accounting month and POSTs them to the finance dashboard **as raw CSV** —
exactly as fetched, no reformatting. **The dashboard parses the CSV.** This is a *separate*
system from the Sales Dashboard (its own host, its own token).

## 1. Where the data comes from (context)

- In VHP (GL → Closing → **Financial Statement**), each statement row links to a
  vendor-maintained **Google Sheets** workbook (owner: the accounting vendor). The "export"
  button in VHP just *refreshes* that sheet for the selected Accounting Period.
- Those sheets are shared **UNLISTED** ("anyone with the link can view"), so ScraperV2 reads
  the consolidated tab as **CSV over plain HTTPS, with no Google login** (gviz export).
- ScraperV2 then POSTs that CSV here. The dashboard never touches VHP or Google.

## 2. Properties & statements

| `property` | Hotel                | | `statement`      | VHP row                       |
|------------|----------------------|-|------------------|-------------------------------|
| `BKDU`     | Blue Karma Ubud      | | `pnl`            | P&L Consolidated (file 206)    |
| `BKDS`     | Blue Karma Seminyak  | | `balance_sheet`  | Balance Sheet (file 207)       |
| `BKV`      | Blue Karma Village   | | `cash_flow`      | Cash Flow (file 201, optional) |

## 3. Endpoint

```
POST https://<your-finance-dashboard>/api/finance/statements
Content-Type: application/json
Authorization: Bearer <FINANCE_IMPORT_TOKEN>
```

Issue **one** bearer token for ScraperV2. (Same auth style as the Sales Dashboard.)

## 4. Request body (JSON)

```jsonc
{
  "property": "BKV",                      // BKDU | BKDS | BKV
  "statement": "pnl",                     // pnl | balance_sheet | cash_flow
  "period": { "label": "NOVEMBER 2026", "year": 2026, "month": 11 }, // best-effort, see §6
  "currency": "IDR",
  "source": "vhp:gl:financial-statement",
  "sheetId": "<google-sheet-id>",
  "sheetUrl": "https://docs.google.com/spreadsheets/d/<google-sheet-id>/edit",
  "tab": "CONSILIDATION (IDR)",
  "format": "csv",
  "fetchedAt": "2026-12-23T04:07:00Z",
  "csv": "<the raw CSV, verbatim — parse this>"
}
```

- Treat **`csv`** as the source of truth. The other fields are routing/metadata helpers.
- `period` is parsed by ScraperV2 from the CSV header (`Accounting Period: NOVEMBER 2026`) as
  a convenience; if ScraperV2 can't find it, it sends `"period": null` — then derive it from
  the CSV yourself. `month` is 1–12.

## 5. CSV layout the dashboard must parse (P&L — "CONSILIDATION (IDR)" tab)

One accounting period per file, with comparatives. **26 columns, 0-indexed.** Illustrative
row (numbers are fake):

```
col 0 : (blank)
col 1 : ACTUAL (this month)          e.g. "  1,000,000 "  (illustrative)
col 2 : ACTUAL % of revenue          e.g. "12.34%"       (illustrative)
col 3 : BUDGET                       col 4 : BUDGET %
col 5 : VARIANCE (actual − budget)   col 6 : VARIANCE %
col 7 : LAST MONTH                   col 8 : LAST MONTH %
col 9 : LAST YEAR (same month)       col 10: LAST YEAR %
col 11–12: (blank)
col 13: SECTION header   e.g. "REVENUE", "COST OF SALES", "PAYROLL & RELATED EXPENSES" …
col 14: LINE label       e.g. "Room", "Food & Beverage", "TOTAL REVENUE", "NETT OWNER SHARE PROFIT"
col 15: YTD ACTUAL                   col 16: YTD ACTUAL %
col 17: YTD BUDGET                   col 18: YTD BUDGET %
col 19: YTD VARIANCE                 col 20: YTD VARIANCE %
col 21: YTD LAST YEAR                col 22: YTD LAST YEAR %   (row 1 of this col also carries a "Created: dd/mm/yy" stamp)
col 23: (blank)
col 24: YTD Variance vs last year    col 25: its %
```

Parsing rules:
- **Row 1** is the header; it also embeds the title + `Accounting Period: <MONTH> <YEAR>`.
- A row is a **section header** when col 13 is non-empty (and the amount cols are blank).
- A row is a **line item / total** when col 14 is non-empty. Totals are labelled
  `TOTAL …` / `GROSS OPERATING INCOME` / `TOTAL EBITDA` / `NETT OWNER SHARE PROFIT`.
- The top block (before the first `REVENUE` section) is **statistics**, not money: Room Count,
  Available Rooms, % Occupancy, ADR, RevPar, covers, performance indicators, etc. Amount cols
  there are counts/ratios, not IDR. You can keep or ignore these.
- Numbers use **thousands separators and `( )` for negatives**, e.g. `"  (128,868,606)"`.
  Strip spaces/commas; treat `(x)` as `−x`; `%` cells are percentages.
- Expect blank spacer rows between sections — skip rows where col 13 and col 14 are both empty.

The P&L sections, in order: *statistics block* → **REVENUE** → **COST OF SALES** →
**PAYROLL & RELATED EXPENSES** → **PROVISION FOR OPERATING EQUIPMENT** → **OTHER EXPENSES** →
**TOTAL DEPT. COST & EXPENSES** → **DEPT. OPERATING PROFIT (LOSS)** → **OVERHEAD DEPARTMENT**
(payroll + other) → **GROSS OPERATING INCOME** → **Management Fee / incentive** →
**TOTAL EBITDA** → **OTHER EXPENSES** (tax, provision, depreciation) → **NETT OWNER SHARE PROFIT**.

Balance Sheet & Cash Flow are their own tabs with their own layouts — same transport, parse
per their shape once ScraperV2 starts sending them.

## 6. Idempotency — UPSERT / REPLACE (differs from the arrivals feed)

- **Unique key = (`property`, `statement`, `period.year`, `period.month`).**
- On re-POST of the same key, **replace** that statement's stored data. Financials get
  restated after adjustments, so the latest POST for a month wins — do **not** append.

## 7. Verify endpoint

```
GET /api/finance/statements?property=BKV&statement=pnl&year=2026&month=11
Authorization: Bearer <token>
```
Return e.g. `{ ok, property, statement, period, rowCount, updatedAt, sourceSheetId }`.

## 8. Cadence, retries, responses

- **Monthly**, after each month-close. ScraperV2 posts one CSV per property per statement.
- **One period per file:** the Google Sheet holds whatever Accounting Period was last exported
  in VHP, so each POST is a single month (current, or a re-exported historical month for
  backfill). The dashboard keys on `period`, so late backfills land in the right month.
- **Retries:** ScraperV2 retries only `429` / `5xx`. Return `4xx` for a bad payload (not
  retried). Return `409` if the period is locked/closed on your side — ScraperV2 treats it as
  accepted (won't retry, won't fail the run).
- **Response:** `2xx` on success, e.g. `{ "ok": true, "property": "BKV", "statement": "pnl", "period": {...}, "rows": 163 }`.

## Open items

1. Balance Sheet & Cash Flow tab names + layouts (P&L is `CONSILIDATION (IDR)`; the others
   TBD once ScraperV2 reads them).
2. Whether you also want the **USD** consolidation (`CONSOLIDATION (USD)` tab) and/or the
   per-department schedules (ROOMS, F&B, SPA, …) — currently we send the IDR consolidation only.
3. BKDU / BKDS sheet ids (we have BKV; the others come from running the VHP probe on those
   properties).
