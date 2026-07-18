const { cloneCurrentSimulator } = require('../lib/clone');

async function cloneCommand({ name, quiet = false }) {
  await cloneCurrentSimulator({ name, quiet });
}

module.exports = {
  cloneCommand,
};
