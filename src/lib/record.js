const fs = require('fs/promises');
const path = require('path');
const readline = require('readline');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const { pathExists } = require('./fs');
const { readProfileConfig, writeProfileConfig } = require('./config');
const { discoverProjectDetails } = require('./project');
const { createSeededSimulator } = require('./simctl');

const execFileAsync = promisify(execFile);

const SPECIAL_KEYCODES = new Set([40, 41, 42, 43, 44, 76]);
const MODIFIER_KEYCODES = {
  command: 227,
  control: 224,
  option: 226,
  shift: 225,
};

async function commandExists(command) {
  try {
    const result = await execFileAsync('sh', ['-lc', `command -v ${command}`]);
    return String(result.stdout || '').trim();
  } catch {
    return '';
  }
}

function quote(value) {
  return JSON.stringify(String(value));
}

function formatSleep(seconds) {
  const normalized = Math.max(0.1, Math.round(seconds * 10) / 10);
  return Number.isInteger(normalized) ? String(normalized) : normalized.toFixed(1);
}

function normalizeElementType(value) {
  if (!value) {
    return '';
  }

  return String(value)
    .replace(/^AX/, '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function buildTapStep(event) {
  const element = event.element || {};
  const elementType = normalizeElementType(element.roleDescription || element.role || element.type);
  const parts = ['tap'];

  if (element.identifier) {
    parts.push('--id', quote(element.identifier));
  } else if (element.label) {
    parts.push('--label', quote(element.label));
  } else if (element.value) {
    parts.push('--value', quote(element.value));
  } else if (Number.isFinite(event.x) && Number.isFinite(event.y)) {
    parts.push('-x', String(Math.round(event.x)), '-y', String(Math.round(event.y)));
  }

  if (elementType && (element.identifier || element.label || element.value)) {
    parts.push('--element-type', quote(elementType));
  }

  return parts.join(' ');
}

function buildKeyStep(event) {
  const modifiers = Array.isArray(event.modifiers) ? event.modifiers : [];
  const chars = String(event.characters || '');
  const keyCode = Number(event.keyCode);
  const hasCommandStyleModifier = modifiers.some((modifier) => modifier === 'command' || modifier === 'control' || modifier === 'option');
  const isPrintableText = chars.length > 0 && !hasCommandStyleModifier;

  if (isPrintableText) {
    if (chars === '\r' || chars === '\n') {
      return { type: 'key', step: 'key 40' };
    }
    if (chars === '\t') {
      return { type: 'key', step: 'key 43' };
    }
    if (chars === ' ') {
      return { type: 'text', text: ' ' };
    }
    return { type: 'text', text: chars };
  }

  if (SPECIAL_KEYCODES.has(keyCode)) {
    return { type: 'key', step: `key ${keyCode}` };
  }

  if (modifiers.length > 0) {
    const modifierCodes = modifiers
      .map((modifier) => MODIFIER_KEYCODES[modifier])
      .filter(Boolean);
    if (modifierCodes.length > 0) {
      return {
        type: 'combo',
        step: `key-combo --modifiers ${modifierCodes.join(',')} --key ${keyCode}`,
      };
    }
  }

  if (Number.isFinite(keyCode) && keyCode > 0) {
    return { type: 'key', step: `key ${keyCode}` };
  }

  return null;
}

function createStepAccumulator(onStep) {
  const steps = [];
  let lastEventTime = null;
  let pendingText = '';
  let pendingTextStartedAt = null;
  let pendingTextEndedAt = null;

  function pushStep(step, time) {
    if (lastEventTime !== null) {
      const gap = time - lastEventTime;
      if (gap >= 1.2) {
        const sleepStep = `sleep ${formatSleep(gap)}`;
        steps.push(sleepStep);
        onStep?.(sleepStep);
      }
    }

    steps.push(step);
    onStep?.(step);
    lastEventTime = time;
  }

  function flushText() {
    if (!pendingText) {
      return;
    }

    const startTime = pendingTextStartedAt ?? pendingTextEndedAt ?? Date.now() / 1000;
    const endTime = pendingTextEndedAt ?? startTime;
    pushStep(`type ${quote(pendingText)}`, startTime);
    lastEventTime = endTime;
    pendingText = '';
    pendingTextStartedAt = null;
    pendingTextEndedAt = null;
  }

  function recordText(characters, time) {
    if (!pendingText) {
      pendingTextStartedAt = time;
    }
    pendingText += characters;
    pendingTextEndedAt = time;
  }

  function recordTap(step, time) {
    flushText();
    pushStep(step, time);
  }

  function recordKey(event, time) {
    const result = buildKeyStep(event);
    if (!result) {
      return;
    }

    if (result.type === 'text') {
      recordText(result.text, time);
      return;
    }

    flushText();
    pushStep(result.step, time);
  }

  return {
    recordText,
    recordTap,
    recordKey,
    finalize() {
      flushText();
      return steps.slice();
    },
  };
}

function buildSwiftRecorderScript() {
  return String.raw`
import Foundation
import AppKit
import ApplicationServices

func emit(_ value: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: value, options: []) else { return }
  if let line = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
  }
}

func modifierNames(_ flags: CGEventFlags) -> [String] {
  var names: [String] = []
  if flags.contains(.maskCommand) { names.append("command") }
  if flags.contains(.maskControl) { names.append("control") }
  if flags.contains(.maskAlternate) { names.append("option") }
  if flags.contains(.maskShift) { names.append("shift") }
  return names
}

func isSimulatorFrontmost() -> Bool {
  guard let app = NSWorkspace.shared.frontmostApplication else { return false }
  let bundleId = app.bundleIdentifier ?? ""
  return bundleId == "com.apple.iphonesimulator" || app.localizedName == "Simulator"
}

func stringValue(_ element: AXUIElement, _ attribute: CFString) -> String? {
  var value: CFTypeRef?
  let status = AXUIElementCopyAttributeValue(element, attribute, &value)
  guard status == .success, let raw = value else { return nil }

  if let string = raw as? String, !string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    return string
  }
  if let number = raw as? NSNumber {
    return number.stringValue
  }
  return nil
}

func elementInfoAtPoint(x: Double, y: Double) -> [String: Any] {
  var info: [String: Any] = [:]
  let systemWide = AXUIElementCreateSystemWide()
  var element: AXUIElement?
  let status = AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &element)
  guard status == .success, let element else { return info }

  if let identifier = stringValue(element, kAXIdentifierAttribute as CFString) {
    info["identifier"] = identifier
  }
  if let label = stringValue(element, "AXLabel" as CFString) {
    info["label"] = label
  }
  if let title = stringValue(element, kAXTitleAttribute as CFString) {
    info["title"] = title
  }
  if let value = stringValue(element, kAXValueAttribute as CFString) {
    info["value"] = value
  }
  if let role = stringValue(element, kAXRoleAttribute as CFString) {
    info["role"] = role
  }
  if let roleDescription = stringValue(element, kAXRoleDescriptionAttribute as CFString) {
    info["roleDescription"] = roleDescription
  }

  return info
}

let eventMask = (1 << CGEventType.leftMouseUp.rawValue) | (1 << CGEventType.rightMouseUp.rawValue) | (1 << CGEventType.otherMouseUp.rawValue) | (1 << CGEventType.keyDown.rawValue)

let callback: CGEventTapCallBack = { _, type, event, _ in
  if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
    return Unmanaged.passUnretained(event)
  }

  guard isSimulatorFrontmost() else {
    return Unmanaged.passUnretained(event)
  }

  let now = Date().timeIntervalSince1970
  switch type {
  case .leftMouseUp, .rightMouseUp, .otherMouseUp:
    let point = event.location
    let element = elementInfoAtPoint(x: Double(point.x), y: Double(point.y))
    emit([
      "kind": "mouse",
      "time": now,
      "x": Double(point.x),
      "y": Double(point.y),
      "element": element,
    ])

  case .keyDown:
    let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
    let chars = NSEvent(cgEvent: event)?.characters ?? ""
    emit([
      "kind": "key",
      "time": now,
      "keyCode": keyCode,
      "characters": chars,
      "modifiers": modifierNames(event.flags),
    ])

  default:
    break
  }

  return Unmanaged.passUnretained(event)
}

guard let tap = CGEvent.tapCreate(
  tap: .cgSessionEventTap,
  place: .headInsertEventTap,
  options: .listenOnly,
  eventsOfInterest: CGEventMask(eventMask),
  callback: callback,
  userInfo: nil
) else {
  fputs("Unable to create event tap. Make sure accessibility permissions are enabled for Terminal or the current shell.\n", stderr)
  exit(1)
}

let runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
CFRunLoopAddSource(CFRunLoopGetCurrent(), runLoopSource, .commonModes)
emit(["kind": "ready"])
CFRunLoopRun()
`;
}

async function startRecorderProcess() {
  const swiftPath = await commandExists('swift');
  if (!swiftPath) {
    throw new Error('Swift is required to record launch steps, but `swift` was not found on PATH.');
  }

  const child = spawn(swiftPath, ['-'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stdin.write(buildSwiftRecorderScript());
  child.stdin.end();
  return child;
}

function parseRecorderEvent(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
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

  return null;
}

async function listProfileNames(profileRoot) {
  const entries = await fs.readdir(profileRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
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

      rl.setPrompt(`Choose a number or profile name:\n${printChoices}\n> `);
      rl.prompt();
    });
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Error('Recording cancelled'));
    });
  });
}

