// totp-check.js — print the CURRENT authenticator code for a hotel so you can confirm the
// `totpSecret` in config/credentials.js matches your phone's app BEFORE auto-login relies on
// it. SAFE: it only reads the local secret and prints a 6-digit code — no browser, no login,
// no network, no lockout risk.
//
//   node src/totp-check.js bkvillage     -> one hotel
//   node src/totp-check.js               -> every hotel that has a totpSecret
//
// Run it, then open your authenticator app: the codes should match (and keep matching as the
// 30-second window rolls over). If they do, the secret is correct and auto-login can pass 2FA.
const path = require('path');
const hotels = require('../config/hotels');
const { totp } = require('./lib/totp');

let all = null;
try { all = require(path.join(__dirname, '..', 'config', 'credentials.js')); } // eslint-disable-line global-require
catch (_) { all = null; }
if (!all) {
  console.error('no config/credentials.js — copy config\\credentials.example.js to config\\credentials.js and fill it in');
  process.exit(1);
}

const only = process.argv[2];
const targets = hotels.filter((h) => !only || h.code === only);
if (only && !targets.length) { console.error('unknown hotel:', only); process.exit(1); }

const secretOf = (c) => c && (c.totpSecret || c.totp || c.otpSecret);
const remaining = 30 - (Math.floor(Date.now() / 1000) % 30);
console.log(`\n  authenticator codes (this one valid ${remaining}s more) — compare to your phone app:\n`);

let any = false;
for (const h of targets) {
  const secret = secretOf(all[h.code]);
  if (!secret) { console.log(`   ${h.code.padEnd(12)}  (no totpSecret set in credentials.js)`); continue; }
  try { console.log(`   ${h.code.padEnd(12)}  ${totp(secret)}`); any = true; }
  catch (e) { console.log(`   ${h.code.padEnd(12)}  ERROR: ${e.message}`); }
}
console.log(any
  ? '\n  If these match your authenticator app, the secret is correct and ready for auto-login.\n'
  : '\n  Add a totpSecret to config/credentials.js first (see config\\credentials.example.js).\n');
process.exit(0);
