import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runPluginList, runPluginRegister, runPluginUnregister, type PluginCommandDependencies } from '../../src/cli/commands/plugin.js';
import { runList } from '../../src/cli/commands/list.js';
import { runInit, type InitCommandDependencies } from '../../src/cli/commands/init.js';
import { CompositePluginRegistry } from '../../src/infra/compositePluginRegistry.js';
import { DynamicPluginRegistry } from '../../src/infra/dynamicPluginRegistry.js';
import { StaticPluginRegistry } from '../../src/infra/pluginLoader.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import { NodeFileWriter } from '../../src/infra/fs.js';
import { ExecaProcessRunner } from '../../src/infra/processRunner.js';
import type { ProcessRunner } from '../../src/core/ports.js';
import { compileScaffold } from '../../src/core/authoring.js';
import pluginScaffoldDefinition from '../../src/plugins/plugin-scaffold/scaffold.js';

/**
 * Split out of `external-plugin-registration.test.ts` (ARCH-003 follow-up,
 * Windows EBUSY fix -- see the big comment inside the test below for the
 * full root-cause history). These tests are heavy enough -- a real copy of
 * the built package, real isolated `node` subprocesses for `scaffold synth`
 * -- to deserve their own file and their own generous per-test timeout,
 * instead of sharing blast radius and slowing down the three lighter
 * hand-written-`scaffold.json` tests that stayed behind in the original file.
 *
 * This repo's own root -- so a `scaffold.ts` generated into an arbitrary
 * tmpdir (outside this repo entirely) can really resolve `import ... from
 * 'stackfold/authoring'` the same way a real npm consumer's installed
 * package would: via a `node_modules/stackfold` entry a normal directory
 * walk finds, resolved through the real `package.json` "exports" map
 * (ARCH-003 Decision 2), against the real built `dist/` -- requires
 * `npm run build` to have run at least once (same precondition
 * `scripts/e2e-plugin-scaffold-playground.mjs` has, just via a plain copy
 * instead of a full `npm pack`+install, since this is the fast
 * integration tier, not that script's slow real-tarball acceptance tier).
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const execFileAsync = promisify(execFile);

/** Source maps and type declarations: neither Node nor `tsx` loads them. */
const NOT_LOADED_AT_RUNTIME = /\.(?:map|d\.[cm]?ts)$/;

/**
 * Installs just enough of a real `node_modules/stackfold` for the
 * self-referencing `import ... from 'stackfold/authoring'` in a
 * plugin-scaffold-generated `scaffold.ts` to resolve from an arbitrary
 * `installDir` -- a minimal `package.json` carrying only the real
 * "exports" map (ARCH-003 Decision 2), plus a real *copy* of the actually
 * built `dist/` output. A copy, not a symlink/junction to this
 * live, currently-running repo: two separate real Windows runs each hit a
 * different `EBUSY`/cleanup failure tied to the junction that no amount
 * of retry tuning resolved. A plain copied directory has no link to
 * anything still in use and is removed exactly like any other temp file.
 *
 * ARCH-006 slice A / SK-ADR-011 Decision 5: `dist/authoring/index.js` now
 * also re-exports `fragment.ts`, which imports `core/authoring.js` at
 * runtime (not just its types) -- loading it evaluates that module's own
 * top-level `import Handlebars from 'handlebars'`. Confirmed by actually
 * walking the real compiled import graph of `dist/authoring/index.js`
 * (10 files, 2 bare packages reached: `handlebars` and `zod` -- no
 * `json-logic-js`; `ExpressionEvaluator` is only ever a *type* import along
 * that path, erased by `tsc`). `zod` alone no longer suffices: a
 * `scaffold.ts` fixture that reaches `mountFragment`/`composeFragments`
 * would otherwise fail to resolve `handlebars` from inside the copied
 * `node_modules/stackfold/dist` tree.
 *
 * Copying many small files is by far the slowest part of these tests, so it
 * happens once for the whole file and leaves out what never runs: source
 * maps, type declarations, and `zod/src`, which zod's own "exports" reach
 * only through its `@zod/source` condition, never set here.
 */
