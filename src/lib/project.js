const fs = require('fs/promises');
const { execFile } = require('child_process');
const path = require('path');
const { promisify } = require('util');
const { pathExists } = require('./fs');

const execFileAsync = promisify(execFile);
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'DerivedData', 'build', 'dist']);

function isProjectBundle(name) {
  return name.endsWith('.xcodeproj') || name.endsWith('.xcworkspace');
}

async function findDirectProjectBundle(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const bundles = entries
    .filter((entry) => entry.isDirectory() && isProjectBundle(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => {
      const leftWorkspace = left.endsWith('.xcworkspace');
      const rightWorkspace = right.endsWith('.xcworkspace');
      if (leftWorkspace !== rightWorkspace) {
        return leftWorkspace ? -1 : 1;
      }
      return left.localeCompare(right);
    });

  if (bundles.length === 0) {
    return null;
  }

  const selected = bundles[0];
  return {
    kind: selected.endsWith('.xcworkspace') ? 'xcworkspace' : 'xcodeproj',
    path: path.join(dir, selected),
    root: dir,
  };
}

async function searchDownward(startDir, maxDepth = 8) {
  const queue = [{ dir: startDir, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    const found = await findDirectProjectBundle(current.dir);
    if (found) {
      return found;
    }

    if (current.depth >= maxDepth) {
      continue;
    }

    const entries = await fs.readdir(current.dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      queue.push({
        dir: path.join(current.dir, entry.name),
        depth: current.depth + 1,
      });
    }
  }

  return null;
}

async function discoverXcodeProject(targetPath) {
  if (!(await pathExists(targetPath))) {
    throw new Error(`Path does not exist: ${targetPath}`);
  }

  const resolved = path.resolve(targetPath);
  const stat = await fs.stat(resolved);
  const startDir = stat.isDirectory() ? resolved : path.dirname(resolved);

  let current = startDir;
  while (true) {
    const found = await findDirectProjectBundle(current);
    if (found) {
      return found;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  const downward = await searchDownward(startDir);
  if (downward) {
    return downward;
  }

  throw new Error(`Could not find an Xcode project or workspace starting from ${targetPath}`);
}

function normalizeSchemeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function selectDefaultScheme(bundleName, schemes) {
  if (!schemes || schemes.length === 0) {
    return '';
  }

  if (schemes.length === 1) {
    return schemes[0];
  }

  const normalizedBundle = normalizeSchemeName(bundleName);
  const exact = schemes.find((scheme) => normalizeSchemeName(scheme) === normalizedBundle);
  if (exact) {
    return exact;
  }

  const containsBundle = schemes.find((scheme) => normalizeSchemeName(scheme).includes(normalizedBundle));
  if (containsBundle) {
    return containsBundle;
  }

  return [...schemes].sort((left, right) => left.localeCompare(right))[0];
}

async function listSchemesForProject(bundlePath, kind) {
  const flag = kind === 'xcworkspace' ? '-workspace' : '-project';
  const output = await execFileAsync('xcodebuild', ['-list', '-json', flag, bundlePath], {
    maxBuffer: 20 * 1024 * 1024,
  });
  const parsed = JSON.parse(output.stdout);
  const container = parsed.workspace || parsed.project;
  const schemes = Array.isArray(container?.schemes) ? container.schemes : [];
  return schemes.filter(Boolean);
}

async function discoverProjectDetails(targetPath) {
  const project = await discoverXcodeProject(targetPath);
  const bundleName = path.basename(project.path, path.extname(project.path));
  const schemes = await listSchemesForProject(project.path, project.kind);
  const scheme = selectDefaultScheme(bundleName, schemes);

  if (!scheme) {
    throw new Error(`No schemes were found for ${project.path}`);
  }

  return {
    ...project,
    scheme,
    schemes,
  };
}

module.exports = {
  discoverXcodeProject,
  discoverProjectDetails,
};
