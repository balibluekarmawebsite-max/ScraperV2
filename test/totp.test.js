// Unit test for src/lib/totp — authenticator-app (TOTP) code generation. Verified against
// the OFFICIAL RFC 6238 Appendix B test vectors (SHA-1, secret ASCII "12345678901234567890"),
// so a correct implementation is proven by the spec itself, not by self-consistency. Pure and
// deterministic (every case pins an explicit `now`), so it needs no network or clock. Part of
// `npm test`.
const { totp, base32Decode } = require('../src/lib/totp');

let failed = 0;
const eq = (name, got, want) => {
  const ok = got === want;
  console.log((ok ? '  ok: ' : '  FAIL: ') + name + (ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));
  if (!ok) failed++;
};

// The RFC 6238 seed is the ASCII "12345678901234567890" (20 bytes). In base32 that is
// "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" — check the decoder reproduces the exact ASCII bytes.
const SEED_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
eq('base32Decode -> RFC seed bytes', base32Decode(SEED_B32).toString('latin1'), '12345678901234567890');

// RFC 6238 Appendix B (SHA-1). The table lists 8-digit TOTP; a 6-digit authenticator code is
// its last 6 digits. `now` is milliseconds (= the table's seconds * 1000).
const VECTORS = [
  { sec: 59, eight: '94287082' },
  { sec: 1111111109, eight: '07081804' },
  { sec: 1111111111, eight: '14050471' },
  { sec: 1234567890, eight: '89005924' },
  { sec: 2000000000, eight: '69279037' },
  { sec: 20000000000, eight: '65353130' },
];
for (const v of VECTORS) {
  eq(`TOTP-8 @ ${v.sec}s`, totp(SEED_B32, { now: v.sec * 1000, digits: 8 }), v.eight);
  eq(`TOTP-6 @ ${v.sec}s`, totp(SEED_B32, { now: v.sec * 1000, digits: 6 }), v.eight.slice(-6));
}

// The secret as an authenticator app shows it — grouped, spaced, lowercase — must give the
// SAME code as the clean form (users paste it however VHP displays it).
{
  const t = 1234567890 * 1000;
  const clean = totp(SEED_B32, { now: t });
  eq('spaced + lowercased secret == clean', totp('gezd gnbv gy3t qojq gezd gnbv gy3t qojq', { now: t }), clean);
  eq('hyphenated secret == clean', totp('GEZD-GNBV-GY3T-QOJQ-GEZD-GNBV-GY3T-QOJQ', { now: t }), clean);
}

// skew shifts whole 30s steps — skew:-1 is the previous window's code (used to tolerate a
// little clock drift when probing). At a step boundary, now and now-30s differ by one step.
{
  const t = 1111111111 * 1000; // step = floor(1111111111/30) = 37037037
  eq('skew 0 == plain', totp(SEED_B32, { now: t, skew: 0 }), totp(SEED_B32, { now: t }));
  eq('skew -1 == 30s earlier', totp(SEED_B32, { now: t, skew: -1 }), totp(SEED_B32, { now: t - 30000 }));
}

// an empty / unusable secret must throw, so a misconfigured hotel fails loudly, not silently
// with a bogus "000000".
{
  let threw = false;
  try { totp(''); } catch (_) { threw = true; }
  eq('empty secret throws', threw, true);
}

if (failed === 0) {
  console.log('\n✅ TOTP TESTS PASSED');
  process.exit(0);
}
console.log(`\n❌ TOTP TESTS FAILED (${failed})`);
process.exit(1);
