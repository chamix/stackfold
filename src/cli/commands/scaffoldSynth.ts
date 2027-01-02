/**
 * `stackfold scaffold synth <dir>` (SK-ADR-003 Decision 2) — the one place
 * in the CLI allowed to load and *execute* a scaffold author's own
 * `scaffold.ts` module at command time, then hand the resulting in-memory
 * `ScaffoldDefinition` to `src/authoring/synth.ts`'s pipeline.
 *
 * `<dir>` is the directory containing the author's `scaffold.ts` (and any
 * sibling `.hbs` files it loads via `src/authoring/templateLoader.ts`). This
 * is also exactly the `outDir` handed to `src/authoring/synth.ts`'s
 * `synth()` (ARCH-003 Decision 1) — `scaffold.json` always lands beside the
 * `scaffold.ts` that produced it, independent of the invoking process's own
 * `process.cwd()`.
 *
 * Module-loading mechanism: `tsx`'s existing programmatic API,
 * `tsImport()` (`tsx/esm/api`) — `tsx` is a runtime `dependency`
 * (`^4.23.15`; also used by this repo's own `"dev": "tsx
 * src/cli/index.ts"` script) so that `scaffold synth` keeps working for a
 * plain `npm install`'d consumer, not just inside this repo's own
 * `node_modules` (PKG-001, 2026-11-01). `tsImport` itself is imported
 * dynamically inside `loadScaffoldDefinition()` below rather than at this
 * module's top level, so that starting the CLI for any other command
 * (`list`, `info`, `init`, `plugin register`, etc.) never loads `tsx` at
 * all. `tsImport()` registers tsx's ESM loader hooks just long enough to
 * resolve+execute the one specifier it's given (including that module's
 * own further imports — e.g. a scaffold's `import { file } from
 * '../../authoring/builder.js'`), then returns the resolved module
 * namespace object.
 *
 * Export convention (this task's call, documented here since the spec left
 * it open): `scaffold.ts`'s default export (falling back to a named
 * `scaffold` export) may be either a `ScaffoldDefinition` object directly,
 * or a thunk — a zero-argument function (sync or async) returning one.
 * Supporting the thunk form lets an author defer any setup (e.g. resolving
 * `import.meta.dirname` before calling `loadTemplate()`) to call time
 * rather than module-evaluation time, without requiring it.
 *
 * Resolving `stackfold/authoring` (HALL-017): a `scaffold.ts` imports the
 * authoring API by its package specifier, which Node resolves from the
 * plugin's own directory. With a global or `npx` install no `stackfold` is
 * reachable from there, so `runScaffoldSynth()` runs inside
 * `infra/authoringResolver.ts`'s `withAuthoringFallback()`: a plugin that can
 * reach its own `stackfold` keeps using it; otherwise that one specifier
 * resolves to the running CLI's authoring module (and nothing else is
 * rescued). The scope covers both imports `synth` performs (the `scaffold.ts`
 * and the verification import of the emitted `scaffold.js`); loading that
 * `scaffold.js` later is covered the same way in
 * `infra/dynamicPluginRegistry.ts`.
 *
 * Precondition (undocumented at the type level, but real): `<dir>` must
 * resolve under an ESM-`"type": "module"` package context — the same one
 * every other `.ts` file in this repository already lives under. Every
 * `src/plugins/<id>/` directory already satisfies this by inheriting the
 * repo root's own `package.json`; an external author's directory would
 * need an equivalent ancestor `package.json`. This is not enforced here,
 * since a CommonJS `scaffold.ts` can work. Most fail to load, or have their
 * default export double-wrapped and fail the structural check; only then
 * does `explainFailure()` put this requirement before the original error.
 *
 * Security / trust boundary (`.claude/knowledge/nodejs/security.md`,
 * "Untrusted code execution"): this dynamically imports and *runs*
 * arbitrary TypeScript the moment this command executes — no sandboxing is
 * added around it, deliberately. The threat model here is the same one
 * every other `ScaffoldDefinition`/`registerAction()` hook in this
 * codebase already assumes (see `core/authoring.ts`'s own header comment
 * on Handlebars templates being "a trusted, author-written template, never
 * unvalidated external input"): a scaffold author is a trusted party
 * running their own build tooling against their own `scaffold.ts`, the
 * same way they'd already trust `tsc`/`vitest`/any other dev-time tool in
 * their own repository to run arbitrary code on their behalf. `synth` is a
 * build-time tool invoked by the person *authoring* the plugin — it never
 * runs against untrusted end-user input, and nothing about this command
 * changes once `stackfold init` itself runs (which only ever consumes the
 * already-synthesized, already-committed `scaffold.json`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Command } from 'commander';
import type { ScaffoldDefinition } from '../../core/authoring.js';
import { InvalidScaffoldDefinitionError, PlaceholderProblemsError, synthWithModule } from '../../authoring/synth.js';
import { formatPlaceholderProblem } from '../placeholderProblems.js';

export interface ScaffoldSynthCommandDependencies {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/**
 * Registers the `scaffold` command group and its one `synth` subcommand —
 * additive, same pattern `registerInitCommand`/`registerListCommand`/
 * `registerInfoCommand` already establish.
 */
export function registerScaffoldSynthCommand(program: Command, deps: ScaffoldSynthCommandDependencies): void {
  const scaffoldCommand = program.command('scaffold').description('Scaffold-authoring tooling (TS → scaffold.json).');

  scaffoldCommand
    .command('synth')
    .description('Compiles a TS-authored scaffold module (scaffold.ts) into the canonical scaffold.json (+ scaffold.js when it has validate closures)')
    .argument('<dir>', 'Directory containing scaffold.ts (and any sibling .hbs files)')
    .option(
      '--no-emit-js',
      'never emit scaffold.js — degrade to a stderr warning listing dropped validate closures instead (SK-ADR-009 Decision 2)'
    )
    .action(async (dir: string, options: { emitJs: boolean }) => {
      process.exitCode = await runScaffoldSynth(dir, deps, { emitJs: options.emitJs });
    });
}

