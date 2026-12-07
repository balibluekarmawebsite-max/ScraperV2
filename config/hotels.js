// The hotels to scrape. Each has its OWN login (username/password),
// so each gets its own saved browser session under profiles/<code>.
//
// `port` is the Chrome DevTools port that hotel's PERSISTENT window listens on,
// so a run can re-attach to an already-open, already-logged-in window instead of
// opening a fresh one (which would force a new login every time). One port per
// hotel — they must be different. (Mirrors the production scraper's 9222/9223/9224.)
//
// To add or remove a hotel, just edit this list (give any new hotel its own port).
module.exports = [
  { code: 'bkubud', name: 'Bali Blue Karma - Ubud', port: 9222 },
  { code: 'bkseminyak', name: 'Bali Blue Karma - Seminyak', port: 9223 },
  { code: 'bkvillage', name: 'Bali Blue Karma - Village', port: 9224 },
];