async function installStackfoldAuthoringPackage(installDir: string): Promise<void> {
  const pkgDir = join(installDir, 'node_modules', 'stackfold');
  await mkdir(pkgDir, { recursive: true });
  // The real "exports" map, not a copy of it: a subpath missing there must fail here too.
  const { exports } = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8')) as { exports: unknown };
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: 'stackfold', type: 'module', exports }), 'utf8');
  const zodSources = join(REPO_ROOT, 'node_modules', 'zod', 'src');
  const filter = (source: string) => source !== zodSources && !NOT_LOADED_AT_RUNTIME.test(source);
  await cp(join(REPO_ROOT, 'dist'), join(pkgDir, 'dist'), { recursive: true, filter });
  for (const dependency of ['zod', 'handlebars']) {
    await cp(join(REPO_ROOT, 'node_modules', dependency), join(installDir, 'node_modules', dependency), { recursive: true, filter });
  }
}

/**
 * Imports `specifier` from `dir` in plain Node and returns the file it resolved to. Without the CLI on purpose:
 * its fallback to its own stackfold would hide a package, or a subpath of the "exports" map, that is missing.
 */
async function importInPlainNode(specifier: string, dir: string): Promise<string> {
  const script = `await import('${specifier}'); console.log(import.meta.resolve('${specifier}'));`;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8' });
  return fileURLToPath(stdout.trim());
}

/** A new temporary directory, as the long path a child process reports (Windows may hand out an 8.3 short one). */
async function makeTempRoot(): Promise<string> {
  return realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-external-plugin-scaffold-')));
}

/** Each test's own directory: everything a test writes, the project config included, stays in it. */
let projectDir: string;
const evaluator = new JsonLogicExpressionEvaluator();

afterEach(async () => {
  await removeWithRetry(projectDir);
});

function pluginDeps(): PluginCommandDependencies & { stdoutLines: string[]; stderrLines: string[] } {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    cwd: () => projectDir,
    evaluator,
    stdout: (l) => stdoutLines.push(l),
    stderr: (l) => stderrLines.push(l),
    stdoutLines,
    stderrLines,
  };
}

/**
 * Windows-safe recursive removal -- see `external-plugin-registration.test.ts`'s
 * own copy of this helper for the full real-Windows retry history.
 * Duplicated here (not shared via a helper module) to keep each
 * integration test file standalone and independently readable.
 */
