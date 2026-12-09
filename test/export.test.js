// Unit test for src/lib/export.pickCsvIndex — the logic that chooses the CSV row
// from VHP's printer menu. The live menu is ["Print","Export to CSV"] (confirmed
// by the network probe), so "Export to CSV" MUST win; a plain "Print CSV" must win
// outright; a PRINT+CSV combo must beat a bare-CSV row that appears earlier. Part
// of `npm test` so the picker can't silently regress. No browser needed.
const { pickCsvIndex } = require('../src/lib/export');

let failed = 0;
const eq = (name, got, want) => {
  const ok = got === want;
  console.log((ok ? '  ok: ' : '  FAIL: ') + name + (ok ? '' : `  got ${got} want ${want}`));
  if (!ok) failed++;
};

eq('exact "Print CSV" wins', pickCsvIndex(['Print CSV', 'Print PDF']), 0);
eq('real VHP menu — "Export to CSV"', pickCsvIndex(['Print', 'Export to CSV']), 1);
eq('PRINT+CSV combo beats an earlier bare-CSV row', pickCsvIndex(['Download CSV', 'Print to CSV']), 1);
eq('bare CSV fallback', pickCsvIndex(['Foo', 'Something CSV']), 1);
eq('case-insensitive', pickCsvIndex(['export to csv']), 0);
eq('no CSV row -> -1', pickCsvIndex(['Print', 'Print PDF']), -1);
eq('empty menu -> -1', pickCsvIndex([]), -1);
eq('blanks are tolerated', pickCsvIndex(['', null, 'Export CSV']), 2);

if (failed === 0) {
  console.log('\n✅ EXPORT TESTS PASSED');
  process.exit(0);
}
console.log(`\n❌ EXPORT TESTS FAILED (${failed})`);
process.exit(1);
