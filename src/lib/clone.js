const fs = require('fs/promises');
const path = require('path');
const readline = require('readline');
const { execFile } = require('child_process');
const { promisify } = require('util');
const YAML = require('yaml');
const { copyTree, ensureDir, pathExists } = require('./fs');
const { DEFAULT_CONFIG, ensureProfileFolders, writeProfileConfig } = require('./config');
const { runXcrun } = require('./simctl');

const execFileAsync = promisify(execFile);

function supportsColor() {
  return Boolean(process.stderr.isTTY) && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return '';
  }

  if (ms < 1000) {
    return `${Math.max(1, Math.round(ms))}ms`;
  }

  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(totalSeconds < 10 ? 1 : 0)}s`;
  }

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  return `${minutes}m ${seconds}s`;
}

function createStyler(enabled) {
  const wrap = (code) => (text) => (enabled ? `\u001b[${code}m${text}\u001b[0m` : text);
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    green: wrap('32'),
    red: wrap('31'),
    cyan: wrap('36'),
  };
}

function createProgressReporter({ quiet = false, total = 0 } = {}) {
  let stepIndex = 0;
  const startedAt = process.hrtime.bigint();
  const color = createStyler(supportsColor());

  function write(line) {
    if (quiet) {
      return;
    }
    process.stderr.write(`${line}\n`);
  }

  function prefix() {
    if (total <= 0) {
      return '';
    }
    return `${stepIndex}/${total} `;
  }

  function formatLine(symbol, label, elapsedMs, tone = 'green') {
    const duration = elapsedMs !== undefined ? ` ${color.dim(`(${formatDuration(elapsedMs)})`)}` : '';
    const glyph = tone === 'red' ? color.red(symbol) : tone === 'cyan' ? color.cyan(symbol) : color.green(symbol);
    return `${glyph} ${label}${duration}`;
  }

  return {
    info(message) {
      write(color.dim(`  ${message}`));
    },
    async section(message, fn) {
      stepIndex += 1;
      const label = `${prefix()}${message}`;
      const startedAtNs = process.hrtime.bigint();
      write(color.cyan(`→ ${label}`));
      try {
        const result = await fn();
        write(formatLine('✓', label, Number(process.hrtime.bigint() - startedAtNs) / 1_000_000, 'green'));
        return result;
      } catch (error) {
        write(formatLine('✗', label, Number(process.hrtime.bigint() - startedAtNs) / 1_000_000, 'red'));
        throw error;
      }
    },
    summary(message) {
      const totalElapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      write(color.bold(`${message} in ${formatDuration(totalElapsedMs)}`));
    },
  };
}

function titleCase(value) {
  return String(value || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function normalizeName(value) {
  return String(value || '')
    .trim()
    .replace(/\s+#([A-Z0-9]{5})$/i, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function stripFileUrl(value) {
  return String(value || '')
    .replace(/^file:\/\//, '')
    .replace(/\/+$/, '');
}

async function readPlistJson(text) {
  const tempDir = await fs.mkdtemp(path.join(require('os').tmpdir(), 'xsim-clone-'));
  const plistPath = path.join(tempDir, 'apps.plist');
  await fs.writeFile(plistPath, text, 'utf8');
  const result = await execFileAsync('plutil', ['-convert', 'json', '-o', '-', plistPath], {
    maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse(result.stdout);
}

async function listBootedSimulators() {
  const output = await runXcrun(['list', 'devices', 'booted', '--json']);
  const parsed = JSON.parse(output);
  return Object.values(parsed.devices || {})
    .flatMap((entries) => (Array.isArray(entries) ? entries : []))
    .filter((device) => device && typeof device === 'object' && String(device.state || '').toLowerCase() === 'booted')
    .sort((left, right) => String(left.name || '').localeCompare(String(right.name || '')));
}

async function listInstalledApps(udid) {
  const plistText = await runXcrun(['listapps', udid]);
  return readPlistJson(plistText);
}

async function listRunningApps(udid) {
  const output = await runXcrun(['spawn', udid, 'launchctl', 'list']);
  const lines = String(output || '').split(/\r?\n/);
  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('PID') || trimmed.startsWith('Status')) {
      continue;
    }

    const match = trimmed.match(/^(\S+)\s+\S+\s+(UIKitApplication:(.+?)\[.+\])$/);
    if (!match) {
      continue;
    }
    entries.push({
      label: match[2],
      bundleId: match[3],
    });
  }
  return entries;
}

function promptChoice(prompt, choices) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const printChoices = choices.map((choice, index) => `${index + 1}. ${choice}`).join('\n');
    rl.setPrompt(`${prompt}\n${printChoices}\n> `);
    rl.prompt();
    rl.on('line', (line) => {
      const raw = line.trim();
      if (!raw) {
        if (choices.length === 1) {
          rl.close();
          resolve(choices[0]);
          return;
        }
        rl.prompt();
        return;
      }

      const index = Number.parseInt(raw, 10);
      if (Number.isInteger(index) && index >= 1 && index <= choices.length) {
        rl.close();
        resolve(choices[index - 1]);
        return;
      }

      if (choices.includes(raw)) {
        rl.close();
        resolve(raw);
        return;
      }

      rl.setPrompt(`Choose a number or label:\n${printChoices}\n> `);
      rl.prompt();
    });
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Error('Clone cancelled'));
    });
  });
}

function promptText(prompt, fallback = '') {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    rl.question(`${prompt}${fallback ? ` [${fallback}]` : ''}\n> `, (answer) => {
      rl.close();
      resolve(answer.trim() || fallback);
    });
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Error('Clone cancelled'));
    });
  });
}

async function findProfileRoot(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, '.xsim');
    if (await pathExists(candidate)) {
      return candidate;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  const fallback = path.join(path.resolve(startDir), '.xsim');
  await ensureDir(fallback);
  return fallback;
}

async function listProfileNames(profileRoot) {
  const entries = await fs.readdir(profileRoot, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

async function readProfileBySimulatorName(profileRoot, simulatorName) {
  const profiles = await listProfileNames(profileRoot);
  const targetName = normalizeName(simulatorName);
  for (const profileName of profiles) {
    const profileDir = path.join(profileRoot, profileName);
    const configPath = path.join(profileDir, 'config.yml');
    if (!(await pathExists(configPath))) {
      continue;
    }
    const contents = await fs.readFile(configPath, 'utf8');
    const config = YAML.parse(contents);
    if (normalizeName(config?.simulator?.displayName) === targetName) {
      return { profileDir, config };
    }
  }
  return null;
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function pickUserApps(apps) {
  const values = Object.entries(apps || {}).map(([bundleId, info]) => ({
    bundleId,
    info,
  }));
  const userApps = values.filter(({ info }) => String(info?.ApplicationType || '').toLowerCase() === 'user');
  return userApps.length > 0 ? userApps : values;
}

function formatAppChoice(bundleId, info) {
  return `${info.CFBundleDisplayName || info.CFBundleName || bundleId} (${bundleId})`;
}

async function captureAppSnapshot({ profileDir, bundleId, appInfo }) {
  const snapshotRoot = path.join(profileDir, 'appData', bundleId);
  await ensureDir(snapshotRoot);
  const dataSource = stripFileUrl(appInfo.DataContainer);
  if (dataSource && await pathExists(dataSource)) {
    await copyTree(dataSource, path.join(snapshotRoot, 'data'));
  }

  const groupContainers = appInfo.GroupContainers && typeof appInfo.GroupContainers === 'object'
    ? Object.entries(appInfo.GroupContainers)
    : [];
  for (const [groupId, groupPath] of groupContainers) {
    const source = stripFileUrl(groupPath);
    if (!source || !(await pathExists(source))) {
      continue;
    }
    await copyTree(source, path.join(snapshotRoot, 'groups', groupId));
  }

  return snapshotRoot;
}

async function maybeCopyAppBundle({ profileDir, bundleId, appInfo }) {
  const bundlePath = stripFileUrl(appInfo.Bundle || appInfo.Path);
  if (!bundlePath || !(await pathExists(bundlePath))) {
    return null;
  }

  const relativePath = path.join('apps', `${bundleId}.app`);
  const destination = path.join(profileDir, relativePath);
  await copyTree(bundlePath, destination);
  return relativePath;
}

function buildClonedConfig({ profileName, sourceConfig, bundleId, snapshotPath, copiedAppPath }) {
  const base = sourceConfig ? deepClone(sourceConfig) : deepClone(DEFAULT_CONFIG);
  const config = {
    ...base,
    version: base.version || 1,
    name: profileName,
    simulator: {
      ...(base.simulator || {}),
      displayName: `XSIM ${titleCase(profileName)}`,
    },
    appData: Array.isArray(base.appData) ? [...base.appData] : [],
  };

  if (sourceConfig) {
    config.project = {
      ...(base.project || {}),
    };
  } else {
    config.project = {
      path: copiedAppPath,
      kind: 'app',
      root: '.',
      scheme: '',
      bundleId,
    };
  }

  config.appData.push({
    bundleId,
    source: snapshotPath,
  });

  return config;
}

async function cloneCurrentSimulator({ name, quiet = false }) {
  const progress = createProgressReporter({ quiet, total: 7 });
  const booted = await progress.section('Select source simulator', async () => {
    const devices = await listBootedSimulators();
    if (devices.length === 0) {
      throw new Error('No booted simulators were found');
    }
    if (devices.length === 1) {
      return devices[0];
    }

    const choice = await promptChoice(
      'Which booted simulator do you want to clone?',
      devices.map((device) => `${device.name} (${device.udid})`)
    );
    return devices.find((device) => `${device.name} (${device.udid})` === choice) || devices[0];
  });

  const apps = await progress.section('Select source app', async () => {
    const installed = await listInstalledApps(booted.udid);
    const running = await listRunningApps(booted.udid);
    const runningCandidates = running
      .map(({ bundleId }) => ({ bundleId, info: installed[bundleId] }))
      .filter(({ info }) => Boolean(info));
    const candidates = runningCandidates.length > 0 ? runningCandidates : pickUserApps(installed);
    if (candidates.length === 0) {
      throw new Error('No running or installed apps were found on the selected simulator');
    }
    if (candidates.length === 1) {
      return candidates[0];
    }

    const choice = await promptChoice(
      runningCandidates.length > 0 ? 'Which running app should be cloned?' : 'Which installed app should be cloned?',
      candidates.map(({ bundleId, info }) => formatAppChoice(bundleId, info))
    );
    return candidates.find(({ bundleId, info }) => formatAppChoice(bundleId, info) === choice) || candidates[0];
  });

  const appInfo = apps.info;
  const bundleId = apps.bundleId;
  const profileRoot = await progress.section('Locate .xsim root', () => findProfileRoot(process.cwd()));

  const sourceProfile = await progress.section('Resolve source profile', async () => {
    const match = await readProfileBySimulatorName(profileRoot, booted.name);
    return match;
  });

  const profileName = await progress.section('Choose profile name', async () => {
    const fallback = normalizeName(appInfo.CFBundleDisplayName || appInfo.CFBundleName || bundleId || 'clone').replace(/\s+/g, '-') || 'clone';
    const answer = await promptText('Name for the new XSim profile?', name || fallback);
    return answer;
  });

  const profileDir = path.join(profileRoot, profileName);
  if (await pathExists(profileDir)) {
    throw new Error(`Profile already exists: ${profileDir}`);
  }

  const copiedAppPath = sourceProfile ? null : await progress.section('Copy app bundle', () => maybeCopyAppBundle({ profileDir, bundleId, appInfo }));
  if (!sourceProfile && !copiedAppPath) {
    throw new Error(`Could not locate an app bundle for ${bundleId}`);
  }
  const snapshotPath = await progress.section('Capture app data snapshot', () => captureAppSnapshot({ profileDir, bundleId, appInfo }));

  const config = buildClonedConfig({
    profileName,
    sourceConfig: sourceProfile?.config,
    bundleId,
    snapshotPath,
    copiedAppPath,
  });

  if (sourceProfile?.config) {
    await copyTree(path.join(sourceProfile.profileDir, 'files'), path.join(profileDir, 'files'));
    await copyTree(path.join(sourceProfile.profileDir, 'media'), path.join(profileDir, 'media'));
    config.appData = Array.isArray(sourceProfile.config.appData) ? [...sourceProfile.config.appData] : [];
    config.appData.push({
      bundleId,
      source: snapshotPath,
    });
    config.name = profileName;
    config.simulator = {
      ...(sourceProfile.config.simulator || {}),
      displayName: `XSIM ${titleCase(profileName)}`,
    };
  }

  await ensureProfileFolders(profileDir);
  await ensureDir(path.join(profileDir, 'appData'));
  if (copiedAppPath) {
    await ensureDir(path.join(profileDir, path.dirname(copiedAppPath)));
  }
  await writeProfileConfig(profileDir, config);

  progress.summary(`Created clone profile ${profileName}`);
  return {
    booted,
    bundleId,
    profileDir,
  };
}

module.exports = {
  cloneCurrentSimulator,
  findProfileRoot,
};
