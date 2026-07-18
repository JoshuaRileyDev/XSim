const { deleteDeviceDirectory, deleteSimulator, teardownMatchingSimulators } = require('../lib/simctl');

async function teardownCommand({ uuid }) {
  if (!uuid) {
    return teardownMatchingSimulators();
  }

  await deleteSimulator(uuid);
  await deleteDeviceDirectory(uuid);
}

module.exports = {
  teardownCommand,
};
