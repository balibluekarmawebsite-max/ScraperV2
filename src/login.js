// One-time manual login for a hotel. Opens VHP, you solve
// username/password + CAPTCHA + 2FA, then the session is saved.
//
//   node src/login.js bkubud
//
const hotels = require('../config/hotels');
const { launch, profileDir } = require('./lib/browser');
const { waitForEnter } = require('./lib/prompt');

const loginUrl = (code) => `https://e1-vhp.com/login?hotelcode=${code}`;

(async () => {
  const code = process.argv[2];
  if (!code) {
    console.error('Usage: node src/login.js <hotelcode>');
    console.error('  e.g. node src/login.js bkubud');
    console.error('  hotels:', hotels.map((h) => h.code).join(', '));
    process.exit(1);
  }
  if (!hotels.find((h) => h.code === code)) {
    console.warn(`Note: "${code}" is not listed in config/hotels.js — continuing anyway.`);
  }

  const { context, page } = await launch(code);
  await page.goto(loginUrl(code), { waitUntil: 'domcontentloaded' });

  console.log('\n==================================================');
  console.log(`  LOG IN for hotel: ${code}`);
  console.log('    1. Enter username + password');
  console.log('    2. Solve the CAPTCHA');
  console.log('    3. Enter the 2FA code');
  console.log('  When you reach the dashboard, come back here');
  console.log('  and press ENTER.');
  console.log('==================================================\n');
  await waitForEnter();

  console.log(`\n✅ Session saved for ${code}`);
  console.log(`   (${profileDir(code)})`);
  console.log('   Future runs reuse this login until it expires.\n');

  await context.close();
  process.exit(0);
})();
