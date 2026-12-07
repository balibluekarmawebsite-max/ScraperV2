// Open a persistent VHP Chrome window per hotel, then log in ONCE in each.
//
//   node src/open.js                 -> open ALL hotels' windows
//   node src/open.js bkubud          -> open just one (or several: bkubud bkvillage)
//
// Each window has its OWN profile + a DevTools port and is launched DETACHED, so it
// stays open after this script exits. Log in in each window (password + CAPTCHA +
// 2FA). Later `node src/run.js ...` re-attaches to these same windows, so you don't
// log in again. Close them with `node src/close.js` when you're done.
const hotels = require('../config/hotels');
const { spawnDetached, cdpAlive } = require('./lib/browser');

const FILTER = process.argv.slice(2);

(async () => {
  const targets = FILTER.length ? hotels.filter((h) => FILTER.includes(h.code)) : hotels;
  if (!targets.length) {
    console.error('No matching hotels for:', FILTER.join(', '));
    process.exit(1);
  }

  for (const hotel of targets) {
    const url = `https://e1-vhp.com/login?hotelcode=${hotel.code}`;
    try {
      if (await cdpAlive(hotel.port)) {
        console.log(`•  ${hotel.code}: already open on port ${hotel.port} — leaving it as is`);
        continue;
      }
      await spawnDetached(hotel, url, { index: hotels.indexOf(hotel) });
      console.log(`✅ ${hotel.code}: opened on port ${hotel.port} — log in now (password + CAPTCHA + 2FA)`);
    } catch (e) {
      console.log(`❌ ${hotel.code}: ${e.message}`);
    }
  }

  console.log('\nThese windows stay open after this script exits.');
  console.log('Log in to each, then run:  node src/run.js yearly-forecast');
  process.exit(0);
})();
