// Finance feed test — drives src/lib/finance + src/lib/sheets against a LOCAL mock HTTP
// server (no browser, no Google, no live dashboard). Verifies the raw-CSV passthrough
// contract: Bearer auth, JSON body (property/statement/format/csv verbatim), success parsing,
// 409-locked propagation, URL derivation, sheet resolution, and period extraction.
// Part of `npm test`.
const http = require('http');
const { postFinanceStatement, financeUrl, verifyUrl, verifyFinanceStatement, resolveSheet, BALANCE_SHEET_TABS, CASH_FLOW_TAB, UploadError } = (() => {
  const f = require('../src/lib/finance');
  const { UploadError: UE } = require('../src/lib/uploader');
  return { ...f, UploadError: UE };
})();
const { extractAccountingPeriod, sheetId, csvUrl } = require('../src/lib/sheets');

let failed = 0;
const check = (name, cond) => { if (cond) { console.log('  ok:', name); } else { console.log('  FAIL:', name); failed++; } };

function startServer(queue) {
  const record = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      record.push({ auth: req.headers.authorization || '', ctype: req.headers['content-type'] || '', body: Buffer.concat(chunks).toString('utf8'), path: req.url });
      const next = queue.shift() || { status: 200, body: JSON.stringify({ ok: true }) };
      res.writeHead(next.status, { 'content-type': next.ctype || 'application/json' });
      res.end(next.body);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ port: server.address().port, record, close: () => server.close() })));
}
const cfgFor = (port, over = {}) => Object.assign({ url: `http://127.0.0.1:${port}/api/finance/statements`, token: 'test-token', timeout: 5000, retryBackoffs: [10, 10, 10], currency: 'IDR', source: 'vhp:gl:financial-statement', sheets: {} }, over);

const SAMPLE_CSV = '""," INCOME STATEMENT CONSOLIDATION  Accounting Period: NOVEMBER 2026  ACTUAL  "\n"","  1,000 ","58%","","","","","","","","","","","Room"\n';

