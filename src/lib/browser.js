// Shared browser helpers. Each hotel uses its own persistent profile,
// so its login session (cookies) survives between runs.
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..', '..');
const PROFILES_DIR = path.join(ROOT, 'profiles');
const OUTPUT_DIR = path.join(ROOT, 'output');

function profileDir(hotelCode) {
  return path.join(PROFILES_DIR, hotelCode);
}

// headless defaults to false so you can solve CAPTCHA + 2FA at login time.
async function launch(hotelCode, { headless = false } = {}) {
  fs.mkdirSync(profileDir(hotelCode), { recursive: true });
  const context = await chromium.launchPersistentContext(profileDir(hotelCode), {
    headless,
    acceptDownloads: false,
    // A roomy window keeps VHP's left filter panel (month picker, Segment Code,
    // checkboxes) and the SEARCH button on-screen, so filter clicks land.
    viewport: { width: 1600, height: 900 },
    args: ['--window-size=1600,980'],
  });
  const page = context.pages()[0] || (await context.newPage());
  return { context, page };
}

module.exports = { launch, profileDir, PROFILES_DIR, OUTPUT_DIR, ROOT };
