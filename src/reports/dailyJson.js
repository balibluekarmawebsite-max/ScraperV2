// Pure aggregation + payload builders for the derived daily JSON feeds
// (reservation, departure) — the feeds that are NOT a raw CSV upload.
//
//   POST /api/daily/reservation   {property, [snapshotDate], pickups[], arrivals[]}
//   POST /api/daily/departure     {property, [snapshotDate], departures[]}
//
// This is a faithful port of the production Python scraper's daily_json.py. It is
// PURE (no Playwright, no network): it takes already-read rows (dict objects, keyed
// by whatever field names the caller passes — JSON keys from an intercepted VHP
// response, or CSV header names) and turns them into the small aggregated shapes the
// dashboard wants. The scraping/posting lives in src/run.js + src/lib/uploader.js;
// the exact field keys per VHP page are pinned in config/reports.js. Unit-tested in
// test/reservationDaily.test.js (ports test_daily_json.py), so any change here is
// checked against the same cases the Python used.
//
//   pickups    : bookings ENTERED yesterday, grouped by agent ->
//                [{agent, roomNights, reservations}]
//   arrivals   : DISTINCT rooms ARRIVING on yesterday/today/tomorrow ->
//                [{date, rooms}]   (3 ISO entries, zero-filled)
//   departures : DISTINCT rooms DEPARTING on yesterday/today/tomorrow ->
//                [{date, rooms}]   (3 ISO entries, zero-filled)

// Date formats VHP has been seen to render (JSON cells or exported CSVs). Tried in
// order when normalizing a date cell to ISO 'YYYY-MM-DD' — mirrors _DATE_FORMATS.
// Each entry: a regex and a mapping of its capture groups to [year, month, day].
const _DATE_FORMATS = [
  { re: /^(\d{4})-(\d{1,2})-(\d{1,2})$/, y: 1, m: 2, d: 3 },      // ISO 2026-10-29
  { re: /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/, d: 1, m: 2, yy: 3 },   // 29/10/26  (VHP Date filter)
  { re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, d: 1, m: 2, y: 3 },    // 29/10/2026
  { re: /^(\d{1,2})-(\d{1,2})-(\d{4})$/, d: 1, m: 2, y: 3 },      // 29-10-2026
  { re: /^(\d{1,2})-(\d{1,2})-(\d{2})$/, d: 1, m: 2, yy: 3 },     // 29-10-26
  { re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, m: 1, d: 2, y: 3 },    // 10/29/2026 (US)
  { re: /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/, m: 1, d: 2, yy: 3 },   // 10/29/26  (US)
  { re: /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/, d: 1, mon: 2, y: 3 }, // 29 Oct 2026 / 29 October 2026
  { re: /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/, y: 1, m: 2, d: 3 },    // 2026/10/29
];

const _MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const _pad = (n) => String(n).padStart(2, '0');
const _ymd = (y, m, d) => `${y}-${_pad(m)}-${_pad(d)}`;

// strptime-style calendar validation: reject 31/02, month 13, etc. by round-tripping
// through a real Date (year is always already 4-digit here, so no 2-digit mapping).
function _validYmd(y, m, d) {
  if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return _ymd(y, m, d);
}

// %y pivot (matches Python strptime): 00-68 -> 2000-2068, 69-99 -> 1969-1999.
function _yy(two) {
  const n = parseInt(two, 10);
  return n <= 68 ? 2000 + n : 1900 + n;
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return _ymd(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }
  let s = String(value).trim();
  if (!s) return null;
  // Keep only the date part if a time tags along ("29/10/26 14:30").
  if (s.includes('/') || s.includes('-')) s = s.split(' ')[0];
  for (const fmt of _DATE_FORMATS) {
    const match = fmt.re.exec(s);
    if (!match) continue;
    const y = fmt.y ? parseInt(match[fmt.y], 10) : _yy(match[fmt.yy]);
    let m;
    if (fmt.mon) {
      m = _MONTHS[match[fmt.mon].slice(0, 3).toLowerCase()];
      if (!m) continue; // unknown month name -> try next format
    } else {
      m = parseInt(match[fmt.m], 10);
    }
    const d = parseInt(match[fmt.d], 10);
    const iso = _validYmd(y, m, d);
    if (iso) return iso;
  }
  return null;
}

