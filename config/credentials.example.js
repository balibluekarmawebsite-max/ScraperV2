// VHP login credentials for automatic re-login.
//
// SETUP: copy this file to `credentials.js` in this same folder and fill in your
// real logins. `credentials.js` is git-ignored and NEVER committed — it stays only
// on your PC.
//
//   copy config\credentials.example.js config\credentials.js   (Windows)
//
// Store each username EXACTLY as you type it into the VHP login form (if VHP shows a
// separate "@hotelcode" box, put only the username part here).
//
// 2FA (authenticator app): if VHP asks for a 6-digit code from Google Authenticator / Authy
// AFTER the password + CAPTCHA, add that account's `totpSecret` — the base32 string VHP shows
// when you set up the authenticator ("can't scan the QR? enter this code instead"), e.g.
// 'JBSWY3DPEHPK3PXP'. Spaces and upper/lowercase don't matter. The scraper then generates the
// SAME code your phone shows, so auto-login can pass 2FA on its own. Leave it '' (or omit it)
// for an account with no 2FA. It is a SECRET like the password — this file is git-ignored and
// never leaves your PC. Verify it matches your phone with:  node src/totp-check.js <hotelcode>
module.exports = {
  bkubud: { username: 'YOUR_VHP_USERNAME', password: 'YOUR_VHP_PASSWORD', totpSecret: '' },
  bkseminyak: { username: 'YOUR_VHP_USERNAME', password: 'YOUR_VHP_PASSWORD', totpSecret: '' },
  bkvillage: { username: 'YOUR_VHP_USERNAME', password: 'YOUR_VHP_PASSWORD', totpSecret: '' },
};