function waitForEnter(promptText) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(`${promptText}\n`, () => {
      rl.close();
      resolve();
    });
  });
}

async function recordProfileLaunchSteps({ profileName, profileDir, config, project, progress }) {
  const uuid = await createSeededSimulator({
    displayName: config?.simulator?.displayName || `XSim ${profileName}`,
    devicePreference: config?.simulator?.device ?? config?.simulator?.deviceType,
    runtimePreference: config?.simulator?.runtime,
    profileDir,
    profileName,
    config,
    project,
    progress,
  });

  const recorder = await startRecorderProcess();
  let started = false;
  let stopping = false;
  let stderr = '';
  const accumulator = createStepAccumulator((step) => {
    progress?.info?.(`captured ${step}`);
  });
  let cancelRecording = null;
  const stopRequested = new Promise((_, reject) => {
    cancelRecording = reject;
  });
  let enterPrompt = null;
  const enterRequested = new Promise((resolve) => {
    enterPrompt = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    enterPrompt.question('Press Enter when you are done recording.\n', () => {
      enterPrompt.close();
      enterPrompt = null;
      resolve();
    });
  });

  const recorderDone = new Promise((resolve, reject) => {
    let stdoutBuffer = '';

    recorder.stdout.setEncoding('utf8');
    recorder.stdout.on('data', (chunk) => {
      stdoutBuffer += String(chunk);
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';

      for (const line of lines) {
        const event = parseRecorderEvent(line);
        if (!event) {
          continue;
        }
        if (event.kind === 'ready') {
          started = true;
          continue;
        }
        if (!started) {
          continue;
        }

        const time = Number(event.time) || Date.now() / 1000;
        if (event.kind === 'mouse') {
          accumulator.recordTap(buildTapStep(event), time);
          continue;
        }

        if (event.kind === 'key') {
          accumulator.recordKey(event, time);
        }
      }
    });

    recorder.stderr.setEncoding('utf8');
    recorder.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    recorder.on('error', reject);
    recorder.on('close', (code, signal) => {
      if (code === 0 || code === null || (stopping && signal === 'SIGTERM')) {
        resolve();
        return;
      }
      const details = stderr.trim();
      reject(new Error(`Recorder process exited with code ${code}${details ? `\n${details}` : ''}`));
    });
  });

  const onSignal = (signal) => {
    stopping = true;
    if (enterPrompt) {
      enterPrompt.close();
      enterPrompt = null;
    }
    if (!recorder.killed) {
      recorder.kill(signal);
    }
    cancelRecording?.(new Error('Recording cancelled'));
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    progress?.info?.('Recording simulator interactions');
    progress?.info?.('Interact with the simulator, then press Enter in this terminal to finish.');
    await Promise.race([
      enterRequested,
      stopRequested,
    ]);
  } finally {
    stopping = true;
    if (enterPrompt) {
      enterPrompt.close();
      enterPrompt = null;
    }
    if (!recorder.killed) {
      recorder.kill('SIGTERM');
    }
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }

  await recorderDone;

  return {
    uuid,
    steps: accumulator.finalize(),
  };
}