// Parse a cell to a number (thousands separators, stray spaces, trailing '.00'
// tolerated). Returns `def` on anything unparseable. Uses Number() (not parseFloat)
// so "NIGHT: 12" / "12abc" fail like Python's float() rather than parse to a prefix.
function toNumber(value, def = 0) {
  if (value === null || value === undefined) return def;
  if (typeof value === 'number') return value;
  const s = String(value).trim().replace(/,/g, '').replace(/ /g, '');
  if (!s) return def;
  const n = Number(s);
  return Number.isNaN(n) ? def : n;
}

// The three ISO dates the arrivals/departures feeds report: yesterday, today,
// tomorrow. Computed from LOCAL date components (no UTC drift). `today` is a Date
// (tests pass a fixed one); defaults to now.
function prevTodayTomorrow(today) {
  const base = today || new Date();
  const mk = (delta) => {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta);
    return _ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  };
  return [mk(-1), mk(0), mk(1)];
}

// Collapse whitespace and strip trailing comma(s) from a raw VHP agent name, so
// 'G2 TRAVEL, ' and 'G2 TRAVEL' (and 'BOOKING.COM  ') group as one.
function normalizeAgent(name) {
  const s = String(name === null || name === undefined ? '' : name)
    .split(/\s+/).filter((p) => p.length).join(' ');
  return s.replace(/,+$/, '').trim();
}

const _str = (v) => String(v === null || v === undefined ? '' : v).trim();

// Group booking rows by RAW agent name -> [{agent, roomNights, reservations}].
// If residKey is given, reservations = distinct ids; else = row count.
// Sorted by roomNights desc, then agent asc.
function aggregatePickups(rows, agentKey, nightsKey, residKey = null) {
  const buckets = new Map(); // preserves insertion order
  for (const r of rows) {
    const agent = _str(r[agentKey]);
    let b = buckets.get(agent);
    if (!b) { b = { roomNights: 0, resids: new Set(), rows: 0 }; buckets.set(agent, b); }
    b.roomNights += toNumber(r[nightsKey], 0);
    b.rows += 1;
    if (residKey) { const rid = _str(r[residKey]); if (rid) b.resids.add(rid); }
  }
  const out = [];
  for (const [agent, b] of buckets) {
    out.push({ agent, roomNights: b.roomNights, reservations: residKey ? b.resids.size : b.rows });
  }
  return _sortByNightsThenAgent(out);
}

// Rooms per date -> [{date, rooms}] for exactly `dates` (in order, zero-filled).
// roomsKey given: sum that column (default 1 when missing); else count rows.
function countRoomsByDate(rows, dateKey, dates, roomsKey = null) {
  const totals = {};
  for (const d of dates) totals[d] = 0;
  for (const r of rows) {
    const iso = toIso(r[dateKey]);
    if (iso != null && Object.prototype.hasOwnProperty.call(totals, iso)) {
      totals[iso] += roomsKey ? toNumber(r[roomsKey], 1) : 1;
    }
  }
  return dates.map((d) => ({ date: d, rooms: totals[d] }));
}

// Rooms per date counting DISTINCT room numbers (VHP repeats a room once per guest).
function distinctRoomsByDate(rows, dateKey, roomKey, dates) {
  const sets = {};
  for (const d of dates) sets[d] = new Set();
  for (const r of rows) {
    const iso = toIso(r[dateKey]);
    if (iso != null && Object.prototype.hasOwnProperty.call(sets, iso)) {
      const room = _str(r[roomKey]);
      if (room) sets[iso].add(room);
    }
  }
  return dates.map((d) => ({ date: d, rooms: sets[d].size }));
}

