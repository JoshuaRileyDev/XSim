const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

async function commandExists(command) {
  try {
    const result = await execFileAsync('sh', ['-lc', `command -v ${command}`]);
    return String(result.stdout || '').trim();
  } catch {
    return '';
  }
}

async function ensureAxeInstalled(progress) {
  const axePath = await commandExists('axe');
  if (axePath) {
    return axePath;
  }

  const brewPath = await commandExists('brew');
  if (!brewPath) {
    throw new Error('AXe is not installed and Homebrew was not found. Install Homebrew or install AXe manually with `brew install cameroncooke/axe/axe`.');
  }

  progress?.info?.('Installing AXe via Homebrew');
  await execFileAsync('brew', ['install', 'cameroncooke/axe/axe'], {
    maxBuffer: 20 * 1024 * 1024,
  });

  const installedAxePath = await commandExists('axe');
  if (!installedAxePath) {
    throw new Error('AXe installation finished, but `axe` is still not available on PATH.');
  }

  return installedAxePath;
}

function normalizeAxeBatchConfig(axeConfig) {
  if (!axeConfig || typeof axeConfig !== 'object') {
    return null;
  }

  const batch = axeConfig.launchSteps ?? axeConfig.batch;
  if (!batch) {
    return null;
  }

  if (Array.isArray(batch)) {
    return {
      steps: batch.filter(Boolean).map((step) => String(step)),
      options: {},
    };
  }

  if (typeof batch !== 'object') {
    throw new Error('`launchSteps` must be an array or an object with `steps`.');
  }

  const steps = Array.isArray(batch.steps) ? batch.steps.filter(Boolean).map((step) => String(step)) : [];
  const file = batch.file ? String(batch.file) : '';
  const options = batch.options && typeof batch.options === 'object' ? batch.options : {};

  return {
    steps,
    file,
    options,
  };
}

function toAxeBatchArgs({ udid, batch }) {
  const args = ['batch', '--udid', udid];
  const options = batch.options || {};

  if (batch.file) {
    args.push('--file', batch.file);
  }

  for (const step of batch.steps || []) {
    args.push('--step', step);
  }

  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || value === null || value === false) {
      continue;
    }

    const flagName = String(key)
      .replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
      .replace(/_/g, '-')
      .replace(/^-+/, '');
    const flag = `--${flagName}`;
    if (value === true) {
      args.push(flag);
    } else {
      args.push(flag, String(value));
    }
  }

  return args;
}

async function runAxeBatch({ udid, axeConfig, progress }) {
  const batch = normalizeAxeBatchConfig(axeConfig);
  if (!batch || (batch.steps.length === 0 && !batch.file)) {
    return;
  }

  progress?.begin?.('Running AXe batch');
  const args = toAxeBatchArgs({ udid, batch });

  try {
    await execFileAsync('axe', args, {
      maxBuffer: 20 * 1024 * 1024,
    });
    progress?.done?.('Running AXe batch');
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : '';
    const stdout = error.stdout ? String(error.stdout).trim() : '';
    const details = [stdout, stderr].filter(Boolean).join('\n');
    const suffix = details ? `\n${details}` : '';
    throw new Error(`axe ${args.join(' ')} failed${suffix}`);
  }
}

module.exports = {
  ensureAxeInstalled,
  normalizeAxeBatchConfig,
  runAxeBatch,
};
