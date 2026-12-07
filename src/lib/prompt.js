// Wait for the user to press ENTER in the terminal.
function waitForEnter(message) {
  if (message) console.log(message);
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('data', () => resolve());
  });
}

module.exports = { waitForEnter };
