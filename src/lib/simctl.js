const fs = require('fs/promises');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const { runAxeBatch } = require('./axe');
const { ensureDir, pathExists, removePath } = require('./fs');

const execFileAsync = promisify(execFile);
const MEDIA_EXTENSIONS = new Set([
  '.3g2', '.3gp', '.avi', '.m4v', '.mov', '.mp4', '.mpe', '.mpeg', '.mpg', '.qt',
  '.gif', '.heic', '.heif', '.jpeg', '.jpg', '.png', '.tif', '.tiff', '.vcf', '.webp',
]);

async function runXcrun(args, options = {}) {
  try {
    const result = await execFileAsync('xcrun', ['simctl', ...args], {
      maxBuffer: 20 * 1024 * 1024,
      ...options,
    });
    return result.stdout.trim();
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : '';
    const stdout = error.stdout ? String(error.stdout).trim() : '';
    const details = [stdout, stderr].filter(Boolean).join('\n');
    const suffix = details ? `\n${details}` : '';
    throw new Error(`xcrun simctl ${args.join(' ')} failed${suffix}`);
  }
}

async function runXcodebuild(args, options = {}) {
  try {
    const result = await execFileAsync('xcodebuild', args, {
      maxBuffer: 40 * 1024 * 1024,
      ...options,
    });
    return {
      stdout: result.stdout || '',
      stderr: result.stderr || '',
    };
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : '';
    const stdout = error.stdout ? String(error.stdout).trim() : '';
    const details = [stdout, stderr].filter(Boolean).join('\n');
    const suffix = details ? `\n${details}` : '';
    throw new Error(`xcodebuild ${args.join(' ')} failed${suffix}`);
  }
}

async function listSimctl() {
  const output = await runXcrun(['list', '--json']);
  return JSON.parse(output);
}

function parseVersion(value) {
  const match = String(value || '').match(/(\d+(?:\.\d+)*)/);
  if (!match) {
    return [0];
  }
  return match[1].split('.').map((part) => Number.parseInt(part, 10));
}

function compareVersionsDesc(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  const size = Math.max(a.length, b.length);
  for (let index = 0; index < size; index += 1) {
    const leftPart = a[index] || 0;
    const rightPart = b[index] || 0;
    if (leftPart !== rightPart) {
      return rightPart - leftPart;
    }
  }
  return 0;
}

