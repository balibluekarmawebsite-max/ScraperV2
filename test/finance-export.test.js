// Unit tests for the VHP financial-export statement matcher + poll-tab defaults.
// Pure logic only — no browser, no network (requiring the lib just pulls in ./sheets, which
// is plain HTTP with no side effects). The matcher decides WHICH dialog row we click to
// export, so a cross-match would export the wrong statement — these lock that down.

const { STATEMENT_MATCH, DEFAULT_POLL_TAB } = require('../src/lib/vhpFinancialExport');

let pass = 0, fail = 0;
const check = (name, cond) => { if (cond) { pass++; console.log(`✅ ${name}`); } else { fail++; console.log(`❌ ${name}`); } };

// Real dialog row descriptions observed in VHP (Ubud).
const ROWS = {
  pnl: 'PNL BLUE KARMA UBUD 2026 NEW',
  balance_sheet: 'BALANCE SHEET BLUE KARMA UBUD 2026',
  cash_flow: 'CASH FLOW',
};

// Each statement matches its OWN row …
for (const [stmt, desc] of Object.entries(ROWS)) {
  check(`${stmt} matches its row`, STATEMENT_MATCH[stmt].test(desc));
}
// … and does NOT match the other two (no cross-matching → never export the wrong statement).
for (const [stmt, desc] of Object.entries(ROWS)) {
  for (const other of Object.keys(STATEMENT_MATCH)) {
    if (other === stmt) continue;
    check(`${other} does NOT match the ${stmt} row`, !STATEMENT_MATCH[other].test(desc));
  }
}
// Common P&L naming variants other hotels might use still match.
for (const v of ['P&L STATEMENT', 'P & L', 'PROFIT AND LOSS', 'CONSOLIDATION (IDR)']) {
  check(`pnl matches "${v}"`, STATEMENT_MATCH.pnl.test(v));
}
// The old loose regex matched a stray "PL" inside a word — the tightened one must NOT.
check('pnl does NOT match "SAMPLE REPORT"', !STATEMENT_MATCH.pnl.test('SAMPLE REPORT'));
check('pnl does NOT match "DISPLAY BUDGET"', !STATEMENT_MATCH.pnl.test('DISPLAY BUDGET'));

// Poll-tab defaults — the tab we read back to confirm the export landed on the target month.
check('poll tab pnl = CONSILIDATION (IDR)', DEFAULT_POLL_TAB.pnl === 'CONSILIDATION (IDR)');
check('poll tab balance_sheet = BS-Rp', DEFAULT_POLL_TAB.balance_sheet === 'BS-Rp');
check('poll tab cash_flow = CASH FLOW', DEFAULT_POLL_TAB.cash_flow === 'CASH FLOW');

console.log(`\n${fail ? '❌ EXPORT MATCHER TESTS FAILED' : '✅ EXPORT MATCHER TESTS PASSED'} (${pass} passed, ${fail} failed)`);
process.exit(fail ? 1 : 0);
