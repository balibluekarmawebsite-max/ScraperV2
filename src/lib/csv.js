// Minimal, correct CSV helpers.
// A cell is quoted only if it contains a comma, quote or newline
// (so revenue like 430,192,568 is safely wrapped in quotes).
const csvCell = (v) => {
  const s = (v == null ? '' : String(v)).trim();
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvRow = (arr) => arr.map(csvCell).join(',');
const toCsv = (rows) => rows.map(csvRow).join('\r\n'); // CRLF = Excel-friendly

module.exports = { csvCell, csvRow, toCsv };