function titleCase(value) {
  return String(value || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function randomSuffix(length = 5) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = crypto.randomBytes(length);
  let output = '';
  for (let index = 0; index < length; index += 1) {
    output += alphabet[bytes[index] % alphabet.length];
  }
  return output;
}

function buildSimulatorDisplayName(profileName, requestedDisplayName) {
  const prefix = String(requestedDisplayName || '').trim() || `XSIM ${titleCase(profileName)}`;
  const normalizedPrefix = prefix.replace(/\s+#([A-Z0-9]{5})$/i, '').trim();
  return `${normalizedPrefix} #${randomSuffix(5)}`;
}

function isAvailableRuntime(item) {
  if (item.isAvailable === false) {
    return false;
  }
  if (typeof item.availability === 'string' && /unavailable/i.test(item.availability)) {
    return false;
  }
  return true;
}

function pickRuntimeName(runtime, preference) {
  if (preference && preference !== 'latest') {
    const exact = runtime.runtimes.find((item) => {
      const identifier = String(item.identifier || '').toLowerCase();
      const name = String(item.name || '').toLowerCase();
      const wanted = String(preference).toLowerCase();
      return identifier === wanted || name === wanted || identifier.includes(wanted) || name.includes(wanted);
    });
    if (exact) {
      return exact.identifier;
    }
  }

  const candidates = runtime.runtimes.filter((item) => {
    if (!isAvailableRuntime(item)) {
      return false;
    }
    const name = String(item.name || '');
    return /iOS/i.test(name);
  });

  candidates.sort((left, right) => compareVersionsDesc(left.version || left.name, right.version || right.name));

  if (candidates.length === 0) {
    throw new Error('No available iOS runtimes were found');
  }

  return candidates[0].identifier;
}

function pickDeviceTypeName(simctl, preference) {
  if (preference && preference !== 'latest') {
    const wanted = String(preference).toLowerCase();
    const exact = simctl.devicetypes.find((item) => {
      const identifier = String(item.identifier || '').toLowerCase();
      const name = String(item.name || '').toLowerCase();
      return identifier === wanted || name === wanted || identifier.includes(wanted) || name.includes(wanted);
    });
    if (exact) {
      return exact.identifier;
    }
  }

  const candidates = simctl.devicetypes.filter((item) => /iPhone/i.test(String(item.name || '')));
  candidates.sort((left, right) => {
    const leftName = String(left.name || '');
    const rightName = String(right.name || '');
    const leftMatch = leftName.match(/iPhone\s+(\d+)/i);
    const rightMatch = rightName.match(/iPhone\s+(\d+)/i);
    const leftNumber = leftMatch ? Number.parseInt(leftMatch[1], 10) : -1;
    const rightNumber = rightMatch ? Number.parseInt(rightMatch[1], 10) : -1;
    if (leftNumber !== rightNumber) {
      return rightNumber - leftNumber;
    }
    return rightName.localeCompare(leftName);
  });

  if (candidates.length === 0) {
    throw new Error('No available iPhone simulator device types were found');
  }

  return candidates[0].identifier;
}

async function createSimulator(displayName, deviceType, runtime) {
  return runXcrun(['create', displayName, deviceType, runtime]);
}

async function bootSimulator(uuid) {
  await runXcrun(['boot', uuid]);
  await runXcrun(['bootstatus', uuid, '-b']);
}

async function setAppearance(uuid, appearance) {
  if (!appearance) {
    return;
  }
  const normalized = String(appearance).toLowerCase();
  if (normalized !== 'light' && normalized !== 'dark') {
    throw new Error(`Unsupported appearance: ${appearance}`);
  }
  await runXcrun(['ui', uuid, 'appearance', normalized]);
}

async function setLocale(uuid, locale, language) {
  if (!locale && !language) {
    return;
  }

  if (locale) {
    await runXcrun(['spawn', uuid, 'defaults', 'write', 'NSGlobalDomain', 'AppleLocale', '-string', String(locale)]);
  }

  if (language) {
    await runXcrun(['spawn', uuid, 'defaults', 'write', 'NSGlobalDomain', 'AppleLanguages', '-array', String(language)]);
  }
}

async function installApp(uuid, appPath) {
  if (!appPath) {
    return;
  }
  await runXcrun(['install', uuid, appPath]);
}

async function readBundleIdentifier(appPath) {
  const infoPlist = path.join(appPath, 'Info.plist');
  const result = await execFileAsync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', infoPlist], {
    maxBuffer: 20 * 1024 * 1024,
  });
  return String(result.stdout || '').trim();
}

async function launchApp(uuid, bundleId) {
  if (!bundleId) {
    return;
  }
  await runXcrun(['launch', '--terminate-running-process', uuid, bundleId]);
}

async function deleteSimulator(uuid) {
  await runXcrun(['shutdown', uuid]).catch(() => {});
  await runXcrun(['delete', uuid]);
}

function isXsimSimulatorName(name) {
  return /^XSIM\s+.+\s+#[A-Z0-9]{5}$/.test(String(name || '').trim());
}

async function listMatchingSimulators({ namePattern = /^XSIM\s+.+\s+#[A-Z0-9]{5}$/ } = {}) {
  const simctl = await listSimctl();
  const devices = Object.values(simctl.devices || {}).flatMap((entries) => (Array.isArray(entries) ? entries : []));
  return devices.filter((device) => device && typeof device === 'object' && namePattern.test(String(device.name || '')));
}

async function teardownMatchingSimulators({ namePattern = /^XSIM\s+.+\s+#[A-Z0-9]{5}$/, progress } = {}) {
  const simulators = await listMatchingSimulators({ namePattern });
  if (simulators.length === 0) {
    return [];
  }

  for (const simulator of simulators) {
    progress?.info?.(`Deleting simulator ${simulator.name} (${simulator.udid})`);
    await runXcrun(['shutdown', simulator.udid]).catch(() => {});
    await deleteSimulator(simulator.udid);
    await deleteDeviceDirectory(simulator.udid);
  }

  return simulators;
}

async function findAppBundle(rootDir) {
  const queue = [rootDir];
  const candidates = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!(await pathExists(current))) {
      continue;
    }

    const stat = await fs.stat(current);
    if (stat.isDirectory() && current.endsWith('.app')) {
      candidates.push(current);
      continue;
    }

    if (!stat.isDirectory()) {
      continue;
    }

    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      queue.push(path.join(current, entry.name));
    }
  }

  candidates.sort((left, right) => left.localeCompare(right));
  return candidates[0] || null;
}

