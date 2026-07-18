const fs = require('fs/promises');
const path = require('path');
const { readProfileConfig } = require('../lib/config');
const { discoverProjectDetails } = require('../lib/project');
const { createSeededSimulator } = require('../lib/simctl');

async function findProfileDir(name) {
  let current = process.cwd();
  while (true) {
    const candidate = path.join(current, '.xsim', name);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        return candidate;
      }
    } catch {
      // Ignore and continue walking up.
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  throw new Error(`Could not find .xsim/${name} from ${process.cwd()}`);
}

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
  const stack = [];
  const color = createStyler(supportsColor());

  function write(line) {
    if (quiet) {
      return;
    }
    process.stderr.write(`${line}\n`);
  }

  function elapsedSince(startedAtNs) {
    return Number(process.hrtime.bigint() - startedAtNs) / 1_000_000;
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

  function beginSpan(message) {
    const span = { message, startedAt: process.hrtime.bigint() };
    stack.push(span);
    write(color.cyan(`→ ${message}`));
    return span;
  }

  function endSpan(message, tone = 'green') {
    const span = stack.pop();
    const elapsedMs = span ? elapsedSince(span.startedAt) : undefined;
    write(formatLine(tone === 'red' ? '✗' : '✓', message, elapsedMs, tone));
  }

  return {
    begin(message) {
      beginSpan(message);
    },
    done(message) {
      endSpan(message);
    },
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
    summary(uuid) {
      const totalElapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      write(color.bold(`Created simulator ${uuid} in ${formatDuration(totalElapsedMs)}`));
    },
  };
}

async function launchCommand({ name, quiet = false }) {
  const progress = createProgressReporter({ quiet, total: 4 });
  const profileDir = await progress.section(`Locate profile .xsim/${name}`, () => findProfileDir(name));

  const { config } = await progress.section('Read config', () => readProfileConfig(profileDir));

  const project = await progress.section('Resolve project and scheme', async () => {
    if (config?.project?.kind === 'app') {
      return config.project;
    }
    if (config?.project?.scheme) {
      return config.project;
    }
    return discoverProjectDetails(config?.project?.path || config?.project?.root || profileDir);
  });

  const uuid = await progress.section('Create simulator and seed it', () => createSeededSimulator({
    displayName: config?.simulator?.displayName || `XSim ${name}`,
    devicePreference: config?.simulator?.device ?? config?.simulator?.deviceType,
    runtimePreference: config?.simulator?.runtime,
    profileDir,
    profileName: name,
    config,
    project,
    progress,
  }));

  progress.summary(uuid);
  return uuid;
}

module.exports = {
  launchCommand,
};
