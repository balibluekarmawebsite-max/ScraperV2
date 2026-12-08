// Daily-feeds test — drives src/lib/uploader's /api/daily/* paths against a LOCAL mock
// server (no browser, no live dashboard). Verifies: pickup/cancellation multipart CSV,
// reservation/departure aggregated JSON, "accept any 2xx" (these endpoints are idempotent
// and don't return the /api/import {ok:true} shape), retries + cold-start, and the
// dailyUrl derivation. Part of `npm test`.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { uploadDailyCsv, uploadDailyJson, dailyUrl, UploadError } = require('../src/lib/uploader');

let failed = 0;
const check = (name, cond) => { if (cond) { console.log('  ok:', name); } else { console.log('  FAIL:', name); failed++; } };

// A server that answers from a queue (default {ok:true}) and records each request.
function startServer(queue) {
  const record = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      record.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || '',
        ctype: req.headers['content-type'] || '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const next = queue.shift() || { status: 200, body: JSON.stringify({ ok: true }) };
      res.writeHead(next.status, { 'content-type': next.ctype || 'application/json' });
      res.end(next.body);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ port: server.address().port, record, close: () => server.close() })));
}

const cfgFor = (port, over = {}) => Object.assign(
  { url: `http://127.0.0.1:${port}/api/import`, token: 'test-token', timeout: 5000, retryBackoffs: [10, 10, 10] },
  over
);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-'));
  const csv = path.join(tmp, 'pickup_bkds.csv');
  fs.writeFileSync(csv, 'Date,Dec,Jan\n1,20,20\n');

  // --- dailyUrl derivation (daily endpoints are built from the /api/import URL)
  check('dailyUrl: /api/import -> /api/daily/pickup',
    dailyUrl({ url: 'https://x.test/api/import' }, 'pickup') === 'https://x.test/api/daily/pickup');
  check('dailyUrl: trailing slash tolerated',
    dailyUrl({ url: 'https://x.test/api/import/' }, 'cancellation') === 'https://x.test/api/daily/cancellation');
  check('dailyUrl: non-import base falls back to same origin',
    dailyUrl({ url: 'https://x.test/whatever' }, 'reservation') === 'https://x.test/api/daily/reservation');

  // --- A. pickup CSV: property + snapshotDate + source + file; accepts {ok:true}
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true, written: 12 }) }]);
    const res = await uploadDailyCsv({ filePath: csv, feed: 'pickup', property: 'bkds', snapshotDate: '2026-12-07', source: 'scraperv2:pickup', cfg: cfgFor(s.port) });
    const r0 = s.record[0];
    check('A: pickup returns ok + written', res.ok === true && res.written === 12);
    check('A: posted to /api/daily/pickup', r0.url === '/api/daily/pickup');
    check('A: Bearer auth sent', r0.auth === 'Bearer test-token');
    check('A: multipart content-type', /multipart\/form-data/.test(r0.ctype));
    check('A: property upper-cased (BKDS)', /name="property"[\s\S]*?BKDS/.test(r0.body));
    check('A: snapshotDate sent', /name="snapshotDate"[\s\S]*?2026-12-07/.test(r0.body));
    check('A: source sent', /name="source"[\s\S]*?scraperv2:pickup/.test(r0.body));
    check('A: file part present', /name="file"; filename=/.test(r0.body));
    s.close();
  }

  // --- B. cancellation CSV: property + file, NO snapshotDate; accepts a non-{ok} 2xx
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ written: 3 }) }]);
    const res = await uploadDailyCsv({ filePath: csv, feed: 'cancellation', property: 'BKV', cfg: cfgFor(s.port) });
    const r0 = s.record[0];
    check('B: cancellation accepts any 2xx (no {ok} required)', res.ok === true);
    check('B: posted to /api/daily/cancellation', r0.url === '/api/daily/cancellation');
    check('B: NO snapshotDate field', !/name="snapshotDate"/.test(r0.body));
    s.close();
  }

  // --- C. reservation JSON: body + content-type + accepts any 2xx
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ stored: true }) }]);
    const payload = { property: 'BKDS', snapshotDate: '2026-12-07', pickups: [{ agent: 'BOOKING.COM', roomNights: 9, reservations: 4 }], arrivals: [{ date: '2026-12-06', rooms: 3 }] };
    const res = await uploadDailyJson({ feed: 'reservation', payload, cfg: cfgFor(s.port) });
    const r0 = s.record[0];
    check('C: reservation returns ok on any 2xx', res.ok === true);
    check('C: posted to /api/daily/reservation', r0.url === '/api/daily/reservation');
    check('C: JSON content-type', /application\/json/.test(r0.ctype));
    const sent = JSON.parse(r0.body);
    check('C: JSON body round-trips', sent.property === 'BKDS' && sent.pickups[0].agent === 'BOOKING.COM' && sent.arrivals[0].rooms === 3);
    s.close();
  }

  // --- D. departure JSON: departures[] round-trips
  {
    const s = await startServer([{ status: 200, body: JSON.stringify({ ok: true }) }]);
    const payload = { property: 'BKV', snapshotDate: '2026-12-07', departures: [{ date: '2026-12-06', rooms: 2 }, { date: '2026-12-07', rooms: 4 }, { date: '2026-12-08', rooms: 4 }] };
    const res = await uploadDailyJson({ feed: 'departure', payload, cfg: cfgFor(s.port) });
    check('D: departure posted to /api/daily/departure', s.record[0].url === '/api/daily/departure' && res.ok === true);
    const sent = JSON.parse(s.record[0].body);
    check('D: departures[] round-trips (3 entries)', sent.departures.length === 3 && sent.departures[1].rooms === 4);
    s.close();
  }

  // --- E. retry on 503 then succeed (JSON path)
  {
    const s = await startServer([{ status: 503, body: 'down' }, { status: 200, body: JSON.stringify({ ok: true }) }]);
    const res = await uploadDailyJson({ feed: 'reservation', payload: { property: 'BKDS', arrivals: [] }, cfg: cfgFor(s.port) });
    check('E: JSON retries a 503 then succeeds', res.ok === true && s.record.length === 2);
    s.close();
  }

  // --- F. cold-start: 2xx HTML app-shell, then real JSON (JSON path)
  {
    const s = await startServer([{ status: 200, ctype: 'text/html', body: '<!DOCTYPE html><html>shell</html>' }, { status: 200, body: JSON.stringify({ ok: true }) }]);
    const res = await uploadDailyJson({ feed: 'departure', payload: { property: 'BKV', departures: [] }, cfg: cfgFor(s.port) });
    check('F: JSON retries a 2xx-HTML cold start then succeeds', res.ok === true && s.record.length === 2);
    s.close();
  }

  // --- G. hard-fail 401 (no retry) on a daily CSV
  {
    const s = await startServer([{ status: 401, body: JSON.stringify({ error: 'invalid token' }) }]);
    let threw = null;
    try { await uploadDailyCsv({ filePath: csv, feed: 'pickup', property: 'BKDS', snapshotDate: '2026-12-07', cfg: cfgFor(s.port) }); }
    catch (e) { threw = e; }
    check('G: daily CSV hard-fails a 401 (no retry)', threw instanceof UploadError && threw.status === 401 && s.record.length === 1);
    s.close();
  }

  // --- H. missing token -> clear error, no request (JSON)
  {
    const s = await startServer([]);
    let threw = null;
    try { await uploadDailyJson({ feed: 'reservation', payload: { property: 'BKDS' }, cfg: cfgFor(s.port, { token: '' }) }); }
    catch (e) { threw = e; }
    check('H: daily JSON refuses with no token (no request made)', threw instanceof UploadError && s.record.length === 0);
    s.close();
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed === 0) { console.log('\n✅ DAILY UPLOADER TESTS PASSED'); process.exit(0); }
  console.log(`\n❌ DAILY UPLOADER TESTS FAILED (${failed})`); process.exit(1);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