async function buildAndInstallApp({ uuid, project, derivedDataPath, profileDir, progress }) {
  if (project && (project.kind === 'app' || project.appPath || project.bundlePath)) {
    const appPath = resolveRelativePath(profileDir || project.root || derivedDataPath, project.appPath || project.bundlePath || project.path);
    progress?.begin?.('Installing cloned app bundle');
    await installApp(uuid, appPath);
    progress?.done?.('Installing cloned app bundle');

    progress?.begin?.('Reading app bundle identifier');
    const bundleId = await readBundleIdentifier(appPath);
    if (!bundleId) {
      throw new Error(`Could not determine CFBundleIdentifier for ${appPath}`);
    }
    progress?.done?.(`Reading app bundle identifier: ${bundleId}`);

    return { appPath, bundleId };
  }

  progress?.begin?.('Building app from detected scheme');
  const projectFlag = project.kind === 'xcworkspace' ? '-workspace' : '-project';
  const configuration = project.configuration || 'Debug';
  const args = [
    projectFlag,
    project.path,
    '-scheme',
    project.scheme,
    '-configuration',
    configuration,
    '-destination',
    `id=${uuid}`,
    '-derivedDataPath',
    derivedDataPath,
    'build',
  ];

  await runXcodebuild(args);
  progress?.done?.('Building app from detected scheme');

  const productsRoot = path.join(derivedDataPath, 'Build', 'Products');
  progress?.begin?.('Locating built app bundle');
  const appPath = await findAppBundle(productsRoot);
  if (!appPath) {
    throw new Error(`Could not find a built .app bundle in ${productsRoot}`);
  }
  progress?.done?.(`Locating built app bundle: ${path.relative(derivedDataPath, appPath)}`);

  progress?.begin?.('Installing built app into the simulator');
  await installApp(uuid, appPath);
  progress?.done?.('Installing built app into the simulator');

  progress?.begin?.('Reading app bundle identifier');
  const bundleId = await readBundleIdentifier(appPath);
  if (!bundleId) {
    throw new Error(`Could not determine CFBundleIdentifier for ${appPath}`);
  }
  progress?.done?.(`Reading app bundle identifier: ${bundleId}`);

  return { appPath, bundleId };
}

function parseLocationPoint(point) {
  if (Array.isArray(point) && point.length >= 2) {
    return `${point[0]},${point[1]}`;
  }

  if (point && typeof point === 'object' && point.latitude !== undefined && point.longitude !== undefined) {
    return `${point.latitude},${point.longitude}`;
  }

  if (typeof point === 'string') {
    return point;
  }

  throw new Error('Invalid location point');
}

function getStatusBarOverrides(statusBar) {
  if (!statusBar || typeof statusBar !== 'object') {
    return {};
  }

  if (statusBar.override && typeof statusBar.override === 'object') {
    return statusBar.override;
  }

  return statusBar;
}

async function setStatusBar(uuid, statusBar) {
  if (!statusBar || typeof statusBar !== 'object') {
    return;
  }

  if (statusBar.clear) {
    await runXcrun(['status_bar', uuid, 'clear']);
  }

  const overrides = getStatusBarOverrides(statusBar);
  const entries = Object.entries(overrides).filter(([key, value]) => key !== 'clear' && key !== 'override' && value !== undefined && value !== null);
  if (entries.length === 0) {
    return;
  }

  const args = ['status_bar', uuid, 'override'];
  for (const [key, value] of entries) {
    args.push(`--${key}`, String(value));
  }
  await runXcrun(args);
}

