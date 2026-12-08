// Dashboard upload config — TEMPLATE.
//
//   copy config\dashboard.example.js  config\dashboard.js
//
// config/dashboard.js is git-ignored (it holds your API token) — it never leaves your PC.
module.exports = {
  // The dashboard import endpoint (same as the production Python scraper).
  url: 'https://dashboard.bluekarmasecrets.com/api/import',

  // Bearer token for the dashboard API. Three ways to provide it (first one wins):
  //   1. paste it here as `token`;
  //   2. leave token '' and set the IMPORT_API_TOKEN environment variable;
  //   3. leave token '' and point `tokenFile` at a file that holds it (one line) —
  //      e.g. reuse the Python scraper's token:  tokenFile: 'C:\\vhp-scraper\\import_token.txt'
  token: '',
  // tokenFile: 'C:\\vhp-scraper\\import_token.txt',

  timeout: 180000, // ms (per request)
  retryBackoffs: [2000, 4000, 8000, 16000], // ms; retried only on network / 429 / 5xx
};
