// A tiny file lock so the keep-alive refresher and a report run don't fight over
// the windows. run.js holds the lock while it works; keepalive.js skips its refresh
// cycle whenever the lock is held. The lock carries a timestamp, so if a run crashes
// without releasing it, the keep-alive treats it as stale after STALE_MS and resumes.
const fs = require('fs');
const path = require('path');
const { PROFILES_DIR } = require('./browser');

const LOCK_FILE = path.join(PROFILES_DIR, '.run.lock'); // under profiles/ -> git-ignored
const STALE_MS = 15 * 60 * 1000; // a lock older than this is treated as abandoned

function acquireRunLock() {
  try {
    fs.mkdirSync(PROFILES_DIR, { recursive: true });
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  } catch (_) { /* best effort — a missing lock just means keepalive may refresh */ }
}

// Re-stamp the lock during a long run so it doesn't look stale mid-way.
function touchRunLock() {
  acquireRunLock();
}

function releaseRunLock() {
  try { fs.unlinkSync(LOCK_FILE); } catch (_) { /* already gone */ }
}

// True if a run is currently holding a fresh lock.
function isRunActive(staleMs = STALE_MS) {
  try {
    const st = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (!st || typeof st.ts !== 'number') return false;
    return Date.now() - st.ts < staleMs;
  } catch (_) {
    return false; // no lock file (or unreadable) -> not active
  }
}

module.exports = { acquireRunLock, touchRunLock, releaseRunLock, isRunActive, LOCK_FILE };