async function setLocation(uuid, location) {
  if (!location || typeof location !== 'object') {
    return;
  }

  if (location.clear) {
    await runXcrun(['location', uuid, 'clear']);
    return;
  }

  if (location.scenario) {
    await runXcrun(['location', uuid, 'run', String(location.scenario)]);
    return;
  }

  if (Array.isArray(location.path) && location.path.length >= 2) {
    const args = ['location', uuid, 'start'];
    if (location.speed !== undefined) {
      args.push('--speed', String(location.speed));
    }
    if (location.distance !== undefined) {
      args.push('--distance', String(location.distance));
    }
    if (location.interval !== undefined) {
      args.push('--interval', String(location.interval));
    }
    args.push(...location.path.map((point) => parseLocationPoint(point)));
    await runXcrun(args);
    return;
  }

  if (location.latitude !== undefined && location.longitude !== undefined) {
    await runXcrun(['location', uuid, 'set', `${location.latitude},${location.longitude}`]);
    return;
  }

  if (location.coordinate) {
    await runXcrun(['location', uuid, 'set', parseLocationPoint(location.coordinate)]);
  }
}

function normalizeBundleId(entry, fallbackBundleId) {
  return entry.bundleId || entry.targetBundleId || fallbackBundleId || null;
}

async function applyPrivacy(uuid, permissions, fallbackBundleId, progress) {
  const entries = Array.isArray(permissions)
    ? permissions
    : permissions && typeof permissions === 'object'
      ? Object.entries(permissions).flatMap(([service, value]) => {
        if (value === null || value === undefined) {
          return [];
        }

        if (typeof value === 'boolean') {
          return [{
            action: value ? 'grant' : 'revoke',
            service,
          }];
        }

        if (typeof value === 'string') {
          const normalized = value.toLowerCase();
          if (normalized === 'grant' || normalized === 'revoke' || normalized === 'reset') {
            return [{
              action: normalized,
              service,
            }];
          }
        }

        if (value && typeof value === 'object') {
          return [{
            action: String(value.action || 'grant'),
            bundleId: value.bundleId,
            service,
          }];
        }

        throw new Error(`Unsupported permission value for ${service}`);
      })
    : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const action = String(entry.action || 'grant');
    const service = String(entry.service || '').trim();
    if (!service) {
      throw new Error('Each permission entry requires a service');
    }

    const bundleId = normalizeBundleId(entry, fallbackBundleId);
    if ((action === 'grant' || action === 'revoke') && !bundleId) {
      throw new Error(`Permission entry for ${service} requires a bundleId`);
    }

    progress?.info?.(`Applying permission: ${action} ${service}${bundleId ? ` for ${bundleId}` : ''}`);
    const args = ['privacy', uuid, action, service];
    if (bundleId) {
      args.push(bundleId);
    }
    await runXcrun(args);
  }
}

async function applyKeychain(uuid, keychain, profileDir, progress) {
  if (!keychain || typeof keychain !== 'object') {
    return;
  }

  if (keychain.reset) {
    progress?.info?.('Resetting simulator keychain');
    await runXcrun(['keychain', uuid, 'reset']);
  }

  for (const certPath of normalizeStringArray(keychain.rootCerts)) {
    const resolved = resolveRelativePath(profileDir, certPath);
    progress?.info?.(`Adding trusted root certificate: ${path.relative(profileDir, resolved)}`);
    await runXcrun(['keychain', uuid, 'add-root-cert', resolved]);
  }

  for (const certPath of normalizeStringArray(keychain.certs)) {
    const resolved = resolveRelativePath(profileDir, certPath);
    progress?.info?.(`Adding keychain certificate: ${path.relative(profileDir, resolved)}`);
    await runXcrun(['keychain', uuid, 'add-cert', resolved]);
  }
}

async function setClipboard(uuid, clipboard, progress) {
  if (clipboard === null || clipboard === undefined) {
    return;
  }

  const text = typeof clipboard === 'string' ? clipboard : clipboard.text ?? clipboard.value ?? '';
  progress?.info?.('Seeding clipboard');
  await runProcessWithInput('xcrun', ['simctl', 'pbcopy', uuid], String(text));
}

function payloadObjectToFileContents(payload) {
  return JSON.stringify(payload, null, 2);
}