async function promptForProfileName(profileRoot, explicitName) {
  if (explicitName) {
    return explicitName;
  }

  const profiles = await listProfileNames(profileRoot);
  if (profiles.length === 0) {
    throw new Error(`No profiles were found in ${profileRoot}`);
  }

  if (profiles.length === 1) {
    return profiles[0];
  }

  return promptChoice('Which profile would you like to record?', profiles);
}

async function saveRecordedLaunchSteps(profileDir, config, steps) {
  const existingLaunchSteps = config && typeof config.launchSteps === 'object' && !Array.isArray(config.launchSteps)
    ? config.launchSteps
    : {};
  const existingSteps = Array.isArray(existingLaunchSteps.steps)
    ? existingLaunchSteps.steps.filter(Boolean).map((step) => String(step))
    : Array.isArray(config?.launchSteps)
      ? config.launchSteps.filter(Boolean).map((step) => String(step))
      : [];
  const appendedSteps = Array.isArray(steps) ? steps.filter(Boolean).map((step) => String(step)) : [];

  const nextConfig = {
    ...config,
    launchSteps: {
      ...existingLaunchSteps,
      steps: [...existingSteps, ...appendedSteps],
    },
  };

  await writeProfileConfig(profileDir, nextConfig);
}

async function getProfileContext(startDir) {
  const profileRoot = await findProfileRoot(startDir);
  if (!profileRoot) {
    throw new Error(`Could not find a .xsim folder from ${startDir}`);
  }
  return profileRoot;
}

module.exports = {
  discoverProjectDetails,
  getProfileContext,
  listProfileNames,
  promptForProfileName,
  readProfileConfig,
  recordProfileLaunchSteps,
  saveRecordedLaunchSteps,
  waitForEnter,
};
