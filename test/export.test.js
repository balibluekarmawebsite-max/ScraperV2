// Unit test for src/lib/export.pickCsvIndex — the logic that chooses the CSV row
// from VHP's printer menu. The live menu is ["Print","Export to CSV"] (confirmed
// by the network probe), so "Export to CSV" MUST win; a plain "Print CSV" must win
// outright; a PRINT+CSV combo must beat a bare-CSV row that appears earlier. Part
// of `npm test` so the picker can't silently regress. No browser needed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pickCsvIndex, readCsvText } = require('../src/lib/export');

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

// The REAL Arrival Guest print menu (confirmed by screenshot 2026-12-21): five rows,
// only "Export to CSV" is the CSV export. The four "Print*" rows must never win — in
// particular the PRINT+CSV rule must NOT fire here (no single row has both words).
eq('Arrival Guest menu -> "Export to CSV" (row 2)',
  pickCsvIndex(['Print', 'Print Option', 'Export to CSV', 'Print With Detail Remark', 'Print With Reservation Member Remark Only']),
  2);

// readCsvText — the PII-safe read for the guest CSV (mirrors the Python _read_text):
// strip VHP's UTF-8 BOM, keep clean UTF-8, and fall back to latin1 on an invalid byte so a
// guest name is never mangled into U+FFFD. File-based, so it uses a throwaway temp dir.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-'));
  const w = (name, buf) => { const p = path.join(tmp, name); fs.writeFileSync(p, buf); return p; };

  // BOM is stripped so the first column name is clean (no leading U+FEFF).
  const bom = w('bom.csv', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('Reservation,Name\n1,Jane\n', 'utf8')]));
  eq('readCsvText strips UTF-8 BOM', readCsvText(bom), 'Reservation,Name\n1,Jane\n');

  // Clean UTF-8 (é as C3 A9) passes through unchanged.
  const utf8 = w('utf8.csv', Buffer.from('Name\nJosé\n', 'utf8'));
  eq('readCsvText keeps valid UTF-8', readCsvText(utf8), 'Name\nJosé\n');

  // A lone 0xE9 ("é" in cp1252/latin1) is invalid UTF-8 -> falls back to latin1, no U+FFFD.
  const latin = w('latin.csv', Buffer.from([0x4E, 0xE9, 0x6C, 0x0A])); // "Nél\n" in latin1
  const got = readCsvText(latin);
  eq('readCsvText latin1 fallback decodes the byte', got, 'Nél\n');
  eq('readCsvText latin1 fallback has no U+FFFD', got.includes('\uFFFD'), false);

  // BOM + latin1 together: BOM stripped at byte level, then latin1 fallback still works.
  const both = w('both.csv', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF, 0x4E, 0xE9, 0x0A])]));
  eq('readCsvText strips BOM even on the latin1 path', readCsvText(both), 'Né\n');

  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed === 0) {
  console.log('\n✅ EXPORT TESTS PASSED');
  process.exit(0);
}
console.log(`\n❌ EXPORT TESTS FAILED (${failed})`);
process.exit(1);
