const fs = require('fs/promises');
const path = require('path');

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function toPosix(targetPath) {
  return targetPath.split(path.sep).join('/');
}

async function ensureDir(targetPath) {
  await fs.mkdir(targetPath, { recursive: true });
}

async function readJsonFile(targetPath) {
  const contents = await fs.readFile(targetPath, 'utf8');
  return JSON.parse(contents);
}

async function writeTextFile(targetPath, contents) {
  await ensureDir(path.dirname(targetPath));
  await fs.writeFile(targetPath, contents, 'utf8');
}

async function copyTree(source, destination) {
  await ensureDir(path.dirname(destination));
  await fs.cp(source, destination, { recursive: true, force: true });
}

async function removePath(targetPath) {
  await fs.rm(targetPath, { recursive: true, force: true });
}

module.exports = {
  copyTree,
  ensureDir,
  pathExists,
  readJsonFile,
  removePath,
  toPosix,
  writeTextFile,
};
