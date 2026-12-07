// Automatic re-login safety settings.
//
// Auto-login fills VHP's login form and reads the CAPTCHA with the trained model.
// A WRONG CAPTCHA is a failed login, and enough failed logins can LOCK the VHP
// account — so these limits make auto-login un-hammerable. Change them only if you
// understand the lockout risk.
module.exports = {
  enabled: true, // master switch for automatic re-login (set false to always hand to a human)
  minConfidence: 0.97, // only SUBMIT a CAPTCHA the model read at >= this confidence (0..1)
  cooldownSec: 60, // minimum seconds between submit attempts for one hotel
  maxFailures: 3, // auto-disable auto-login for a hotel after this many failed logins in a row
  solveTries: 6, // how many times to read+refresh the CAPTCHA looking for a confident read
};