/**
 * Returns the process exit code; never throws. The whole run (loading the
 * author's `scaffold.ts` AND `synth`'s own verifying `import()` of the emitted
 * `scaffold.js`, which keeps `stackfold/authoring` external too) happens
 * inside `withAuthoringFallback()` (HALL-017): `stackfold/authoring` falls
 * back to the running CLI when the plugin directory cannot resolve it. The
 * helper is imported lazily so no other command loads it.
 */
export async function runScaffoldSynth(
  dir: string,
  deps: ScaffoldSynthCommandDependencies,
  options: { emitJs?: boolean } = {}
): Promise<number> {
  const { withAuthoringFallback } = await import('../../infra/authoringResolver.js');
  return withAuthoringFallback(() => synthWithinFallback(dir, deps, options));
}

async function synthWithinFallback(
  dir: string,
  deps: ScaffoldSynthCommandDependencies,
  options: { emitJs?: boolean }
): Promise<number> {
  const { stdout, stderr } = deps;
  const scaffoldTsPath = resolve(dir, 'scaffold.ts');
  const outDir = dirname(scaffoldTsPath);

  let definition: ScaffoldDefinition;
  try {
    definition = await loadScaffoldDefinition(scaffoldTsPath);
  } catch (err) {
    stderr(`stackfold scaffold synth: ${explainFailure(scaffoldTsPath, `failed to load "${scaffoldTsPath}": ${toMessage(err)}`)}`);
    return 1;
  }

  try {
    const result = await synthWithModule(definition, {
      outDir,
      scaffoldTsPath,
      emitJs: options.emitJs ?? true,
      stderr,
    });
    stdout(`stackfold scaffold synth: wrote ${result.outputPath}`);
    if (result.modulePath) {
      stdout(`stackfold scaffold synth: wrote ${result.modulePath}`);
      stdout(
        `stackfold scaffold synth: preserved validate closures (re-run with --no-emit-js to drop them instead): ${result.droppedClosures.join(', ')}`
      );
      stdout(
        `stackfold scaffold synth: run "stackfold plugin register ${result.modulePath}" to register it with its validate closures intact`
      );
      stdout('stackfold scaffold synth: scaffold.json is the verified artifact WITHOUT validate — register scaffold.js instead.');
    }
    return 0;
  } catch (err) {
    if (err instanceof PlaceholderProblemsError) {
      for (const problem of err.problems) stderr(formatPlaceholderProblem('scaffold synth', problem));
      return 1;
    }
    const message = toMessage(err);
    const wrongShape = err instanceof InvalidScaffoldDefinitionError;
    stderr(`stackfold scaffold synth: ${wrongShape ? explainFailure(scaffoldTsPath, message) : message}`);
    return 1;
  }
}

/**
 * Without `"type": "module"`, Node treats `scaffold.ts` as CommonJS and it
 * fails with a message that does not mention it. Not every failure in such a
 * folder comes from that, so this states the requirement and keeps `message`.
 */
function explainFailure(scaffoldTsPath: string, message: string): string {
  if (!existsSync(scaffoldTsPath)) return message;
  const missing = missingTypeModule(dirname(scaffoldTsPath));
  if (missing === undefined) return message;
  return (
    `scaffold.ts needs "type": "module" in the nearest package.json, and ${missing}. ` +
    `Original error: ${message.replace(/\s*[\r\n]+\s*/g, ' ').trim()}`
  );
}

/** Says why `"type": "module"` does not apply in `pluginDir`; `undefined` when it does, or when it cannot be known. */
function missingTypeModule(pluginDir: string): string | undefined {
  for (let dir = pluginDir; ; dir = dirname(dir)) {
    const packageJsonPath = join(dir, 'package.json');
    try {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { type?: unknown } | null;
      return packageJson?.type === 'module' ? undefined : `"${packageJsonPath}" does not declare it`;
    } catch (err) {
      // Unreadable or invalid: the original error is all there is to say.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
    if (dirname(dir) === dir) return `no package.json was found in "${pluginDir}" or any folder above it`;
  }
}

/**
 * Loads `scaffoldTsPath` via `tsImport()` and resolves its exported
 * `ScaffoldDefinition` per the convention documented in this module's
 * header comment (default export, falling back to a named `scaffold`
 * export; either value directly, or a thunk producing one).
 */
async function loadScaffoldDefinition(scaffoldTsPath: string): Promise<ScaffoldDefinition> {
  const moduleUrl = pathToFileURL(scaffoldTsPath).href;
  // Lazily imported here (not at module top level) so that starting the CLI
  // for any other command (`list`, `info`, `init`, `plugin register`, etc.)
  // never loads `tsx` at all — only `scaffold synth` actually needs it.
  const { tsImport } = await import('tsx/esm/api');
  const loaded = (await tsImport(moduleUrl, import.meta.url)) as Record<string, unknown>;

  const exported = 'default' in loaded ? loaded.default : loaded.scaffold;
  if (exported === undefined) {
    throw new Error(`"${scaffoldTsPath}" has no default export and no named "scaffold" export`);
  }

  const resolved = typeof exported === 'function' ? await (exported as () => unknown | Promise<unknown>)() : exported;
  return resolved as ScaffoldDefinition;
}

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
