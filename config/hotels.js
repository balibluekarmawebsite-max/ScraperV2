// The hotels to scrape. Each has its OWN login (username/password),
// so each gets its own saved browser session under profiles/<code>.
//
// `port` is the Chrome DevTools port that hotel's PERSISTENT window listens on,
// so a run can re-attach to an already-open, already-logged-in window instead of
// opening a fresh one (which would force a new login every time). One port per
// hotel — they must be different. (Mirrors the production scraper's 9222/9223/9224.)
//
// `property` is the code the Sales Dashboard expects for this hotel in the upload
// (POST /api/import, field `property`), matching the production scraper's BKDS/BKDU/BKV:
//   bkubud (Ubud) -> BKDU, bkseminyak (Seminyak) -> BKDS, bkvillage (Village) -> BKV.
//
// To add or remove a hotel, just edit this list (give any new hotel its own port).
module.exports = [
  { code: 'bkubud', name: 'Bali Blue Karma - Ubud', port: 9222, property: 'BKDU' },
  { code: 'bkseminyak', name: 'Bali Blue Karma - Seminyak', port: 9223, property: 'BKDS' },
  { code: 'bkvillage', name: 'Bali Blue Karma - Village', port: 9224, property: 'BKV' },
];
