// captchaCnn.js — read VHP's 6-digit login CAPTCHA with the trained CNN.
//
// A straight port of the production Python model (vhpscraperdata/captcha_cnn.py).
// Same architecture, same weights (exported to src/model/captcha_cnn.bin, a plain
// float32 blob + captcha_cnn.json manifest), so no numpy / torch / onnx is needed —
// just arithmetic over typed arrays.
//
// predict() returns { digits, confidence }. confidence = the lowest per-digit
// softmax max-probability. The caller submits ONLY when confidence is high and
// otherwise refreshes the CAPTCHA (no login attempt), so a wrong submit — which
// could count toward an account lockout — is rare. Missing/corrupt model -> a null
// read, and the caller hands off to a human.
const fs = require('fs');
const path = require('path');

const MODEL_DIR = path.join(__dirname, '..', 'model');
const BIN = path.join(MODEL_DIR, 'captcha_cnn.bin');
const MAN = path.join(MODEL_DIR, 'captcha_cnn.json');
const W_IMG = 150;
const H_IMG = 40; // input is 40x150 (H x W), R channel, min-max normalized

let P = null;
let TRIED = false;

function load() {
  if (TRIED) return P;
  TRIED = true;
  try {
    const man = JSON.parse(fs.readFileSync(MAN, 'utf8'));
    const buf = fs.readFileSync(BIN);
    // Copy into a fresh (4-byte-aligned) ArrayBuffer so Float32Array views are valid.
    const ab = new ArrayBuffer(buf.length);
    new Uint8Array(ab).set(buf);
    const all = new Float32Array(ab);
    const w = {};
    for (const k of man.order) {
      w[k] = all.subarray(man.offsets[k], man.offsets[k] + man.lengths[k]);
    }
    P = w;
  } catch (_) {
    P = null;
  }
  return P;
}

function available() {
  return load() !== null;
}

// 3x3 'same' conv (pad 1) with ReLU fused in. x:(C,H,W) flat c-major; Wm:(O,C,3,3)
// flat; b:(O,). Returns (O,H,W) flat. The image is tiny, so a direct loop is fine.
function convReLU(x, C, H, W, Wm, b, O) {
  const out = new Float32Array(O * H * W);
  const HW = H * W;
  for (let o = 0; o < O; o++) {
    const bo = b[o];
    const woBase = o * C * 9;
    const oHW = o * HW;
    for (let i = 0; i < H; i++) {
      for (let j = 0; j < W; j++) {
        let s = bo;
        for (let c = 0; c < C; c++) {
          const xcBase = c * HW;
          const wcBase = woBase + c * 9;
          for (let ki = 0; ki < 3; ki++) {
            const ii = i + ki - 1;
            if (ii < 0 || ii >= H) continue;
            const xrow = xcBase + ii * W;
            const wrow = wcBase + ki * 3;
            for (let kj = 0; kj < 3; kj++) {
              const jj = j + kj - 1;
              if (jj < 0 || jj >= W) continue;
              s += x[xrow + jj] * Wm[wrow + kj];
            }
          }
        }
        out[oHW + i * W + j] = s < 0 ? 0 : s; // ReLU
      }
    }
  }
  return out;
}

// 2x2 max-pool, truncating odd dimensions (matches numpy x[:, :H2*2, :W2*2]).
function pool2(x, C, H, W) {
  const H2 = H >> 1;
  const W2 = W >> 1;
  const out = new Float32Array(C * H2 * W2);
  const HW = H * W;
  const oHW = H2 * W2;
  for (let c = 0; c < C; c++) {
    const xb = c * HW;
    const ob = c * oHW;
    for (let i = 0; i < H2; i++) {
      for (let j = 0; j < W2; j++) {
        const r0 = xb + 2 * i * W + 2 * j;
        const r1 = r0 + W;
        let m = x[r0];
        if (x[r0 + 1] > m) m = x[r0 + 1];
        if (x[r1] > m) m = x[r1];
        if (x[r1 + 1] > m) m = x[r1 + 1];
        out[ob + i * W2 + j] = m;
      }
    }
  }
  return out;
}

// Run the conv/FC stack on a normalized (1,40,150) input -> 60 logits (6 digits x 10).
function forwardLogits(x) {
  const w = load();
  if (!w) return null;
  let a = convReLU(x, 1, H_IMG, W_IMG, w.c1W, w.c1b, 32);
  a = pool2(a, 32, 40, 150); // (32,20,75)
  a = convReLU(a, 32, 20, 75, w.c2W, w.c2b, 64);
  a = pool2(a, 64, 20, 75); // (64,10,37)
  a = convReLU(a, 64, 10, 37, w.c3W, w.c3b, 96);
  a = pool2(a, 96, 10, 37); // (96,5,18) -> 8640
  const h = new Float32Array(256);
  for (let o = 0; o < 256; o++) {
    let s = w.f1b[o];
    const base = o * 8640;
    for (let k = 0; k < 8640; k++) s += a[k] * w.f1W[base + k];
    h[o] = s < 0 ? 0 : s;
  }
  const out = new Float32Array(60);
  for (let n = 0; n < 60; n++) {
    let s = w.f2b[n];
    const base = n * 256;
    for (let k = 0; k < 256; k++) s += h[k] * w.f2W[base + k];
    out[n] = s;
  }
  return out;
}

// (digits_str, confidence) from a normalized (1,40,150) Float32Array, or null.
function predictFromInput(x) {
  const logits = forwardLogits(x);
  if (!logits) return { digits: null, confidence: 0 };
  let digits = '';
  let conf = 1;
  for (let d = 0; d < 6; d++) {
    const off = d * 10;
    let mx = -Infinity;
    for (let c = 0; c < 10; c++) if (logits[off + c] > mx) mx = logits[off + c];
    let sum = 0;
    let best = 0;
    let bestv = -Infinity;
    for (let c = 0; c < 10; c++) {
      const v = logits[off + c];
      sum += Math.exp(v - mx);
      if (v > bestv) { bestv = v; best = c; }
    }
    const p = Math.exp(bestv - mx) / sum;
    digits += String(best);
    if (p < conf) conf = p;
  }
  return { digits, confidence: conf };
}

// (digits_str, confidence) from a raw R-channel array (length 6000, values 0..255,
// in row-major H x W order) — applies the same min-max normalization as training.
function predict(rRaw) {
  if (!load()) return { digits: null, confidence: 0 };
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < 6000; i++) {
    const v = rRaw[i];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  const x = new Float32Array(6000);
  const denom = mx - mn + 1e-6;
  for (let i = 0; i < 6000; i++) x[i] = (rRaw[i] - mn) / denom;
  return predictFromInput(x);
}

module.exports = { available, predict, predictFromInput, forwardLogits, W_IMG, H_IMG };
