#!/usr/bin/env node
/**
 * CLI composition root — the only layer that instantiates concrete infra/
 * adapters and plugins and wires them into core/ (Inward Dependency Rule).
 */
import { Command, Option } from 'commander';
import type { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerInfoCommand } from './commands/info.js';
import { registerInitCommand } from './commands/init.js';
import { registerListCommand } from './commands/list.js';
import { registerPluginCommand } from './commands/plugin.js';
import { registerScaffoldSynthCommand } from './commands/scaffoldSynth.js';
import { CompositePluginRegistry } from '../infra/compositePluginRegistry.js';
import { DynamicPluginRegistry, ExternalPluginError } from '../infra/dynamicPluginRegistry.js';
import { NodeFileRemover, NodeFileWriter } from '../infra/fs.js';
import { NativeOpener } from '../infra/open.js';
import { StaticPluginRegistry } from '../infra/pluginLoader.js';
import { ExecaProcessRunner } from '../infra/processRunner.js';
import { InquirerPrompter } from '../infra/prompter.js';
// stackfold-plugin-imports:start
import { compileScaffold, type ScaffoldDefinition } from '../core/authoring.js';
import { JsonLogicExpressionEvaluator } from '../infra/expressionEvaluator.js';
import { electronTsPlugin } from '../plugins/electron-ts/index.js';
// stackfold-plugin-imports:end

/**
 * Compiles any declaratively-authored (`ScaffoldDefinition`) plugin into a
 * real `StackfoldPlugin` (ARCH-001/Task 034) — the one place in the CLI
 * allowed to import `infra/` (Inward Dependency Rule: `plugins/` stays
 * `core/`-only, so this compile step lives here, in the composition root).
 * Shared by `plugin-builder` itself below — compiled directly from its own
 * `scaffold.js` (not `scaffold.json`), so its questions' `validate`
 * closures stay live (Task 042 review follow-up, review_report.md Blocking
 * #1 — JSON cannot carry function values, so a JSON-compiled runtime path
 * silently dropped every `validate` closure) — and by any future plugin
 * `plugin-builder` generates (its own `patchFile` hooks insert a
 * `compileScaffold(...)` call referencing this same instance, sourced from
 * that generated plugin's own `scaffold.json` — an ordinary generated
 * plugin has no TS factory/validate concerns of its own, so JSON is fine
 * there; see `plugins/plugin-builder/scaffold.ts`).
 */
const expressionEvaluator = new JsonLogicExpressionEvaluator();

const staticRegistry = new StaticPluginRegistry([
  electronTsPlugin,
  compileScaffold(
    (await import('../plugins/electron-stackfold/scaffold.json', { with: { type: 'json' } })).default as ScaffoldDefinition,
    expressionEvaluator
  ),
  compileScaffold((await import('../plugins/plugin-builder/scaffold.js')).default, expressionEvaluator),
  // plugin-scaffold (ARCH-003 Decision 3) — same reason as plugin-builder
  // above: its questions carry `validate: toValidate(...)` closures, so it
  // must compile from its own `scaffold.js`, never the synth-verified
  // `scaffold.json` committed alongside it.
  compileScaffold((await import('../plugins/plugin-scaffold/scaffold.js')).default, expressionEvaluator),
  // web-app-stackfold (Task 043) compiles from its own `scaffold.js`, not
  // `scaffold.json` — same reason as `plugin-builder` above: its
  // `appName`/`description`/`author` questions carry `validate: toValidate(...)`
  // closures (function values JSON cannot carry), so a JSON-compiled
  // runtime path would silently drop them.
  compileScaffold((await import('../plugins/web-app-stackfold/scaffold.js')).default, expressionEvaluator),
  // node-http-api-stackfold — none of its questions carry a
  // `validate` closure (declarative `constraints` instead), so it
  // compiles from its own synthesized `scaffold.json`, like `electron-stackfold`.
  compileScaffold(
    (await import('../plugins/node-http-api-stackfold/scaffold.json', { with: { type: 'json' } }))
      .default as ScaffoldDefinition,
    expressionEvaluator
  ),
  // node-cli-stackfold — declarative `constraints` only, no `validate`
  // closures, so it also compiles from its synthesized `scaffold.json`.
  compileScaffold(
    (await import('../plugins/node-cli-stackfold/scaffold.json', { with: { type: 'json' } }))
      .default as ScaffoldDefinition,
    expressionEvaluator
  ),
  // stackfold-plugin-registry:end
]);

/**
 * Task 049/SK-ADR-005 (ARCH-002): every CLI command below now receives this
 * composite, not the raw `StaticPluginRegistry` — built-ins plus whatever
 * the user registered externally via `stackfold plugin register`, with
 * built-ins always winning an id collision (`CompositePluginRegistry`'s own
 * header comment). `list.ts`/`info.ts`/`init.ts` never know the difference;
 * `plugin.ts`'s own `register`/`unregister`/`list` subcommands talk to the
 * `DynamicPluginRegistry`'s config-handling helpers directly, not through
 * this composite.
 */
const dynamicRegistry = new DynamicPluginRegistry({
  evaluator: expressionEvaluator,
  cwd: () => process.cwd(),
  stderr: (line) => console.error(line),
});
const registry = new CompositePluginRegistry([staticRegistry, dynamicRegistry], {
  stderr: (line) => console.error(line),
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { version: string };

const program = new Command();

program
  .name('stackfold')
  .description('Stack-agnostic scaffolding CLI with a plugin-based generator system.')
  .version(version);

// commander 15 accepts one short flag per option, so the `-v` alias is a second
// option that reuses the built-in version handler. `-v` is therefore reserved
// at the root: a future subcommand `-v` would need `enablePositionalOptions()`.
program.addOption(new Option('-v', 'output the version number (same as -V)'));
// commander's typings expose `on` but not `emit`; Command extends EventEmitter at runtime.
program.on('option:v', () => (program as unknown as EventEmitter).emit('option:version'));

registerInitCommand(program, {
  registry,
  ports: {
    prompter: new InquirerPrompter(),
    fileWriter: new NodeFileWriter(),
    processRunner: new ExecaProcessRunner(),
    // ARCH-004 / SK-ADR-006: enables rollback-on-failure by default; a user
    // can still opt out per run with `stackfold init --keep-on-failure`.
    fileRemover: new NodeFileRemover(),
  },
  opener: new NativeOpener(),
  canPrompt: () => Boolean(process.stdin.isTTY),
  cwd: () => process.cwd(),
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
});

registerListCommand(program, {
  registry,
  stdout: (line) => console.log(line),
});

registerInfoCommand(program, {
  registry,
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
});

registerScaffoldSynthCommand(program, {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
});

registerPluginCommand(program, {
  cwd: () => process.cwd(),
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
  evaluator: expressionEvaluator,
});

try {
  await program.parseAsync();
} catch (err) {
  // An expected failure in a user's plugin or plugin config needs only its
  // message. Anything else is a bug and keeps its stack trace.
  if (!(err instanceof ExternalPluginError)) throw err;
  // The plugin may have left a timer or a server open before it threw, so exit
  // explicitly, but only once the message is written: stderr can be a pipe.
  process.stderr.write(`${err.message}\n`, () => process.exit(1));
}