async function resolvePushPayloadFile(profileDir, entry) {
  if (entry.path || entry.file) {
    return resolveRelativePath(profileDir, entry.path || entry.file);
  }

  const payload = entry.payload ?? entry.json ?? (entry.aps ? entry : null);
  if (!payload) {
    throw new Error('Each push notification entry requires a path, file, json, or payload');
  }

  if (typeof payload === 'string') {
    return resolveRelativePath(profileDir, payload);
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xsim-push-'));
  const payloadPath = path.join(tempDir, 'payload.apns');
  await fs.writeFile(payloadPath, payloadObjectToFileContents(payload), 'utf8');
  return payloadPath;
}

async function applyPushNotifications(uuid, profileDir, pushNotifications, fallbackBundleId, progress) {
  const entries = Array.isArray(pushNotifications) ? pushNotifications : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const bundleId = normalizeBundleId(entry, fallbackBundleId);
    const payloadPath = await resolvePushPayloadFile(profileDir, entry);
    progress?.info?.(`Sending push notification${bundleId ? ` to ${bundleId}` : ''}: ${path.relative(profileDir, payloadPath)}`);
    const args = ['push', uuid];
    if (bundleId) {
      args.push(bundleId);
    }
    args.push(payloadPath);
    await runXcrun(args);
  }
}

async function applyAppData(uuid, profileDir, appDataEntries, progress) {
  const entries = Array.isArray(appDataEntries) ? appDataEntries : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const source = entry.path || entry.file || entry.source;
    if (!source) {
      throw new Error('Each appData entry requires a path, file, or source');
    }

    const resolved = resolveRelativePath(profileDir, source);
    const stat = await fs.stat(resolved).catch(() => null);
    if (stat && stat.isDirectory() && entry.bundleId) {
      progress?.info?.(`Restoring app data snapshot: ${path.relative(profileDir, resolved)}`);
      const dataSource = path.join(resolved, 'data');
      const targetData = await runXcrun(['get_app_container', uuid, entry.bundleId, 'data']);
      if (await pathExists(dataSource)) {
        await copyTreeEntries(dataSource, targetData);
      } else {
        await copyTreeEntries(resolved, targetData);
      }

      const groupsRoot = path.join(resolved, 'groups');
      if (await pathExists(groupsRoot)) {
        const groupEntries = await fs.readdir(groupsRoot, { withFileTypes: true });
        for (const groupEntry of groupEntries) {
          if (!groupEntry.isDirectory()) {
            continue;
          }
          const groupId = groupEntry.name;
          const groupSource = path.join(groupsRoot, groupId);
          const targetGroup = await runXcrun(['get_app_container', uuid, entry.bundleId, groupId]);
          await copyTreeEntries(groupSource, targetGroup);
        }
      }
      continue;
    }

    progress?.info?.(`Installing app data package: ${path.relative(profileDir, resolved)}`);
    await runXcrun(['install_app_data', uuid, resolved]);
  }
}

function runProcessWithInput(command, args, input, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...options,
    });

    let stdout = '';
    let stderr = '';

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
    }

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(new Error(`${command} ${args.join(' ')} failed with exit code ${code}${stderr ? `\n${stderr.trim()}` : ''}`));
    });

    if (input !== undefined && input !== null) {
      child.stdin.write(input);
    }
    if (child.stdin) {
      child.stdin.end();
    }
  });
}

function normalizeStringArray(value) {
  if (!value) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function resolveRelativePath(profileDir, targetPath) {
  if (!targetPath) {
    return targetPath;
  }
  return path.isAbsolute(targetPath) ? targetPath : path.join(profileDir, targetPath);
}

function isSupportedMediaFile(filePath) {
  return MEDIA_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

async function walkFiles(rootDir) {
  const files = [];
  const queue = [rootDir];
  while (queue.length > 0) {
    const current = queue.shift();
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const next = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(next);
      } else if (entry.isFile() && isSupportedMediaFile(next)) {
        files.push(next);
      }
    }
  }
  return files;
}

async function collectMediaSources(profileDir, sources = []) {
  const files = [];
  for (const source of sources) {
    const resolved = path.isAbsolute(source) ? source : path.join(profileDir, source);
    if (!(await pathExists(resolved))) {
      continue;
    }
    const stat = await fs.stat(resolved);
    if (stat.isFile()) {
      if (isSupportedMediaFile(resolved)) {
        files.push(resolved);
      }
      continue;
    }
    if (stat.isDirectory()) {
      files.push(...await walkFiles(resolved));
    }
  }
  return files;
}

async function importMedia(uuid, mediaDir, progress) {
  if (!(await pathExists(mediaDir))) {
    return;
  }

  const files = await collectMediaSources(path.dirname(mediaDir), [mediaDir]);
  if (files.length === 0) {
    return;
  }
  progress?.begin?.(`Importing media (${files.length} file${files.length === 1 ? '' : 's'})`);
  await runXcrun(['addmedia', uuid, ...files]);
  progress?.done?.(`Importing media (${files.length} file${files.length === 1 ? '' : 's'})`);
}