(async () => {
  // --- A. success: JSON body, auth, raw csv verbatim, metadata
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, rows: 163, metrics: 13 }) }]);
    const period = extractAccountingPeriod(SAMPLE_CSV);
    const res = await postFinanceStatement({
      csv: SAMPLE_CSV,
      meta: { property: 'bkv', statement: 'pnl', period, sheetId: 'ABC', sheetUrl: 'https://x/edit', tab: 'CONSILIDATION (IDR)' },
      cfg: cfgFor(s.port),
    });
    const r0 = s.record[0];
    const body = JSON.parse(r0.body);
    check('A: returns ok', res.ok === true);
    check('A: rows echoed', res.rows === 163);
    check('A: metrics echoed', res.metrics === 13);
    check('A: Bearer auth', r0.auth === 'Bearer test-token');
    check('A: JSON content-type', /application\/json/.test(r0.ctype));
    check('A: posted to /api/finance/statements', r0.path === '/api/finance/statements');
    check('A: property upper-cased', body.property === 'BKV');
    check('A: statement', body.statement === 'pnl');
    check('A: format csv', body.format === 'csv');
    check('A: csv is VERBATIM (unchanged)', body.csv === SAMPLE_CSV);
    check('A: period parsed from csv', body.period && body.period.year === 2026 && body.period.month === 11);
    check('A: sheetId + tab carried', body.sheetId === 'ABC' && body.tab === 'CONSILIDATION (IDR)');
    check('A: fetchedAt present', typeof body.fetchedAt === 'string' && body.fetchedAt.length > 10);
    s.close();
  }

  // --- B. 409 locked -> UploadError{status:409}, not retried (so the runner marks it locked)
  {
    const s = await startServer([{ status: 409, body: JSON.stringify({ error: 'period FINAL and locked' }) }]);
    let threw = null;
    try { await postFinanceStatement({ csv: SAMPLE_CSV, meta: { property: 'BKV', statement: 'pnl' }, cfg: cfgFor(s.port) }); } catch (e) { threw = e; }
    check('B: 409 throws UploadError', threw instanceof UploadError);
    check('B: 409 status preserved', threw && threw.status === 409);
    check('B: 409 not retried (1 request)', s.record.length === 1);
    s.close();
  }

  // --- C. retry on 503 then succeed
  {
    const s = await startServer([{ status: 503, body: 'down' }, { status: 200, body: JSON.stringify({ ok: true }) }]);
    const res = await postFinanceStatement({ csv: SAMPLE_CSV, meta: { property: 'BKV', statement: 'pnl' }, cfg: cfgFor(s.port) });
    check('C: succeeds after 503 retry', res.ok === true);
    check('C: made 2 attempts', s.record.length === 2);
    s.close();
  }

  // --- D. validation: missing pieces throw UploadError (no server hit)
  {
    const base = cfgFor(1); // never contacted
    const must = async (label, p) => { let t = null; try { await postFinanceStatement(p); } catch (e) { t = e; } check(label, t instanceof UploadError); };
    await must('D: empty csv rejected', { csv: '  ', meta: { property: 'BKV', statement: 'pnl' }, cfg: base });
    await must('D: missing property rejected', { csv: SAMPLE_CSV, meta: { statement: 'pnl' }, cfg: base });
    await must('D: missing statement rejected', { csv: SAMPLE_CSV, meta: { property: 'BKV' }, cfg: base });
    await must('D: missing token rejected', { csv: SAMPLE_CSV, meta: { property: 'BKV', statement: 'pnl' }, cfg: Object.assign({}, base, { token: '' }) });
  }

  // --- E. financeUrl derivation (the configured URL is used verbatim when it has a path)
  check('E: full endpoint passes through', financeUrl({ url: 'https://d.example.com/api/finance/statements' }) === 'https://d.example.com/api/finance/statements');
  check('E: supabase function URL used VERBATIM', financeUrl({ url: 'https://abc.supabase.co/functions/v1/ingest' }) === 'https://abc.supabase.co/functions/v1/ingest');
  check('E: bare origin gets /api/finance/statements', financeUrl({ url: 'https://d.example.com' }) === 'https://d.example.com/api/finance/statements');
  check('E: trailing-slash origin gets the path', financeUrl({ url: 'https://d.example.com/' }) === 'https://d.example.com/api/finance/statements');
  { let t = null; try { financeUrl({ url: '' }); } catch (e) { t = e; } check('E: empty url throws', t instanceof UploadError); }
  check('E: verifyUrl keeps the endpoint path + adds query', verifyUrl({ url: 'https://abc.supabase.co/functions/v1/ingest' }, { property: 'bkv', statement: 'pnl', year: 2026, month: 11 }) === 'https://abc.supabase.co/functions/v1/ingest?property=BKV&statement=pnl&year=2026&month=11');

  // --- F. resolveSheet from config.sheets (by property code, case-insensitive)
  {
    const cfg = { sheets: { BKV: { pnl: { id: 'SID', tab: 'CONSILIDATION (IDR)' } } } };
    check('F: resolves configured sheet', JSON.stringify(resolveSheet(cfg, 'BKV', 'pnl')) === JSON.stringify({ id: 'SID', tab: 'CONSILIDATION (IDR)', tabs: null, gid: null }));
    check('F: unknown statement -> null', resolveSheet(cfg, 'BKV', 'cash_flow') === null);
    check('F: unknown property -> null', resolveSheet(cfg, 'BKDU', 'pnl') === null);
  }

  // --- G. sheets helpers
  check('G: sheetId from URL', sheetId('https://docs.google.com/spreadsheets/d/1EXAMPLEfakeSheetId_0123456789abcDEF/edit?usp=sharing') === '1EXAMPLEfakeSheetId_0123456789abcDEF');
  check('G: sheetId passthrough for bare id', sheetId('1EXAMPLEfakeSheetId_0123456789abcDEF') === '1EXAMPLEfakeSheetId_0123456789abcDEF');
  check('G: csvUrl by tag uses gviz', /gviz\/tq\?tqx=out:csv&sheet=CONSILIDATION/.test(csvUrl('ID', { tab: 'CONSILIDATION (IDR)' })));
  check('G: csvUrl by gid uses export', /export\?format=csv&gid=123/.test(csvUrl('ID', { gid: 123 })));
  check('G: period none -> null', extractAccountingPeriod('no period here') === null);
  check('G: period parses month name', (() => { const p = extractAccountingPeriod('x Accounting Period: MARCH 2025 y'); return p && p.year === 2025 && p.month === 3; })());

  // --- H. verify: GET with Bearer auth, query string, JSON parsed; non-2xx -> ok:false
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, property: 'BKV', rowCount: 163 }) }]);
    const v = await verifyFinanceStatement({ property: 'bkv', statement: 'pnl', year: 2026, month: 11, cfg: cfgFor(s.port) });
    const r0 = s.record[0];
    check('H: verify returns ok', v.ok === true && v.status === 200);
    check('H: verify Bearer auth', r0.auth === 'Bearer test-token');
    check('H: verify GET hits endpoint + query', /\/api\/finance\/statements\?property=BKV&statement=pnl&year=2026&month=11/.test(r0.path));
    check('H: verify body parsed', v.body && v.body.rowCount === 163);
    s.close();
  }
  {
    const s = await startServer([{ status: 404, body: JSON.stringify({ error: 'not found' }) }]);
    const v = await verifyFinanceStatement({ property: 'BKV', statement: 'pnl', year: 2020, month: 1, cfg: cfgFor(s.port) });
    check('H: non-2xx -> ok:false (no throw)', v.ok === false && v.status === 404);
    s.close();
  }

  // --- I. Balance Sheet standard tab set (the feed fans out one POST per tab)
  {
    check('I: BS tabs start with BS-Rp', BALANCE_SHEET_TABS[0] === 'BS-Rp');
    check('I: BS tabs end with Macro', BALANCE_SHEET_TABS[BALANCE_SHEET_TABS.length - 1] === 'Macro');
    check('I: BS tabs have 23 schedules', BALANCE_SHEET_TABS.filter((t) => /^Sched A\.\d+$/.test(t)).length === 23);
    check('I: BS tabs count = 25', BALANCE_SHEET_TABS.length === 25);
    check('I: BS tabs include Sched A.23', BALANCE_SHEET_TABS.includes('Sched A.23'));
    check('I: BS-US$ omitted by default', !BALANCE_SHEET_TABS.includes('BS-US$'));
  }

  // --- J. a balance_sheet POST carries its tab verbatim (dashboard routes by tab)
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, tab: 'Sched A.1', schedule: 'A.1', rows: 20 }) }]);
    const res = await postFinanceStatement({
      csv: SAMPLE_CSV,
      meta: { property: 'BKV', statement: 'balance_sheet', tab: 'Sched A.1', sheetId: 'ABC' },
      cfg: cfgFor(s.port),
    });
    const body = JSON.parse(s.record[0].body);
    check('J: statement is balance_sheet', body.statement === 'balance_sheet');
    check('J: schedule tab carried verbatim', body.tab === 'Sched A.1');
    check('J: dashboard rows + schedule echoed', res.rows === 20 && res.schedule === 'A.1');
    s.close();
  }

  // --- K. Cash Flow posts the single "CASH FLOW" tab, verbatim, and echoes reconciles
  {
    check('K: CASH_FLOW_TAB is "CASH FLOW"', CASH_FLOW_TAB === 'CASH FLOW');
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, rows: 63, sections: 3, reconciles: true }) }]);
    const res = await postFinanceStatement({
      csv: SAMPLE_CSV,
      meta: { property: 'BKV', statement: 'cash_flow', tab: CASH_FLOW_TAB, sheetId: 'ABC' },
      cfg: cfgFor(s.port),
    });
    const body = JSON.parse(s.record[0].body);
    check('K: statement is cash_flow', body.statement === 'cash_flow');
    check('K: tab is "CASH FLOW" verbatim', body.tab === 'CASH FLOW');
    check('K: dashboard rows + sections + reconciles echoed', res.rows === 63 && res.sections === 3 && res.reconciles === true);
    s.close();
  }

  if (failed === 0) { console.log('\n✅ FINANCE TESTS PASSED'); process.exit(0); }
  console.log(`\n❌ FINANCE TESTS FAILED (${failed})`); process.exit(1);
})();
