# Finance Dashboard — Financial Statement API (DRAFT)

**Give this to the finance dashboard agent so it can build the ingest endpoint.**
ScraperV2 will scrape VHP's GL Financial Statements (P&L, Balance Sheet, optionally
Cash Flow) per property per accounting month and POST them to the finance dashboard.
This is a **separate** system from the Sales Dashboard — its own host, its own token.

> Status: DRAFT. The transport, envelope, auth, idempotency and verify contract below
> are final. The exact statement **columns and line layout** are finalized once ScraperV2
> parses a real VHP export (see "Open items"). Build the ingest to accept the flexible
> `lines[]` shape below and you won't need to change it when the exact rows land.

---

## 1. Source (for context)

- VHP Cloud → **GL → Closing** (`/app/GL/closing`) → **FINANCIAL STATEMENT** button →
  a dialog with an **Accounting Period** (one calendar month, e.g. `01/11/26 – 30/11/26`)
  and a table of statement files, each with a per-row **export** action.
- Statements we send: **P&L Consolidated** (primary), **Balance Sheet**, and optionally
  **Cash Flow**.
- Each statement exports as an `.xls` (the File Name column shows `NAME.xls|<google-sheet-url>`).
  ScraperV2 downloads/export it, parses it, and posts the JSON below. The dashboard does
  **not** need to touch VHP or Google.

## 2. Properties

| Property code | Hotel                     |
|---------------|---------------------------|
| `BKDU`        | Blue Karma Ubud           |
| `BKDS`        | Blue Karma Seminyak       |
| `BKV`         | Blue Karma Village        |

(Same codes as the Sales Dashboard, so the two systems line up.)

## 3. Endpoint

```
POST https://<your-finance-dashboard>/api/finance/statements
Content-Type: application/json
Authorization: Bearer <FINANCE_IMPORT_TOKEN>
```

Issue **one** bearer token for ScraperV2; it sends it on every request. (Same auth
pattern as the Sales Dashboard — a single long-lived import token.)

## 4. Request body (JSON)

```jsonc
{
  "property": "BKV",                      // BKDU | BKDS | BKV
  "statement": "pnl",                     // pnl | balance_sheet | cash_flow
  "period": { "start": "2026-11-01", "end": "2026-11-30" },
  "fiscalYear": 2026,                     // = period's year
  "fiscalMonth": 11,                      // 1..12
  "currency": "IDR",
  "source": "vhp:gl:financial-statement", // constant tag identifying the producer
  "sourceFile": "PNLBEV-NEW2 - 041125.xls", // VHP's file name, for audit
  "generatedAt": "2026-12-23T04:00:00Z",  // when ScraperV2 pulled it (ISO-8601)

  // The amount columns each line carries. VHP P&L templates vary (current month,
  // YTD, budget, variance, prior year). ScraperV2 sends whichever the template has;
  // build the store to accept a DYNAMIC set of column keys, not a fixed few.
  "columns": ["current_month", "ytd"],

  "lines": [
    { "row": 1, "code": "4000", "label": "ROOM REVENUE",  "section": "REVENUE",  "level": 1, "isTotal": false, "amounts": { "current_month": 1250000000.00, "ytd": 13750000000.00 } },
    { "row": 2, "code": "4100", "label": "F&B REVENUE",   "section": "REVENUE",  "level": 1, "isTotal": false, "amounts": { "current_month": 320000000.00,  "ytd": 3400000000.00 } },
    { "row": 9, "code": null,   "label": "TOTAL REVENUE", "section": "REVENUE",  "level": 0, "isTotal": true,  "amounts": { "current_month": 1570000000.00, "ytd": 17150000000.00 } },
    { "row": 12,"code": "5000", "label": "COST OF SALES", "section": "COGS",     "level": 1, "isTotal": false, "amounts": { "current_month": -210000000.00, "ytd": -2300000000.00 } }
    // ... every row of the statement, in VHP's order ...
  ],

  // OPTIONAL audit copy of the source export (so the dashboard keeps the raw file
  // behind each parse). Omit if you don't want it stored.
  "rawFormat": "csv",                     // csv | xlsx_base64
  "raw": "<csv text or base64 of the .xls>"
}
```

