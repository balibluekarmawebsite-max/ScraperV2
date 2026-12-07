// Close the persistent VHP windows opened by open.js / run.js.
//
//   node src/close.js            -> close ALL hotels' windows
//   node src/close.js bkubud     -> close just one (or several)
//
// (You can also just click the X on each Chrome window — this is the tidy way to
// close them all at once.)
const hotels = require('../config/hotels');
const { chromium } = require('playwright');
const { cdpAlive, cdpEndpoint } = require('./lib/browser');

const FILTER = process.argv.slice(2);

(async () => {
  const targets = FILTER.length ? hotels.filter((h) => FILTER.includes(h.code)) : hotels;
  if (!targets.length) {
    console.error('No matching hotels for:', FILTER.join(', '));
    process.exit(1);
  }

  for (const hotel of targets) {
    if (!(await cdpAlive(hotel.port))) {
      console.log(`•  ${hotel.code}: no open window on port ${hotel.port}`);
      continue;
    }
    try {
      const browser = await chromium.connectOverCDP(cdpEndpoint(hotel.port));
      const session = await browser.newBrowserCDPSession();
      await session.send('Browser.close').catch(() => {}); // quits the real Chrome
      await browser.close().catch(() => {});
      console.log(`✅ ${hotel.code}: closed (port ${hotel.port})`);
    } catch (e) {
      console.log(`❌ ${hotel.code}: ${e.message}`);
    }
  }
  process.exit(0);
})();
