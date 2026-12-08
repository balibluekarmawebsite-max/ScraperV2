// Uploader test — drives src/lib/uploader against a LOCAL mock HTTP server (no browser,
// no live dashboard). Verifies the /api/import contract: Bearer auth, multipart fields
// (property/section/week_ending/source/file), success parsing, retries on 5xx, cold-start
// (HTML 2xx) retry, and hard-fail on 401. Part of `npm test`.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { uploadReportCsv, weekEnding, UploadError } = require('../src/lib/uploader');

let failed = 0;
const check = (name, cond) => { if (cond) { console.log('  ok:', name); } else { console.log('  FAIL:', name); failed++; } };

// A server that answers from a queue (default {ok:true}) and records each request.
function startServer(queue) {
  const record = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      record.push({ auth: req.headers.authorization || '', ctype: req.headers['content-type'] || '', body: Buffer.concat(chunks).toString('utf8') });
      const next = queue.shift() || { status: 200, body: JSON.stringify({ ok: true }) };
      res.writeHead(next.status, { 'content-type': next.ctype || 'application/json' });
      res.end(next.body);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ port: server.address().port, record, close: () => server.close() })));
}

const cfgFor = (port, over = {}) => Object.assign({ url: `http://127.0.0.1:${port}/api/import`, token: 'test-token', timeout: 5000, retryBackoffs: [10, 10, 10] }, over);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'up-'));
  const csv = path.join(tmp, 'yearly-forecast_bkubud_012026.csv');
  fs.writeFileSync(csv, '﻿Date,01/01 Jan,01/02 Feb\n1,20,20\n');

  // --- weekEnding: for any day, the most-recent Thursday (today if Thu), 0..6 days back
  for (let i = 0; i < 14; i++) {
    const d = new Date(2026, 0, 2 + i);
    const we = weekEnding(d);
    const wd = new Date(we + 'T00:00:00');
    const diff = Math.round((d - wd) / 86400000);
    if (wd.getDay() !== 4 || diff < 0 || diff > 6) { console.log('  FAIL: weekEnding', d.toDateString(), '->', we); failed++; }
  }
  console.log('  ok: weekEnding is always the most-recent Thursday (0..6 days back)');

  // --- A. success: fields + auth + success parsing
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, written: 365 }) }]);
    const res = await uploadReportCsv({ filePath: csv, property: 'bkDU', section: 'B', source: 'vhp:yearly-forecast', weekEndingDate: '2026-12-10', cfg: cfgFor(s.port) });
    const r0 = s.record[0];
    check('A: returns ok', res.ok === true);
    check('A: written echoed', res.written === 365);
    check('A: Bearer auth sent', r0.auth === 'Bearer test-token');
    check('A: multipart content-type', /multipart\/form-data/.test(r0.ctype));
    check('A: property upper-cased (BKDU)', /name="property"[\s\S]*?BKDU/.test(r0.body));
    check('A: section B', /name="section"[\s\S]*?\bB\b/.test(r0.body));
    check('A: week_ending', /name="week_ending"[\s\S]*?2026-12-10/.test(r0.body));
    check('A: source', /name="source"[\s\S]*?vhp:yearly-forecast/.test(r0.body));
    check('A: file part w/ filename', /name="file"; filename="yearly-forecast_bkubud_012026\.csv"/.test(r0.body));
    check('A: csv content present', /01\/01 Jan/.test(r0.body));
    s.close();
  }

  // --- B. retry on 503 then succeed
  {
    const s = await startServer([{ status: 503, body: 'temporarily down' }, { status: 200, body: JSON.stringify({ ok: true, written: 7 }) }]);
    const res = await uploadReportCsv({ filePath: csv, property: 'BKDU', section: 'B', cfg: cfgFor(s.port) });
    check('B: succeeds after a 503 retry', res.ok === true && res.written === 7);
    check('B: made exactly 2 attempts', s.record.length === 2);
    s.close();
  }

  // --- C. cold start: 2xx HTML app-shell, then real JSON
  {
    const s = await startServer([{ status: 200, ctype: 'text/html', body: '<!DOCTYPE html><html>app shell</html>' }, { status: 200, body: JSON.stringify({ ok: true }) }]);
    const res = await uploadReportCsv({ filePath: csv, property: 'BKDU', section: 'B', cfg: cfgFor(s.port) });
    check('C: retries a 2xx HTML cold-start then succeeds', res.ok === true && s.record.length === 2);
    s.close();
  }

  // --- D. hard-fail 401 (no retry)
  {
    const s = await startServer([{ status: 401, body: JSON.stringify({ error: 'invalid token' }) }]);
    let threw = null;
    try { await uploadReportCsv({ filePath: csv, property: 'BKDU', section: 'B', cfg: cfgFor(s.port) }); }
    catch (e) { threw = e; }
    check('D: throws UploadError on 401', threw instanceof UploadError && threw.status === 401);
    check('D: did NOT retry a 401', s.record.length === 1);
    s.close();
  }

  // --- E. missing token -> clear error, no request
  {
    const s = await startServer([]);
    let threw = null;
    try { await uploadReportCsv({ filePath: csv, property: 'BKDU', section: 'B', cfg: cfgFor(s.port, { token: '' }) }); }
    catch (e) { threw = e; }
    check('E: refuses with no token (no request made)', threw instanceof UploadError && s.record.length === 0);
    s.close();
  }

  // --- F. requireVia: a via=vhp success passes
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, written: 12, via: 'vhp', source: 'scraperv2:yearly-forecast' }) }]);
    const res = await uploadReportCsv({ filePath: csv, property: 'BKDU', section: 'B', source: 'scraperv2:yearly-forecast', requireVia: 'vhp', cfg: cfgFor(s.port) });
    check('F: via=vhp accepted when vhp required', res.ok === true && res.via === 'vhp' && res.written === 12);
    s.close();
  }

  // --- G. requireVia: a via=ai "success" is REJECTED (format mismatch), not retried
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, written: 12, via: 'ai' }) }]);
    let threw = null;
    try { await uploadReportCsv({ filePath: csv, property: 'BKDU', section: 'B', requireVia: 'vhp', cfg: cfgFor(s.port) }); }
    catch (e) { threw = e; }
    check('G: via=ai rejected when vhp required', threw instanceof UploadError);
    check('G: via mismatch is NOT retried', s.record.length === 1);
    s.close();
  }

  // --- H. no requireVia: via is informational only (ai is accepted)
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, via: 'ai' }) }]);
    const res = await uploadReportCsv({ filePath: csv, property: 'BKDU', section: 'B', cfg: cfgFor(s.port) });
    check('H: via=ai accepted when not required', res.ok === true);
    s.close();
  }

  // --- I. uploadName is sent as the multipart filename
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, via: 'vhp' }) }]);
    await uploadReportCsv({ filePath: csv, property: 'BKDU', section: 'B', requireVia: 'vhp', uploadName: 'scraperv2-bkdu-yearly-forecast.csv', cfg: cfgFor(s.port) });
    check('I: multipart file uses uploadName', /name="file"; filename="scraperv2-bkdu-yearly-forecast\.csv"/.test(s.record[0].body));
    s.close();
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed === 0) { console.log('\n✅ UPLOADER TESTS PASSED'); process.exit(0); }
  console.log(`\n❌ UPLOADER TESTS FAILED (${failed})`); process.exit(1);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
