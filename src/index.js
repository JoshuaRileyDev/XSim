#!/usr/bin/env node

const { Command } = require('commander');
const { cloneCommand } = require('./commands/clone');
const { initCommand } = require('./commands/init');
const { launchCommand } = require('./commands/launch');
const { recordCommand } = require('./commands/record');
const { teardownCommand } = require('./commands/teardown');

async function main() {
  const program = new Command();

  program
    .name('xsim')
    .description('Programmatic iOS simulator seeding CLI')
    .version('0.1.0');

  program
    .command('init')
    .argument('<path>', 'file or directory used to locate the Xcode project')
    .argument('[name]', 'simulator profile name', 'default')
    .option('-f, --force', 'overwrite an existing profile')
    .description('create a .xsim profile for a project')
    .action(async (targetPath, name, options) => {
      await initCommand({ targetPath, name, force: Boolean(options.force) });
    });

  program
    .command('launch')
    .argument('[name]', 'simulator profile name', 'default')
    .option('-q, --quiet', 'suppress progress output')
    .description('create and seed a simulator from a profile')
    .action(async (name, options) => {
      const uuid = await launchCommand({ name, quiet: Boolean(options.quiet) });
      process.stdout.write(`${uuid}\n`);
    });

  program
    .command('clone')
    .argument('[name]', 'new simulator profile name')
    .option('-q, --quiet', 'suppress progress output')
    .description('clone a booted simulator and its selected app state into a new profile')
    .action(async (name, options) => {
      await cloneCommand({ name, quiet: Boolean(options.quiet) });
    });

  program
    .command('record')
    .argument('[name]', 'simulator profile name')
    .option('-q, --quiet', 'suppress progress output')
    .description('launch a simulator, run existing launch steps, and append new ones to config.yml')
    .action(async (name, options) => {
      await recordCommand({ name, quiet: Boolean(options.quiet) });
    });

  program
    .command('teardown')
    .argument('[uuid]', 'simulator UUID')
    .description('delete one simulator by UUID, or delete all XSIM simulators if omitted')
    .action(async (uuid) => {
      await teardownCommand({ uuid });
    });

  program.on('command:*', () => {
    program.outputHelp();
    process.exitCode = 1;
  });

  if (process.argv.length <= 2) {
    program.outputHelp();
    return;
  }

  await program.parseAsync(process.argv);
}

main().catch((error) => {
  const message = error && error.message ? error.message : String(error);
  process.stderr.write(`xsim: ${message}\n`);
  process.exitCode = 1;
});