// Collapse VHP's one-row-per-guest listing to one row per (reservation, room),
// keeping the FIRST (main guest) row — so counts aren't multiplied by guest count.
function dedupeReservationRooms(rows, rsvnoKey, roomKey) {
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = _str(r[rsvnoKey]) + '\u0000' + _str(r[roomKey]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

// pickups from the reservation grid -> [{agent, roomNights, reservations}].
// Collapses guest rows first, then groups by NORMALIZED agent.
function aggregatePickupsReservations(rows, agentKey, rsvnoKey, roomKey, nightsKey) {
  const deduped = dedupeReservationRooms(rows, rsvnoKey, roomKey);
  const buckets = new Map();
  for (const r of deduped) {
    const agent = normalizeAgent(r[agentKey]);
    let b = buckets.get(agent);
    if (!b) { b = { roomNights: 0, resids: new Set() }; buckets.set(agent, b); }
    b.roomNights += toNumber(r[nightsKey], 0);
    const rid = _str(r[rsvnoKey]); if (rid) b.resids.add(rid);
  }
  const out = [];
  for (const [agent, b] of buckets) {
    out.push({ agent, roomNights: b.roomNights, reservations: b.resids.size });
  }
  return _sortByNightsThenAgent(out);
}

const _normStatus = (s) => String(s === null || s === undefined ? '' : s)
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// pickups from 'Reservation By Creation Date' -> [{agent, roomNights, reservations}].
//   roomNights   = sum of (Night x Room Quantity)
//   reservations = count of bookings
// Rows whose status matches excludeStatuses (substring, status-normalized) are
// dropped first; residKey de-dups per reservation. Grouped by NORMALIZED agent.
// Options object mirrors the Python kwargs.
function aggregatePickupsByCreation(rows, opts) {
  const { agentKey, nightKey, qtyKey, residKey = null, statusKey = null, excludeStatuses = [] } = opts;
  const excl = (excludeStatuses || []).map(_normStatus).filter((t) => t);
  const excluded = (r) => {
    if (!(statusKey && excl.length)) return false;
    const st = _normStatus(r[statusKey]);
    return excl.some((term) => st.includes(term)); // SUBSTRING match
  };

  const kept = [];
  const seen = new Set();
  for (const r of rows) {
    if (excluded(r)) continue;
    if (residKey) {
      const rid = _str(r[residKey]);
      if (!rid) continue;           // total / malformed row (no reservation number)
      if (seen.has(rid)) continue;  // one row per guest -> count once
      seen.add(rid);
    }
    kept.push(r);
  }

  const buckets = new Map();
  for (const r of kept) {
    const agent = normalizeAgent(r[agentKey]);
    let b = buckets.get(agent);
    if (!b) { b = { roomNights: 0, reservations: 0 }; buckets.set(agent, b); }
    const nights = toNumber(r[nightKey], 0);
    const qty = toNumber(r[qtyKey], 1) || 1;
    b.roomNights += nights * qty;
    b.reservations += 1;
  }
  const out = [];
  for (const [agent, b] of buckets) {
    out.push({ agent, roomNights: b.roomNights, reservations: b.reservations });
  }
  return _sortByNightsThenAgent(out);
}

// roomNights desc, then agent asc — matches Python's key=(-roomNights, agent).
function _sortByNightsThenAgent(out) {
  out.sort((a, b) => (b.roomNights - a.roomNights)
    || (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0));
  return out;
}

// Envelope for a daily feed. snapshotDate is OMITTED unless explicitly given (the
// dashboard defaults an absent snapshotDate to YESTERDAY WITA, which is what we want).
function _envelope(propertyCode, snapshotDate = null) {
  const env = { property: String(propertyCode).toUpperCase() };
  if (snapshotDate) env.snapshotDate = snapshotDate;
  return env;
}

function buildReservationPayload(propertyCode, pickups, arrivals, snapshotDate = null) {
  const body = _envelope(propertyCode, snapshotDate);
  body.pickups = Array.from(pickups || []);
  body.arrivals = Array.from(arrivals || []);
  return body;
}

function buildDeparturePayload(propertyCode, departures, snapshotDate = null) {
  const body = _envelope(propertyCode, snapshotDate);
  body.departures = Array.from(departures || []);
  return body;
}

module.exports = {
  toIso,
  toNumber,
  prevTodayTomorrow,
  normalizeAgent,
  aggregatePickups,
  countRoomsByDate,
  distinctRoomsByDate,
  dedupeReservationRooms,
  aggregatePickupsReservations,
  aggregatePickupsByCreation,
  buildReservationPayload,
  buildDeparturePayload,
};
