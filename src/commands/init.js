const path = require('path');
const { ensureAxeInstalled } = require('../lib/axe');
const { discoverProjectDetails } = require('../lib/project');
const { ensureProfileFolders, profileDirFor, writeProfileConfig } = require('../lib/config');

function titleCase(value) {
  return String(value)
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

async function initCommand({ targetPath, name, force }) {
  await ensureAxeInstalled();
  const project = await discoverProjectDetails(targetPath);
  const projectRoot = project.root;
  const profileDir = profileDirFor(projectRoot, name);
  const configPath = path.join(profileDir, 'config.yml');

  if (!force) {
    const exists = await require('fs/promises').access(configPath).then(() => true).catch(() => false);
    if (exists) {
      throw new Error(`Profile already exists: ${profileDir}`);
    }
  }

  await ensureProfileFolders(profileDir);
  await writeProfileConfig(profileDir, {
    name,
    project: {
      path: project.path,
      kind: project.kind,
      root: project.root,
      scheme: project.scheme,
    },
    simulator: {
      displayName: `XSIM ${titleCase(name)}`,
      device: 'latest',
      runtime: 'latest',
    },
  });

  process.stdout.write(`${profileDir}\n`);
}

module.exports = {
  initCommand,
};