### Field notes
- **`statement`** — `pnl` | `balance_sheet` | `cash_flow`.
- **`period`** — the accounting month (inclusive). `fiscalYear`/`fiscalMonth` are provided
  so you can index/dedupe without parsing dates.
- **`columns`** — list of the amount-column keys present in `lines[].amounts`. Treat it as
  dynamic. Likely keys: `current_month`, `ytd`, `budget`, `variance`, `prior_year`
  (confirmed once we read a real file).
- **`lines[]`** — one entry per statement row, in original order:
  - `row` — original row index (preserve for display order).
  - `code` — GL account number when present; `null` for section headers / subtotals.
  - `label` — the line text (account name or section/total label).
  - `section` — the statement section (REVENUE, COGS, EXPENSES, …) when derivable.
  - `level` — nesting depth (0 = section/total line, 1 = line item, 2 = sub-line) for indenting.
  - `isTotal` — `true` for subtotal/total rows (so charts can skip or highlight them).
  - `amounts` — map of `column key → number`. **Numbers, not strings** (no thousands
    separators, no currency symbol). Sign convention confirmed from a real export — expect
    expenses negative; the dashboard should not assume.
- **`raw`/`rawFormat`** — optional. Keeping the source export lets you re-derive if the
  parse ever needs fixing. Safe to ignore if you only want the structured lines.

## 5. Idempotency — UPSERT / REPLACE (important, differs from the arrivals feed)

- **Unique key = (`property`, `statement`, `fiscalYear`, `fiscalMonth`).**
- On re-POST of the same key, **replace** that statement's stored lines with the new set.
  Financials get **restated** after adjustments, so a re-send must **overwrite**, not append.
- This is the opposite of the arrivals feed (which was insert-only dedupe). Here the latest
  POST for a month is the truth.

## 6. Verify endpoint (for confidence checks + backfill verification)

```
GET /api/finance/statements?property=BKV&statement=pnl&year=2026&month=11
Authorization: Bearer <token>
```
Return e.g.:
```json
{ "ok": true, "property": "BKV", "statement": "pnl",
  "period": { "start": "2026-11-01", "end": "2026-11-30" },
  "lineCount": 42,
  "totals": { "net_profit": { "current_month": 410000000.00, "ytd": 4100000000.00 } },
  "sourceFile": "PNLBEV-NEW2 - 041125.xls",
  "updatedAt": "2026-12-23T04:00:12Z" }
```

A list form is also useful: `GET /api/finance/statements?property=BKV&statement=pnl`
→ which months are loaded, so a backfill can confirm coverage.

## 7. Cadence & retries

- **Monthly**, after each month is closed in VHP (the GL Closing page shows "Last Close").
  ScraperV2 runs one POST per property per statement per closed month.
- **Backfill**: history (e.g. 2024-01 onward) is sent the same way, one month at a time —
  identical pattern to the arrivals backfill we just completed. Re-running is safe because
  of the upsert rule in §5.
- **Retry policy**: ScraperV2 retries only on `429` and `5xx`. Return `4xx` for a bad
  payload (it will NOT be retried). If a period is locked/closed on your side, return `409`
  and ScraperV2 treats it as accepted (won't retry, won't flag as failed).

## 8. Response

- `2xx` on success, e.g. `{ "ok": true, "statement": "pnl", "property": "BKV", "upserted": 42 }`.
- `4xx` — validation error (describe what's wrong in the body).
- `409` — period locked/closed; ScraperV2 treats as accepted.

---

## Open items (ScraperV2 confirms these from a live export, then this doc is finalized)

1. **Export format** — the File Name shows `*.xls|https://docs.google.com/...`. ScraperV2
   will confirm whether the row's export icon **downloads the .xls** or **opens the Google
   Sheet**, and parse accordingly. The API above is unaffected either way.
2. **Columns** present in each template (current month / YTD / budget / variance / prior year).
3. **Sign convention** for expenses and contra lines.
4. **The full line list** per statement (account codes, section grouping, which rows are totals).
5. Whether **Cash Flow** (file 201) is wanted too, or just P&L (206) + Balance Sheet (207).

These affect only the *contents* of `lines[]`/`columns`, not the transport, auth, idempotency
or verify contract — so the dashboard can be built now against this shape.
