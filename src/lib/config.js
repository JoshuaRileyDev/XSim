const fs = require('fs/promises');
const path = require('path');
const YAML = require('yaml');
const { ensureDir, pathExists, writeTextFile } = require('./fs');

const DEFAULT_CONFIG = {
  version: 1,
  name: 'default',
  project: {
    path: '',
    kind: '',
    root: '',
    scheme: '',
  },
  simulator: {
    displayName: 'XSIM Default',
    device: 'latest',
    runtime: 'latest',
    appearance: 'light',
    locale: 'en_US',
    language: 'en',
  },
  permissions: {
    all: null,
    calendar: null,
    'contacts-limited': null,
    contacts: null,
    location: null,
    'location-always': null,
    'photos-add': null,
    photos: null,
    'media-library': null,
    microphone: null,
    motion: null,
    reminders: null,
    siri: null,
  },
  statusBar: null,
  location: null,
  keychain: {
    reset: false,
    rootCerts: [],
    certs: [],
  },
  pushNotifications: [],
  clipboard: null,
  appData: [],
  launchSteps: {
    steps: [],
  },
};

function deepMerge(base, patch) {
  if (Array.isArray(base) || Array.isArray(patch)) {
    return patch !== undefined ? patch : base;
  }

  if (base && typeof base === 'object' && patch && typeof patch === 'object') {
    const out = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      out[key] = key in base ? deepMerge(base[key], value) : value;
    }
    return out;
  }

  return patch !== undefined ? patch : base;
}

function profileDirFor(projectRoot, name) {
  return path.join(projectRoot, '.xsim', name);
}

function loadConfigFile(configPath) {
  const raw = fs.readFile(configPath, 'utf8');
  return raw.then((contents) => YAML.parse(contents));
}

async function readProfileConfig(profileDir) {
  const configPath = path.join(profileDir, 'config.yml');
  if (!(await pathExists(configPath))) {
    throw new Error(`Missing config file: ${configPath}`);
  }

  const config = await loadConfigFile(configPath);
  if (!config || typeof config !== 'object') {
    throw new Error(`Invalid YAML config: ${configPath}`);
  }

  return {
    config,
    configPath,
    profileDir,
  };
}

async function writeProfileConfig(profileDir, config) {
  await ensureDir(profileDir);
  const configPath = path.join(profileDir, 'config.yml');
  const normalized = deepMerge(DEFAULT_CONFIG, config);
  const yaml = YAML.stringify(normalized, { lineWidth: 100 });
  await writeTextFile(configPath, yaml);
  return configPath;
}

async function ensureProfileFolders(profileDir) {
  await ensureDir(profileDir);
  await ensureDir(path.join(profileDir, 'files'));
  await ensureDir(path.join(profileDir, 'media'));
  await ensureDir(path.join(profileDir, 'DerivedData'));
}

module.exports = {
  DEFAULT_CONFIG,
  ensureProfileFolders,
  profileDirFor,
  readProfileConfig,
  writeProfileConfig,
};
