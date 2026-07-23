---
name: manage-simulators
description: Use this skill when you need a very small guide for creating an XSim profile, spinning up a seeded iOS simulator, and tearing it down cleanly, while understanding why the XSim CLI is useful.
---

# Manage Simulators

Use this skill when working with the XSim CLI to create repeatable iOS simulator setups.

## Why use XSim

XSim makes simulator setup reproducible.

Benefits:

- create a reusable profile once instead of reconfiguring Simulator by hand
- launch fresh, seeded simulators for consistent testing
- keep simulator setup close to the project in `.xsim/`
- clean up generated simulators quickly when you are done

## Install globally

Run:

```bash
npm install -g @xsim/cli
```

Then confirm the CLI is available:

```bash
xsim --help
```

## Core workflow

### 1. Create a profile

Run:

```bash
xsim init /path/to/your/app default
```

This creates a profile in `.xsim/default/` with the config and seed folders XSim uses later.

### 2. Spin up a simulator

Run:

```bash
xsim launch default
```

This creates a new simulator, boots it, applies the profile, installs or builds the app, and launches it.

If you only need the simulator UUID, use:

```bash
xsim launch default --quiet
```

### 3. Tear it down

Delete all XSim-created simulators:

```bash
xsim teardown
```

Or delete one specific simulator:

```bash
xsim teardown <simulator-uuid>
```

Use teardown after testing so generated devices do not accumulate.

## Notes

- `default` is optional if you want to use the default profile name
- XSim is best when you want repeatable simulator state, not one-off manual setup
