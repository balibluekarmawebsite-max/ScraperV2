// totp.js — generate an authenticator-app 2FA code (RFC 6238 TOTP / RFC 4226 HOTP).
//
// VHP's login asks for a 6-digit code from an authenticator app (Google Authenticator /
// Authy) AFTER the username + password + CAPTCHA. That code is just HMAC-SHA1 over the
// current 30-second time step, keyed by a per-account SECRET (the base32 string VHP shows
// when you set up the authenticator, e.g. "JBSW Y3DP EHPK 3PXP"). So the scraper can
// generate the SAME code the phone would, with zero extra dependencies — Node's built-in
// `crypto` is all it needs. The secret lives per-hotel in config/credentials.js (git-ignored,
// never committed), exactly like the password.
//
// Security note: generating the code here means both factors (password + TOTP secret) live
// on the same PC, which lowers 2FA's protection for that account — an accepted trade-off for
// an unattended service login. The secret is treated like the password: local-only, git-
// ignored, never printed in full.
//
// Correct system time matters: TOTP is time-based, so if the PC clock drifts more than ~30s
// the code is rejected. Windows keeps time via NTP by default, so this is normally fine.
const crypto = require('crypto');

// Decode an RFC 4648 base32 secret to bytes. Tolerant: ignores spaces, hyphens and case, and
// does not require '=' padding — authenticator secrets are often shown grouped and lowercased
// (e.g. "jbsw y3dp ehpk 3pxp"). Any character outside the alphabet is skipped.
function base32Decode(input) {
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(input == null ? '' : input).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

// RFC 4226 HOTP for an explicit counter — the building block TOTP uses.
function hotp(key, counter, digits) {
  const buf = Buffer.alloc(8);
  // 64-bit big-endian counter. Realistic time counters fit well under 2^53, so plain
  // arithmetic is exact; the high bytes end up zero.
  let c = counter;
  for (let i = 7; i >= 0; i--) { buf[i] = c & 0xff; c = Math.floor(c / 256); }
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;             // dynamic truncation
  const bin = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return (bin % 10 ** digits).toString().padStart(digits, '0');
}

// Generate a TOTP code for a base32 secret. opts: { digits=6, period=30, now=Date.now() (ms),
// skew } — skew shifts the time step by whole periods (e.g. skew:-1 = the previous code), used
// to probe for small clock drift. Returns a zero-padded string. Throws on an empty/invalid secret.
function totp(secret, opts = {}) {
  const digits = opts.digits || 6;
  const period = opts.period || 30;
  const nowMs = opts.now != null ? opts.now : Date.now();
  const key = base32Decode(secret);
  if (!key.length) throw new Error('TOTP secret is empty or not valid base32');
  const counter = Math.floor(nowMs / 1000 / period) + (opts.skew || 0);
  return hotp(key, counter, digits);
}

module.exports = { totp, hotp, base32Decode };
