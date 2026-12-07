// Safety test for the auto-login circuit breaker. This is the logic that prevents
// a misread CAPTCHA from hammering VHP and locking the account — so it must hold.
const assert = require('assert');
const fs = require('fs');
const al = require('../src/lib/autologin');
const AL = require('../config/autologin');

const CODE = 'zzz_breaker_test';
const p = al.statePath(CODE);
const clean = () => { try { fs.unlinkSync(p); } catch (_) {} };

console.log('Running circuit-breaker safety tests...');
clean();

// 1. Fresh (no state file) -> not blocked (assuming enabled).
assert.ok(AL.enabled, 'test assumes autologin.enabled=true');
assert.strictEqual(al.captchaBlocked(CODE), null, 'fresh state should not be blocked');

// 2. One failure -> immediately in cooldown.
const r1 = al.recordFailure(CODE);
assert.ok(r1.persisted, 'failure state should persist');
assert.strictEqual(r1.st.failures, 1, 'failure count = 1');
assert.ok(/cooldown/i.test(al.captchaBlocked(CODE) || ''), 'should be in cooldown right after a failure');

// 3. After cooldown elapses (simulate by backdating last_attempt) -> not blocked,
//    as long as we are still under maxFailures.
if (AL.maxFailures > 1) {
  const st = JSON.parse(fs.readFileSync(p, 'utf8'));
  st.last_attempt = Math.floor(Date.now() / 1000) - (AL.cooldownSec + 5);
  fs.writeFileSync(p, JSON.stringify(st));
  assert.strictEqual(al.captchaBlocked(CODE), null, 'should not be blocked once cooldown elapsed');
}

// 4. Reach maxFailures -> breaker trips (disabled), and STAYS blocked even after
//    cooldown elapses.
clean();
let last;
for (let i = 0; i < AL.maxFailures; i++) last = al.recordFailure(CODE);
assert.strictEqual(last.st.disabled, true, `breaker should disable at ${AL.maxFailures} failures`);
{
  const st = JSON.parse(fs.readFileSync(p, 'utf8'));
  st.last_attempt = Math.floor(Date.now() / 1000) - (AL.cooldownSec + 5);
  fs.writeFileSync(p, JSON.stringify(st));
}
assert.ok(/OFF after/i.test(al.captchaBlocked(CODE) || ''), 'disabled breaker stays blocked past cooldown');

// 5. resetBreaker (what a confirmed human/auto login does) re-arms it.
al.resetBreaker(CODE);
assert.strictEqual(al.captchaBlocked(CODE), null, 'reset should re-arm auto-login');

// 6. A corrupt state file FAILS SAFE (blocks), never silently re-enables.
fs.writeFileSync(p, '{ this is not valid json ');
assert.strictEqual(al.readState(CODE), null, 'corrupt file -> null state');
assert.ok(/unreadable|corrupt/i.test(al.captchaBlocked(CODE) || ''), 'corrupt state must block auto-login');

clean();
console.log('✅ CIRCUIT-BREAKER SAFETY TESTS PASSED');
