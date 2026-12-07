// Parity test: the Node CNN must reproduce the Python model's output.
// cnn_ref.json was generated from vhpscraperdata/captcha_cnn.py on the real weights.
const assert = require('assert');
const cnn = require('../src/lib/captchaCnn');
const ref = require('./cnn_ref.json');

console.log('Running CNN parity tests (Node vs Python)...');
assert.ok(cnn.available(), 'model failed to load (src/model/captcha_cnn.bin missing?)');

let maxLogitDiff = 0;
let maxConfDiff = 0;
let digitsMismatch = 0;

for (let i = 0; i < ref.length; i++) {
  const c = ref[i];
  const x = Float32Array.from(c.input);
  const logits = cnn.forwardLogits(x);
  for (let k = 0; k < 60; k++) {
    maxLogitDiff = Math.max(maxLogitDiff, Math.abs(logits[k] - c.logits[k]));
  }
  const { digits, confidence } = cnn.predictFromInput(x);
  if (digits !== c.digits) {
    digitsMismatch++;
    console.log(`  case ${i}: digits JS=${digits} PY=${c.digits}`);
  }
  maxConfDiff = Math.max(maxConfDiff, Math.abs(confidence - c.conf));
}

console.log(`  cases: ${ref.length}`);
console.log(`  max |logit diff|: ${maxLogitDiff.toExponential(3)}`);
console.log(`  max |conf diff| : ${maxConfDiff.toExponential(3)}`);
console.log(`  digit mismatches: ${digitsMismatch}/${ref.length}`);

// Logits are the real correctness measure (float32-vs-float64 accumulation over
// ~200M ops gives a tiny numerical gap). Digits must match on all cases.
assert.ok(maxLogitDiff < 1e-1, `logit diff too large: ${maxLogitDiff}`);
assert.ok(maxConfDiff < 1e-2, `conf diff too large: ${maxConfDiff}`);
assert.strictEqual(digitsMismatch, 0, 'digits must match the Python model on every case');

console.log('\n✅ CNN PARITY PASSED — Node reproduces the Python model.');
