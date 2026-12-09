// Automatic re-login safety settings.
//
// Auto-login fills VHP's login form and reads the CAPTCHA with the trained model.
// A WRONG CAPTCHA is a failed login, and enough failed logins can LOCK the VHP
// account — so these limits make auto-login un-hammerable. Change them only if you
// understand the lockout risk.
// VHP locks the account after only a FEW failed logins in a row, so the cap below is set
// well under that: maxFailures is the SINGLE control that bounds how many failed logins
// auto-login can ever send (the breaker state in profiles/.captcha_<code>.json is shared
// across every feed and run for a hotel). maxSubmitsPerRun just decides how many of that
// budget may be spent in ONE run — a same-morning retry on a fresh CAPTCHA image — and is
// itself still capped by maxFailures, so raising it can never exceed the total budget.
module.exports = {
  enabled: true, // master switch for automatic re-login (set false to always hand to a human)
  minConfidence: 0.97, // only SUBMIT a CAPTCHA the model read at >= this confidence (0..1)
  cooldownSec: 60, // minimum seconds between submit attempts for one hotel (across runs)
  maxFailures: 2, // HARD lockout guard: auto-disable after this many failed logins in a row,
  //                  until a human logs in. Kept well under VHP's lockout threshold.
  maxSubmitsPerRun: 2, // at most this many submits in a single run (fresh CAPTCHA each);
  //                      still bounded by maxFailures, so total exposure stays <= maxFailures.
  solveTries: 6, // how many times to read+refresh the CAPTCHA looking for a confident read
};