async function removeWithRetry(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function compositeRegistry() {
  const staticRegistry = new StaticPluginRegistry([]);
  const dynamicRegistry = new DynamicPluginRegistry({ evaluator, cwd: () => projectDir });
  return new CompositePluginRegistry([staticRegistry, dynamicRegistry]);
}

describe('external plugin — plugin-scaffold-authored (ARCH-003 follow-up)', () => {
  // The installed package, shared by these tests and only read by them. Each project directory sits below it, so Node
  // finds this `node_modules` by walking up, as it does from a subdirectory of any real project.
  let packageRoot: string;
  const ownCopyOf = (...path: string[]) => join(packageRoot, 'node_modules', 'stackfold', 'dist', ...path);

  beforeAll(async () => {
    packageRoot = await makeTempRoot();
    await installStackfoldAuthoringPackage(packageRoot);
  }, 60000);

  afterAll(async () => {
    await removeWithRetry(packageRoot);
  }, 60000);

  beforeEach(async () => {
    projectDir = await mkdtemp(join(packageRoot, 'project-'));
  });

  it(
    'plugin-scaffold generates a standalone, no-checkout plugin that can itself be registered and unregistered',
    async () => {
      const pluginId = 'hello-from-plugin-scaffold';
      // directory === pluginId, by design (ARCH-003 Decision 3's confirmed convention).
      const targetDir = join(projectDir, pluginId);

      const realProcessRunner = new ExecaProcessRunner();
      // Hybrid ProcessRunner (Windows EBUSY root-caused via a real Windows
      // run -- two earlier theories here were tried and ruled out by real
      // evidence; see below): the `stackfold scaffold synth <pluginId>`
      // step shells out to a REAL node subprocess running this repo's own
      // built `dist/cli/index.js` -- never `runScaffoldSynth()` in-process,
      // and never a bare `stackfold` command (this test runs inside the
      // repo's own `node_modules` context, which has no global/linked
      // `stackfold` bin on PATH; that specific gap -- an npm consumer's
      // *installed* bin resolving from PATH -- is what
      // `scripts/e2e-plugin-scaffold-playground.mjs` already proves
      // separately, against a real packed tarball). The two `node -e`
      // `postWrite`/`postInit` hook steps (plugin-scaffold's own
      // `scaffold.ts`) stay intercepted and re-implemented in-process below
      // -- they never dynamically `import()` anything under `projectDir`
      // (one is an `fs.existsSync` check, the other a `console.log`), so
      // there is nothing for them to hold onto.
      //
      // Root-cause history (two ruled-out theories, kept here so a future
      // reader doesn't re-try them): (1) a real `node -e` child's cwd
      // sitting inside `projectDir` while `runHookCommand` omits `cwd`
      // (`core/authoring.ts`'s header comment) -- plausible, but
      // intercepting both `node -e` steps so NO real child ever ran with
      // that cwd made no difference on a real Windows run, ruling it out.
      // (2) `tsImport()` (`tsx/esm/api`, used by the in-process
      // `runScaffoldSynth()` to load `scaffold.ts` and, through its own
      // `import 'stackfold/authoring'`, the whole copied
      // `node_modules/stackfold/dist` tree) never calling the `unregister()`
      // its own `register()` hands back, leaving its ESM loader hooks
      // registered for the rest of the process's life -- also plausible,
      // also tried (`register()` + `.import()` + explicit `.unregister()`
      // in `scaffoldSynth.ts`), also made no difference on a real Windows
      // run. That same run, with a diagnostic wait inserted right before
      // this file's shared `afterEach` cleanup (15s, then 50s), STILL
      // failed identically -- ruling out "transient, just needs more time"
      // (antivirus/OS scan settling) too: whatever holds the directory is
      // held for the process's whole remaining life, not released by
      // waiting.
      //
      // What actually fits every real-Windows data point: the ONE thing
      // that's different about this step, versus the otherwise-identical
      // `tests/integration/scaffold-synth-cli.test.ts` (which also
      // `tsImport()`s a `scaffold.ts` under its own tmpdir, then `rm()`s
      // that tmpdir right after, with no retry at all, and never fails) --
      // is running that import *in the very same long-lived Vitest worker
      // process* that then tries to delete the directory, for a MUCH
      // larger import graph (the whole copied `dist/` + `zod`, not two
      // small fixture files). A real `stackfold scaffold synth` invocation
      // is its own OS process that exits completely before a user's shell
      // ever gets to delete anything -- so running it as a real, separate
      // `node` child process here (not in-process) reproduces that same
      // guarantee: whatever Windows-side state the import left behind is
      // released when the child exits, deterministically, well before this
      // test's own `afterEach` runs.
      const hybridProcessRunner: ProcessRunner = {
        async run(command, args, options) {
          if (command === 'stackfold' && args[0] === 'scaffold' && args[1] === 'synth') {
            const cliEntry = join(REPO_ROOT, 'dist', 'cli', 'index.js');
            await realProcessRunner.run('node', [cliEntry, 'scaffold', 'synth', args[2]], options);
            return;
          }
          if (command === 'node' && args[0] === '-e') {
            const script = String(args[1] ?? '');
            // (1) postWrite fail-fast guard -- see plugin-scaffold's own
            // scaffold.ts header comment ("postWrite hook"). Re-implemented
            // here as the real fs check it performs, not a no-op: a real
            // directory/pluginId mismatch must still fail this test the
            // same way it would fail a real `stackfold init`.
            if (script.includes('after writing files, but it is missing')) {
              const expected = join(process.cwd(), pluginId, 'scaffold.ts');
              if (!existsSync(expected)) {
                throw new Error(
                  `plugin-scaffold: expected to find "${expected}" after writing files, but it is missing. This means the init directory argument did not match the pluginId answer ("${pluginId}"). Re-run: stackfold init plugin-scaffold ${pluginId}`
                );
              }
              return;
            }
            // (2) postInit "next command" banner -- purely informational
            // (`console.log`), nothing this test asserts on; safe to no-op.
            return;
          }
          await realProcessRunner.run(command, args, options);
        },
      };

      const initStdout: string[] = [];
      const initStderr: string[] = [];

      // `plugin-scaffold` is a built-in, so unlike the other tests in this
      // file (which deliberately test against zero built-ins), this one
      // registry really needs it -- same compile-from-scaffold.js wiring
      // `src/cli/index.ts` itself uses (its `validate` closures must stay
      // live, never compiled from `scaffold.json`).
      const registryWithPluginScaffold = new CompositePluginRegistry([
        new StaticPluginRegistry([compileScaffold(pluginScaffoldDefinition, evaluator)]),
        new DynamicPluginRegistry({ evaluator, cwd: () => projectDir }),
      ]);

      const initDeps: InitCommandDependencies = {
        registry: registryWithPluginScaffold,
        ports: {
          prompter: {
            ask: async () => ({
              pluginId,
              displayName: 'Hello From Plugin Scaffold',
              description: 'A plugin authored without a stackfold repo checkout, via plugin-scaffold.',
              author: 'Integration test',
            }),
          },
          fileWriter: new NodeFileWriter(),
          processRunner: hybridProcessRunner,
        },
        opener: { open: async () => {} },
        cwd: () => projectDir,
        stdout: (l) => initStdout.push(l),
        stderr: (l) => initStderr.push(l),
      };

      // `runHookCommand` steps run with no cwd override -- they inherit the
      // real invoking process's cwd -- so this test chdirs into projectDir
      // for the duration of `runInit`, the same way a real user running
      // `stackfold init plugin-scaffold <id>` from `projectDir` would.
      const originalCwd = process.cwd();
      process.chdir(projectDir);
      let initCode: number;
      try {
        initCode = await runInit('plugin-scaffold', targetDir, initDeps, { open: false });
      } finally {
        process.chdir(originalCwd);
      }

      expect(initStderr).toEqual([]);
      expect(initCode).toBe(0);

      const scaffoldTsPath = join(targetDir, 'scaffold.ts');
      const scaffoldJsonPath = join(targetDir, 'scaffold.json');
      await expect(readFile(scaffoldTsPath, 'utf8')).resolves.toContain(`id: '${pluginId}'`);
      await expect(importInPlainNode('stackfold/authoring', targetDir)).resolves.toBe(ownCopyOf('authoring', 'index.js'));
      const scaffoldJson = JSON.parse(await readFile(scaffoldJsonPath, 'utf8')) as { id: string; $synth?: unknown };
      expect(scaffoldJson.id).toBe(pluginId);

      // SYNTH-001 / SK-ADR-009 Decision 3: a freshly generated
      // plugin-scaffold template declares zero closures (no `validate` of
      // its own), so synth-ing it must produce NEITHER a `scaffold.js` nor
      // a `$synth` key on the JSON — with or without `--no-emit-js`.
      expect(scaffoldJson.$synth).toBeUndefined();
      expect(existsSync(join(targetDir, 'scaffold.js'))).toBe(false);

      // No special early removal needed anymore: `node_modules/stackfold`
      // is now a plain copied directory (see `installStackfoldAuthoringPackage`'s
      // own comment), not a junction -- the `afterAll` above removes it like
      // any other file.

      // Register the plugin-scaffold-authored plugin for real.
      const registerDeps = pluginDeps();
      const registerCode = await runPluginRegister(scaffoldJsonPath, { project: true }, registerDeps);
      expect(registerDeps.stderrLines).toEqual([]);
      expect(registerCode).toBe(0);

      const pluginListDeps = pluginDeps();
      await runPluginList(pluginListDeps);
      expect(pluginListDeps.stdoutLines.join('\n')).toMatch(new RegExp(`${pluginId}.*. resolves`));

      const listStdout: string[] = [];
      await runList({ registry: compositeRegistry(), stdout: (l) => listStdout.push(l) });
      expect(listStdout.join('\n')).toContain(pluginId);

      // Unregister it.
      const unregisterDeps = pluginDeps();
      const unregisterCode = await runPluginUnregister(pluginId, { project: true }, unregisterDeps);
      expect(unregisterCode).toBe(0);

      const pluginListAfter = pluginDeps();
      await runPluginList(pluginListAfter);
      expect(pluginListAfter.stdoutLines.join('\n')).not.toContain(pluginId);

      const listStdoutAfter: string[] = [];
      await runList({ registry: compositeRegistry(), stdout: (l) => listStdoutAfter.push(l) });
      expect(listStdoutAfter.join('\n')).not.toContain(pluginId);

    },
    // A real `synth` pass in a child process; generous since it varies
    // meaningfully with the load on the machine.
    60000
  );

  /**
   * ARCH-006 slice A (`.agents/specs/arch-006-plugin-composition.md`;
   * SK-ADR-011) — a `scaffold.ts` authored entirely outside this repo (no
   * `plugin-scaffold` involved this time), importing `mountFragment` from
   * `stackfold/authoring` for real, through the exact same real adapters as
   * the test above: Node's own `exports` map resolution, a real `node`
   * child process running this repo's own built `dist/cli/index.js` for
   * `scaffold synth` (`tsImport()` + real esbuild with `packages:
   * 'external'` inside that child — never faked), then real `plugin
   * register` + `init` in this Vitest worker. Proves the `__` namespace
   * separator (SK-ADR-011 Decision 3's SemVer contract) actually resolves
   * end-to-end for an external author: the mounted fragment's question id
   * and its Handlebars placeholder are both rewritten to `greet__message`,
   * the real `Prompter` answers under that exact qualified key, and the
   * written file proves the rewritten placeholder actually interpolated
   * (not just that namespacing ran without throwing — `tests/unit/
   * authoring-fragment.test.ts` already covers that in isolation, against
   * `fragment.ts` directly, never through the published barrel or a real
   * `synth`/`init` pass).
   */
  it(
    'a scaffold.ts authored outside this repo can mountFragment() via stackfold/authoring, and the __ separator resolves through a real synth + register + init',
    async () => {
      const pluginId = 'fragment-demo';
      const authorDir = join(projectDir, pluginId);
      const outputDir = join(projectDir, 'fragment-demo-output');

      await mkdir(authorDir, { recursive: true });

      // `scaffoldSynth.ts`'s own header comment documents the precondition:
      // `<dir>` must resolve under an ESM-`"type": "module"` package context,
      // or Node's own module resolution fails loudly (or silently
      // double-wraps a CommonJS-style default export). Unlike the
      // `plugin-scaffold`-authored test case above (whose `targetDir` gets a
      // real `package.json` from the generated template's own
      // `writeFile('package.json', ...)` step), this fixture is hand-authored
      // outside any scaffold template, so it must supply that same ancestor
      // `package.json` itself.
      await writeFile(
        join(authorDir, 'package.json'),
        JSON.stringify({ name: pluginId, private: true, type: 'module' }),
        'utf8'
      );

      const scaffoldTs = `
import { defineScaffold, file, mountFragment, resetFragmentNamespaceRegistry } from 'stackfold/authoring';

// Test-isolation hook (SK-ADR-011 Decision 1 / D3): this process may run
// other mountFragment() calls (this very file's own worker), so a fresh
// author module explicitly resets the namespace registry before mounting
// its own fragment, exactly as the published API documents.
resetFragmentNamespaceRegistry();

function greetingFragment() {
  return {
    questions: [{ id: 'message', message: 'Greeting message?', type: 'input' }],
    steps: [file('greeting.txt', 'Hello, {{message}}!')],
  };
}

const mounted = mountFragment(greetingFragment, undefined, { namespace: 'greet' });

export default defineScaffold({
  id: '${pluginId}',
  description: 'ARCH-006 integration fixture: authored outside this repo, composed from one mounted fragment.',
  questions: mounted.questions,
  steps: mounted.steps,
});
`;
      await writeFile(join(authorDir, 'scaffold.ts'), scaffoldTs, 'utf8');

      await expect(importInPlainNode('stackfold/authoring', authorDir)).resolves.toBe(ownCopyOf('authoring', 'index.js'));

      // Real `node` child process running this repo's own built CLI — same
      // reasoning as the hybrid runner above (a real `stackfold scaffold
      // synth` invocation is its own OS process; `tsImport()`ing the whole
      // copied `dist/` + `zod` + `handlebars` tree inside this long-lived
      // Vitest worker risks the same real-Windows EBUSY history documented
      // there).
      const realProcessRunner = new ExecaProcessRunner();
      const cliEntry = join(REPO_ROOT, 'dist', 'cli', 'index.js');
      await realProcessRunner.run('node', [cliEntry, 'scaffold', 'synth', authorDir]);

      const scaffoldJsonPath = join(authorDir, 'scaffold.json');
      const scaffoldJson = JSON.parse(await readFile(scaffoldJsonPath, 'utf8')) as {
        id: string;
        questions: Array<{ id: string }>;
        steps: Array<{ params: { content?: string } }>;
      };
      expect(scaffoldJson.id).toBe(pluginId);
      // The `__` separator (SK-ADR-011 Decision 3): both the question id and
      // the Handlebars placeholder inside the rewritten step must carry the
      // namespaced id, never the fragment-local "message".
      expect(scaffoldJson.questions.map((q) => q.id)).toEqual(['greet__message']);
      expect(scaffoldJson.steps[0]?.params.content).toBe('Hello, {{greet__message}}!');

      const registerDeps = pluginDeps();
      const registerCode = await runPluginRegister(scaffoldJsonPath, { project: true }, registerDeps);
      expect(registerDeps.stderrLines).toEqual([]);
      expect(registerCode).toBe(0);

      const initDeps: InitCommandDependencies = {
        registry: compositeRegistry(),
        ports: {
          prompter: { ask: async () => ({ greet__message: 'ARCH-006' }) },
          fileWriter: new NodeFileWriter(),
          processRunner: realProcessRunner,
        },
        opener: { open: async () => {} },
        cwd: () => projectDir,
        stdout: () => {},
        stderr: () => {},
      };

      const initCode = await runInit(pluginId, outputDir, initDeps, { open: false });
      expect(initCode).toBe(0);

      const greetingPath = join(outputDir, 'greeting.txt');
      await expect(readFile(greetingPath, 'utf8')).resolves.toContain('Hello, ARCH-006!');

      const unregisterDeps = pluginDeps();
      const unregisterCode = await runPluginUnregister(pluginId, { project: true }, unregisterDeps);
      expect(unregisterCode).toBe(0);
    },
    60000
  );

  it(
    'a scaffold.ts authored outside this repo can mount official fragments from stackfold/fragments, through a real synth + register + init',
    async () => {
      const pluginId = 'official-fragments-demo';
      const authorDir = join(projectDir, pluginId);
      const outputDir = join(projectDir, 'official-fragments-output');

      await mkdir(authorDir, { recursive: true });
      await writeFile(join(authorDir, 'package.json'), JSON.stringify({ name: pluginId, private: true, type: 'module' }), 'utf8');
      await writeFile(
        join(authorDir, 'scaffold.ts'),
        `
import { authorConstraints, defineScaffold, file, mountFragment } from 'stackfold/authoring';
import { gitignoreFragment, licenseFragment } from 'stackfold/fragments';

const license = mountFragment(
  licenseFragment,
  { when: { '!!': { var: 'author' } } },
  { namespace: 'license', inputs: { author: 'owner' } }
);
const gitignore = mountFragment(gitignoreFragment, { extra: ['coverage/'] }, { namespace: 'gitignore' });

export default defineScaffold({
  id: '${pluginId}',
  description: 'Integration fixture: composed from official fragments.',
  questions: [{ id: 'owner', message: 'Copyright holder', type: 'input', default: '', constraints: authorConstraints }],
  steps: [file('README.md', 'By {{owner}}\\n'), ...gitignore.steps, ...license.steps],
  hooks: license.hooks,
});
`,
        'utf8'
      );

      const realProcessRunner = new ExecaProcessRunner();
      await expect(importInPlainNode('stackfold/fragments', authorDir)).resolves.toBe(ownCopyOf('authoring', 'fragments', 'index.js'));
      await realProcessRunner.run('node', [join(REPO_ROOT, 'dist', 'cli', 'index.js'), 'scaffold', 'synth', authorDir]);

      const registerDeps = pluginDeps();
      const registerCode = await runPluginRegister(join(authorDir, 'scaffold.json'), { project: true }, registerDeps);
      expect(registerDeps.stderrLines).toEqual([]);
      expect(registerCode).toBe(0);

      const initStderr: string[] = [];
      const initCode = await runInit(
        pluginId,
        outputDir,
        {
          registry: compositeRegistry(),
          ports: {
            prompter: { ask: async () => ({ owner: 'Ann "Q" \\ B' }) },
            fileWriter: new NodeFileWriter(),
            processRunner: realProcessRunner,
          },
          opener: { open: async () => {} },
          cwd: () => projectDir,
          stdout: () => {},
          stderr: (l) => initStderr.push(l),
        },
        { open: false }
      );
      expect(initStderr).toEqual([]);
      expect(initCode).toBe(0);

      const license = await readFile(join(outputDir, 'LICENSE'), 'utf8');
      expect(license).toContain(`Copyright (c) ${new Date().getFullYear()} Ann "Q" \\ B\n`);
      await expect(readFile(join(outputDir, '.gitignore'), 'utf8')).resolves.toBe('node_modules/\ndist/\ncoverage/\n');
    },
    60000
  );
});

describe('external plugin — no stackfold of its own', () => {
  // Outside the shared package root above: below it, these plugins would find that copy instead of the CLI's stackfold.
  beforeEach(async () => {
    projectDir = await makeTempRoot();
  });

  it(
    'a scaffold.ts that uses the running CLI\'s own stackfold can mount fragments under ordinary namespaces the built-ins might also want',
    async () => {
      // No node_modules/stackfold here, on purpose: the plugin then shares the CLI's module instance, and with it the
      // registry of namespaces the built-in plugins already took. A local copy would have its own, empty registry.
      const pluginId = 'plain-namespaces-demo';
      const authorDir = join(projectDir, pluginId);
      await mkdir(authorDir, { recursive: true });
      await writeFile(join(authorDir, 'package.json'), JSON.stringify({ name: pluginId, private: true, type: 'module' }), 'utf8');
      // The validate closure makes `synth` emit scaffold.js, so `plugin register` and `list` mount the fragments again.
      await writeFile(
        join(authorDir, 'scaffold.ts'),
        `
import { composeFragments, defineScaffold, file, mountFragment, pluginIdSchema, toValidate } from 'stackfold/authoring';
import { gitignoreFragment, licenseFragment, tsconfigNodeFragment, vitestNodeFragment } from 'stackfold/fragments';

const eslintFragment = () => ({ questions: [], steps: [file('eslint.config.js', 'export default [];\\n')] });
const composed = composeFragments(
  mountFragment(vitestNodeFragment, { include: ['tests/**/*.test.ts'] }, { namespace: 'vitest' }),
  mountFragment(licenseFragment, {}, { namespace: 'license', inputs: { author: 'name' } }),
  mountFragment(gitignoreFragment, {}, { namespace: 'gitignore' }),
  mountFragment(tsconfigNodeFragment, { target: 'ES2023' }, { namespace: 'tsconfig' }),
  mountFragment(eslintFragment, undefined, { namespace: 'eslint' })
);

export default defineScaffold({
  id: '${pluginId}',
  description: 'Integration fixture: ordinary namespaces.',
  questions: [{ id: 'name', message: 'Name', type: 'input', validate: toValidate(pluginIdSchema) }],
  steps: composed.steps,
  hooks: composed.hooks,
});
`,
        'utf8'
      );
      await expect(importInPlainNode('stackfold/authoring', authorDir)).rejects.toMatchObject({
        stderr: expect.stringContaining("Cannot find package 'stackfold'"),
      });

      const env = { ...process.env, HOME: projectDir, USERPROFILE: projectDir };
      const cli = (...args: string[]) =>
        execFileAsync(process.execPath, [join(REPO_ROOT, 'dist', 'cli', 'index.js'), ...args], { cwd: projectDir, env, encoding: 'utf8' });

      await cli('scaffold', 'synth', authorDir);
      await cli('plugin', 'register', join(authorDir, 'scaffold.js'), '--project');
      const list = await cli('list');

      expect(list.stderr).toBe('');
      expect(list.stdout).toContain(pluginId);
    },
    60000
  );
});
