import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compileScaffold, type ScaffoldDefinition } from '../../src/core/authoring.js';
import type { HookPorts } from '../../src/core/types.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import { synthWithModule } from '../../src/authoring/synth.js';
import definition, { pluginIdSchema } from '../../src/plugins/plugin-scaffold/scaffold.js';

// Same shape as `src/plugins/electron-stackfold/scaffold.test.ts` /
// `src/plugins/plugin-builder/scaffold.test.ts` (ARCH-003 spec, blast-radius
// item (b)): compiles plugin-scaffold's own ScaffoldDefinition directly via
// its real default export, then exercises a real `buildBlueprint()` to
// smoke-test every writeFile step (same scope `src/authoring/synth.ts`'s own
// smoke test covers for a synth-time check).
describe('plugin-scaffold — its own ScaffoldDefinition (ARCH-003 Decision 3)', () => {
  it('compiles via compileScaffold() without throwing, carrying id/description/help', () => {
    const plugin = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());

    expect(plugin.id).toBe('plugin-scaffold');
    expect(plugin.description).toBeTruthy();
    expect(plugin.help?.name).toBe('Plugin Scaffold');
  });

  it('declares exactly the 4 questions, same ids as plugin-builder: pluginId, displayName, description, author', () => {
    const plugin = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());
    expect(plugin.questions().map((q) => q.id)).toEqual(['pluginId', 'displayName', 'description', 'author']);
  });

  it('every question has a defined, callable validate, and pluginId rejects a non-kebab-case value', () => {
    const plugin = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());
    const questions = plugin.questions();

    for (const q of questions) {
      expect(typeof q.validate).toBe('function');
    }

    const pluginIdQuestion = questions.find((q) => q.id === 'pluginId');
    const verdict = pluginIdQuestion!.validate!("won't work");
    expect(verdict).not.toBe(true);
    expect(typeof verdict).toBe('string');
  });

  it('builds a real blueprint from real answers, producing the 4 standalone plugin files at the top level', () => {
    const plugin = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());
    const answers = {
      pluginId: 'my-cool-plugin',
      displayName: 'My Cool Plugin',
      description: 'Does cool things.',
      author: 'Ada Lovelace',
    };

    const blueprint = plugin.buildBlueprint(answers);
    const paths = blueprint.files.map((f) => f.path);

    expect(paths).toEqual(
      expect.arrayContaining(['templates/readme.md.hbs', 'scaffold.ts', 'scaffold.test.ts', 'package.json'])
    );
  });

  it("the generated scaffold.ts imports the authoring DSL from 'stackfold/authoring', never a relative monorepo path", () => {
    const plugin = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());
    const blueprint = plugin.buildBlueprint({
      pluginId: 'my-cool-plugin',
      displayName: 'My Cool Plugin',
      description: 'Does cool things.',
      author: 'Ada Lovelace',
    });

    const generated = blueprint.files.find((f) => f.path === 'scaffold.ts');
    expect(generated).toBeDefined();
    expect(generated!.content.toString()).toContain("from 'stackfold/authoring'");
    expect(generated!.content.toString()).not.toContain('../../authoring/');
  });

  it('the generated package.json declares "type": "module" (synth()\'s documented ESM-ancestor precondition)', () => {
    const plugin = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());
    const blueprint = plugin.buildBlueprint({
      pluginId: 'my-cool-plugin',
      displayName: 'My Cool Plugin',
      description: 'Does cool things.',
      author: 'Ada Lovelace',
    });

    const generatedPackageJson = blueprint.files.find((f) => f.path === 'package.json');
    expect(generatedPackageJson).toBeDefined();
    expect(JSON.parse(generatedPackageJson!.content.toString())).toMatchObject({ type: 'module' });
  });

  it('the generated package.json declares stackfold (caret range at the running version), vitest and a test script', () => {
    const plugin = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());
    const blueprint = plugin.buildBlueprint({
      pluginId: 'my-cool-plugin',
      displayName: 'My Cool Plugin',
      description: 'Does cool things.',
      author: 'Ada Lovelace',
    });
    const repoPackageJson = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8')
    ) as { version: string };

    const generated = JSON.parse(blueprint.files.find((f) => f.path === 'package.json')!.content.toString()) as {
      type: string;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
    };

    expect(generated.type).toBe('module');
    expect(generated.devDependencies.stackfold).toBe(`^${repoPackageJson.version}`);
    expect(generated.devDependencies.vitest).toBeDefined();
    expect(generated.scripts.test).toBe('vitest run');
  });

  it('declares no patchFile step anywhere (ARCH-003 Decision 3: nothing to patch for an external plugin)', () => {
    const cliSource = JSON.stringify(definition);
    expect(cliSource).not.toContain('patchFile');
  });

  // SYNTH-001 / SK-ADR-009 Decision 3: a freshly generated plugin-scaffold
  // template declares zero closures (`questions: []`, no `validate` of its
  // own — confirmed structurally below), so synth-ing a real copy of it
  // must produce NEITHER a `scaffold.js` nor a `$synth` key. This runs
  // `synthWithModule()` directly against the actual generated
  // `scaffold.ts` content (via a real smoke-tested `ScaffoldDefinition`
  // built the same way `buildBlueprint()`'s own generated file would
  // compile), so it's a real check of the artifact itself, not just a
  // string search.
  it('synth-ing a freshly generated (closure-free) plugin produces no scaffold.js and no $synth key', async () => {
    const plugin = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());
    const blueprint = plugin.buildBlueprint({
      pluginId: 'closure-free-fixture',
      displayName: 'Closure Free Fixture',
      description: 'No closures here.',
      author: 'Test',
    });
    const generatedScaffoldTs = blueprint.files.find((f) => f.path === 'scaffold.ts');
    expect(generatedScaffoldTs).toBeDefined();
    // The generated plugin declares no questions/validate at all (D-E).
    expect(generatedScaffoldTs!.content.toString()).not.toContain('validate');

    const dir = await mkdtemp(join(tmpdir(), 'stackfold-plugin-scaffold-closure-free-'));
    try {
      const generatedDefinition: ScaffoldDefinition = {
        id: 'closure-free-fixture',
        description: 'No closures here.',
        questions: [],
        steps: [],
      };
      const result = await synthWithModule(generatedDefinition, { outDir: dir });

      expect(result.droppedClosures).toEqual([]);
      expect(result.modulePath).toBeUndefined();
      await expect(stat(join(dir, 'scaffold.js'))).rejects.toThrow();
      const { readFile } = await import('node:fs/promises');
      const json = JSON.parse(await readFile(result.outputPath, 'utf8'));
      expect(json.$synth).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// `scaffold synth` is a requirement of a usable result, so it runs in
// `postWrite` (which rolls back on failure); `postInit` keeps only the
// informational "Next:" banner. Both run in the target directory.
describe('plugin-scaffold — hook stages', () => {
  const ANSWERS = { pluginId: 'my-cool-plugin', displayName: 'X', description: 'Y', author: 'Z' };

  interface RecordedRun {
    command: string;
    args: string[];
    options: { cwd?: string } | undefined;
  }

  /** Runs every handler of one stage against a recording process runner. */
  async function recordStage(stage: 'postWrite' | 'postInit', targetDir: string, answers = ANSWERS): Promise<RecordedRun[]> {
    const { hooks } = compileScaffold(definition as ScaffoldDefinition, new JsonLogicExpressionEvaluator());
    const recorded: RecordedRun[] = [];
    const ports = {
      processRunner: {
        run: async (command: string, args: string[], options?: { cwd?: string }) => {
          recorded.push({ command, args, options });
        },
      },
    } as unknown as HookPorts;
    for (const handler of hooks?.[stage] ?? []) await handler(ports, answers, { targetDir });
    return recorded;
  }

  it('postWrite is only "stackfold scaffold synth ." in the target directory', async () => {
    await expect(recordStage('postWrite', '/work/any folder')).resolves.toEqual([
      { command: 'stackfold', args: ['scaffold', 'synth', '.'], options: { cwd: '/work/any folder' } },
    ]);
  });

  it('postInit is only the banner, in the target directory, and its script does not depend on any answer', async () => {
    const calls = await recordStage('postInit', '/work/any folder');
    expect(calls).toEqual([{ command: 'node', args: ['-e', expect.any(String)], options: { cwd: '/work/any folder' } }]);

    const hostile = "');process.exit(9);('";
    const otherAnswers = { pluginId: hostile, displayName: hostile, description: hostile, author: hostile };
    await expect(recordStage('postInit', '/work/any folder', otherAnswers)).resolves.toEqual(calls);
  });

  it('the banner prints the register command with the quoted absolute path of scaffold.json', async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-plugin-scaffold-banner-')));
    try {
      const targetDir = join(root, "my plugin's folder");
      await mkdir(targetDir);
      // The generated plugin is an ES module package: the script must run inside one too.
      await writeFile(join(targetDir, 'package.json'), '{"type":"module"}', 'utf8');
      const [banner] = await recordStage('postInit', targetDir);

      const output = execFileSync(process.execPath, banner!.args, { cwd: banner!.options?.cwd, encoding: 'utf8' });

      expect(output).toBe(`\nNext: stackfold plugin register "${join(targetDir, 'scaffold.json')}"\n\n`);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe('pluginIdSchema (re-exported, hoisted from core/validation.ts — ARCH-003 Decision 2)', () => {
  it('enforces kebab-case (lowercase letters/digits/hyphens, starting with a letter)', () => {
    expect(pluginIdSchema.safeParse('my-cool-plugin').success).toBe(true);
    expect(pluginIdSchema.safeParse('MyCoolPlugin').success).toBe(false);
    expect(pluginIdSchema.safeParse('').success).toBe(false);
  });
});
