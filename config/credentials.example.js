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
module.exports = {
  bkubud: { username: 'YOUR_VHP_USERNAME', password: 'YOUR_VHP_PASSWORD' },
  bkseminyak: { username: 'YOUR_VHP_USERNAME', password: 'YOUR_VHP_PASSWORD' },
  bkvillage: { username: 'YOUR_VHP_USERNAME', password: 'YOUR_VHP_PASSWORD' },
};