async function copyTreeEntries(sourceDir, targetDir) {
  if (!(await pathExists(sourceDir))) {
    return;
  }
  await ensureDir(targetDir);
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const source = path.join(sourceDir, entry.name);
    const target = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copyTreeEntries(source, target);
    } else if (entry.isFile()) {
      await ensureDir(path.dirname(target));
      await fs.copyFile(source, target);
    }
  }
}

async function seedFiles(uuid, filesDir, profileName, progress) {
  if (!(await pathExists(filesDir))) {
    return;
  }

  const rootName = String(profileName || 'default').replace(/^\/+|\/+$/g, '');
  const simulatorDataDir = path.join(os.homedir(), 'Library', 'Developer', 'CoreSimulator', 'Devices', uuid, 'data');
  const cloudDocsRoot = path.join(simulatorDataDir, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  const targetRoot = path.join(cloudDocsRoot, 'XSim', rootName || 'default');
  progress?.begin?.('Copying Files app seed content');
  await ensureDir(targetRoot);
  await copyTreeEntries(filesDir, targetRoot);
  progress?.done?.('Copying Files app seed content');
}

async function seedInitialState({ uuid, profileDir, profileName, config, project, progress, runLaunchSteps = true }) {
  progress?.begin?.('Booting simulator');
  await bootSimulator(uuid);
  progress?.done?.('Booting simulator');

  progress?.begin?.('Applying appearance and locale');
  await setAppearance(uuid, config?.simulator?.appearance);
  await setLocale(uuid, config?.simulator?.locale, config?.simulator?.language);
  progress?.done?.('Applying appearance and locale');

  progress?.begin?.('Applying location and status bar');
  await setLocation(uuid, config?.location);
  await setStatusBar(uuid, config?.statusBar);
  progress?.done?.('Applying location and status bar');

  await applyKeychain(uuid, config?.keychain, profileDir, progress);
  await importMedia(uuid, path.join(profileDir, 'media'), progress);
  await seedFiles(uuid, path.join(profileDir, 'files'), profileName, progress);

  const derivedDataPath = path.join(profileDir, 'DerivedData');
  const app = await buildAndInstallApp({ uuid, project, derivedDataPath, profileDir, progress });

  await applyAppData(uuid, profileDir, config?.appData || [], progress);
  await applyPrivacy(uuid, config?.permissions || [], app.bundleId, progress);
  await setClipboard(uuid, config?.clipboard, progress);

  progress?.begin?.('Launching app');
  await launchApp(uuid, app.bundleId);
  progress?.done?.('Launching app');

  await applyPushNotifications(uuid, profileDir, config?.pushNotifications || [], app.bundleId, progress);
  if (runLaunchSteps) {
    await runAxeBatch({ udid: uuid, axeConfig: config, progress });
  }
}

async function createSeededSimulator({ displayName, devicePreference, runtimePreference, profileDir, profileName, config, project, progress, runLaunchSteps = true }) {
  const simctl = await listSimctl();
  const deviceType = pickDeviceTypeName(simctl, devicePreference);
  const runtime = pickRuntimeName(simctl, runtimePreference);
  const simulatorDisplayName = buildSimulatorDisplayName(profileName, displayName);
  progress?.begin?.(`Creating simulator (${simulatorDisplayName})`);
  const uuid = await createSimulator(simulatorDisplayName, deviceType, runtime);
  progress?.done?.(`Creating simulator (${simulatorDisplayName})`);
  await seedInitialState({ uuid, profileDir, profileName, config, project, progress, runLaunchSteps });
  return uuid;
}

async function deleteDeviceDirectory(uuid) {
  const devicePath = path.join(os.homedir(), 'Library', 'Developer', 'CoreSimulator', 'Devices', uuid);
  if (await pathExists(devicePath)) {
    await removePath(devicePath);
  }
}

module.exports = {
  createSeededSimulator,
  buildSimulatorDisplayName,
  deleteDeviceDirectory,
  deleteSimulator,
  listSimctl,
  listMatchingSimulators,
  pickDeviceTypeName,
  pickRuntimeName,
  runXcrun,
  teardownMatchingSimulators,
  isXsimSimulatorName,
};
