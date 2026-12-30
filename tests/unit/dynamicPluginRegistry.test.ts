import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  DynamicPluginRegistry,
  ExternalPluginError,
  loadPluginFromSource,
  realImportSource,
  type PluginConfigEntry,
  type PluginConfigStore,
  type PluginKind,
} from '../../src/infra/dynamicPluginRegistry.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import type { ScaffoldDefinition } from '../../src/core/authoring.js';

// Fixture directories/filepaths below are built via `node:path`'s own
// `resolve()`, not hardcoded POSIX string literals — `loadPluginFromSource()`
// resolves a local source against `baseDir` using the same `resolve()`, which
// normalizes to a drive-letter/backslash form on Windows. Hardcoding
// `/base/...`-style literals here would assert against a shape `resolve()`
// never actually produces on this platform.
const evaluator = new JsonLogicExpressionEvaluator();

const BASE_DIR = resolvePath('/base');
const ELSEWHERE_DIR = resolvePath('/elsewhere');
const HOME_DIR = resolvePath('/home');
const PROJ_DIR = resolvePath('/proj');

function validDefinition(id: string): ScaffoldDefinition {
  return {
    id,
    description: `${id} description`,
    questions: [{ id: 'appName', message: 'App name?', type: 'input', default: 'App' }],
    steps: [{ action: 'writeFile', params: { path: 'README.md', content: '{{appName}}' } }],
  };
}

function brokenDefinitionUnknownAction(id: string): ScaffoldDefinition {
  return {
    id,
    description: `${id} description`,
    questions: [],
    steps: [{ action: 'thisActionDoesNotExist', params: {} }],
  };
}

/** SYNTH-002 fail-fast case: a `constraints` with a `minLength` the interpreter itself rejects (negative value). */
function brokenDefinitionMalformedConstraints(id: string): ScaffoldDefinition {
  return {
    id,
    description: `${id} description`,
    questions: [
      {
        id: 'appName',
        message: 'App name?',
        type: 'input',
        constraints: { minLength: { value: -1, message: 'bad' } },
      },
    ],
    steps: [],
  };
}

/** In-memory fake of `PluginConfigStore` — no real disk I/O. */
function fakeConfigStore(
  levels: Partial<Record<'global' | 'project', { filepath: string; entries: Record<string, PluginConfigEntry> }>>
): PluginConfigStore {
  const writable = { ...levels };
  return {
    async findExistingFilepath(level) {
      return writable[level]?.filepath;
    },
    async resolveWriteFilepath(level, cwd) {
      return writable[level]?.filepath ?? resolvePath(cwd, '.fake-config.json');
    },
    async readEntries(filepath) {
      for (const level of Object.values(writable)) {
        if (level?.filepath === filepath) return { ...level.entries };
      }
      return {};
    },
    async writeEntries(filepath, entries) {
      for (const key of Object.keys(writable) as Array<'global' | 'project'>) {
        if (writable[key]?.filepath === filepath) {
          writable[key] = { filepath, entries };
          return;
        }
      }
    },
  };
}

function fakeImporter(definitions: Record<string, ScaffoldDefinition>, calls: string[]) {
  return async (resolvedSource: string, _kind: PluginKind) => {
    calls.push(resolvedSource);
    const definition = definitions[resolvedSource];
    if (!definition) throw new Error(`no fake module registered for "${resolvedSource}"`);
    return { default: definition };
  };
}

describe('loadPluginFromSource', () => {
  it('imports, compiles and smoke-tests a scaffold-module source, returning the resulting StackfoldPlugin', async () => {
    const calls: string[] = [];
    const goodPath = resolvePath(BASE_DIR, 'good.js');
    const importSource = fakeImporter({ [goodPath]: validDefinition('good') }, calls);

    const plugin = await loadPluginFromSource('good.js', 'scaffold-module', BASE_DIR, evaluator, importSource);

    expect(plugin.id).toBe('good');
    expect(calls).toEqual([goodPath]);
  });

  it('resolves a local source relative to baseDir, not process.cwd()', async () => {
    const calls: string[] = [];
    const nestedPath = resolvePath(ELSEWHERE_DIR, 'nested/good.json');
    const importSource = fakeImporter({ [nestedPath]: validDefinition('good') }, calls);

    await loadPluginFromSource('nested/good.json', 'scaffold-json', ELSEWHERE_DIR, evaluator, importSource);

    expect(calls).toEqual([nestedPath]);
  });

  it('passes an npm-package source straight through, unresolved against baseDir', async () => {
    const calls: string[] = [];
    const importSource = fakeImporter({ 'some-stackfold-plugin': validDefinition('pkg') }, calls);

    await loadPluginFromSource('some-stackfold-plugin', 'npm-package', resolvePath('/irrelevant'), evaluator, importSource);

    expect(calls).toEqual(['some-stackfold-plugin']);
  });

  it('throws the real underlying error when the import itself fails', async () => {
    const importSource = async () => {
      throw new Error('ENOENT: no such file');
    };

    await expect(
      loadPluginFromSource('missing.js', 'scaffold-module', BASE_DIR, evaluator, importSource)
    ).rejects.toThrow(/ENOENT/);
  });

  it('throws a real error when the smoke test fails (unknown action)', async () => {
    const calls: string[] = [];
    const brokenPath = resolvePath(BASE_DIR, 'broken.js');
    const importSource = fakeImporter({ [brokenPath]: brokenDefinitionUnknownAction('broken') }, calls);

    await expect(
      loadPluginFromSource('broken.js', 'scaffold-module', BASE_DIR, evaluator, importSource)
    ).rejects.toThrow(/thisActionDoesNotExist/);
  });

  // SYNTH-002 acceptance criterion 3 (.agents/specs/
  // synth-002-declarative-validation.md): malformed "constraints" fails at
  // register time too — compileScaffold() throws synchronously (eager
  // compilation, core/authoring.ts), well before any smoke test or
  // questions() call.
  it('throws a real error when a question declares malformed "constraints" (SYNTH-002)', async () => {
    const calls: string[] = [];
    const brokenPath = resolvePath(BASE_DIR, 'broken-constraints.js');
    const importSource = fakeImporter(
      { [brokenPath]: brokenDefinitionMalformedConstraints('broken-constraints') },
      calls
    );

    await expect(
      loadPluginFromSource('broken-constraints.js', 'scaffold-module', BASE_DIR, evaluator, importSource)
    ).rejects.toThrow(/minLength/);
  });

  // SYNTH-001 / SK-ADR-009 Decision 7 (D8) — the ergonomics guard: a
  // `scaffold-json` carrying a non-empty `$synth.droppedClosures` is
  // rejected BEFORE compileScaffold() ever runs, with a message naming the
  // module to register instead (or how to re-synth, when no module was
  // emitted). Only `scaffold-json` is affected — `scaffold-module` and
  // `npm-package` never go through this check at all.
  describe('D8 guard — $synth.droppedClosures on a scaffold-json source', () => {
    function fakeImporterReturning(definition: unknown) {
      return async () => ({ default: definition });
    }

    it('rejects a scaffold.json with $synth.droppedClosures and a module hint, naming that module', async () => {
      const marked = {
        ...validDefinition('marked'),
        $synth: { droppedClosures: ['questions.name.validate'], module: 'scaffold.js' },
      };
      const importSource = fakeImporterReturning(marked);

      await expect(
        loadPluginFromSource('marked.json', 'scaffold-json', BASE_DIR, evaluator, importSource)
      ).rejects.toThrow(/scaffold\.js/);
    });

    it('rejects a scaffold.json with $synth.droppedClosures and no module hint, pointing at re-running synth', async () => {
      const marked = {
        ...validDefinition('marked-no-module'),
        $synth: { droppedClosures: ['questions.name.validate'] },
      };
      const importSource = fakeImporterReturning(marked);

      await expect(
        loadPluginFromSource('marked.json', 'scaffold-json', BASE_DIR, evaluator, importSource)
      ).rejects.toThrow(/--no-emit-js|scaffold synth/);
    });

    it('a scaffold.json with no $synth key at all is completely unaffected', async () => {
      const unmarked = validDefinition('unmarked');
      const importSource = fakeImporterReturning(unmarked);

      const plugin = await loadPluginFromSource('unmarked.json', 'scaffold-json', BASE_DIR, evaluator, importSource);
      expect(plugin.id).toBe('unmarked');
    });

    it('a scaffold.json with an empty $synth.droppedClosures array is unaffected (nothing was actually dropped)', async () => {
      const emptyMarker = { ...validDefinition('empty-marker'), $synth: { droppedClosures: [] } };
      const importSource = fakeImporterReturning(emptyMarker);

      const plugin = await loadPluginFromSource('empty-marker.json', 'scaffold-json', BASE_DIR, evaluator, importSource);
      expect(plugin.id).toBe('empty-marker');
    });

    it('the guard never applies to scaffold-module or npm-package sources, even carrying the same marker', async () => {
      const marked = {
        ...validDefinition('marked-module'),
        $synth: { droppedClosures: ['questions.name.validate'], module: 'scaffold.js' },
      };
      const importSource = fakeImporterReturning(marked);

      const plugin = await loadPluginFromSource('marked.js', 'scaffold-module', BASE_DIR, evaluator, importSource);
      expect(plugin.id).toBe('marked-module');
    });

    it('compileScaffold() itself still accepts (ignores) a plain object carrying an extraneous $synth key', async () => {
      const { compileScaffold } = await import('../../src/core/authoring.js');
      const marked = { ...validDefinition('ignored-key'), $synth: { droppedClosures: [], module: 'scaffold.js' } };

      expect(() => compileScaffold(marked as unknown as ScaffoldDefinition, evaluator)).not.toThrow();
    });
  });
});

describe('DynamicPluginRegistry', () => {
  it('resolve(): returns undefined when the id is registered at neither level', async () => {
    const registry = new DynamicPluginRegistry({
      evaluator,
      cwd: () => PROJ_DIR,
      configStore: fakeConfigStore({}),
    });

    await expect(registry.resolve('nope')).resolves.toBeUndefined();
  });

  it('resolve(): imports and returns only the one requested entry, never the others (real laziness)', async () => {
    const calls: string[] = [];
    const aPath = resolvePath(HOME_DIR, 'a.json');
    const bPath = resolvePath(HOME_DIR, 'b.json');
    const importSource = fakeImporter({ [aPath]: validDefinition('a'), [bPath]: validDefinition('b') }, calls);
    const registry = new DynamicPluginRegistry({
      evaluator,
      cwd: () => PROJ_DIR,
      importSource,
      configStore: fakeConfigStore({
        global: {
          filepath: resolvePath(HOME_DIR, '.stackfoldrc.json'),
          entries: { a: { source: 'a.json', kind: 'scaffold-json' }, b: { source: 'b.json', kind: 'scaffold-json' } },
        },
      }),
    });

    const plugin = await registry.resolve('a');

    expect(plugin?.id).toBe('a');
    expect(calls).toEqual([aPath]);
  });

  it('list(): materializes every registered entry across both levels', async () => {
    const calls: string[] = [];
    const aPath = resolvePath(HOME_DIR, 'a.json');
    const bPath = resolvePath(PROJ_DIR, 'b.json');
    const importSource = fakeImporter({ [aPath]: validDefinition('a'), [bPath]: validDefinition('b') }, calls);
    const registry = new DynamicPluginRegistry({
      evaluator,
      cwd: () => PROJ_DIR,
      importSource,
      configStore: fakeConfigStore({
        global: { filepath: resolvePath(HOME_DIR, '.stackfoldrc.json'), entries: { a: { source: 'a.json', kind: 'scaffold-json' } } },
        project: {
          filepath: resolvePath(PROJ_DIR, '.stackfold-pluginsrc.json'),
          entries: { b: { source: 'b.json', kind: 'scaffold-json' } },
        },
      }),
    });

    const plugins = await registry.list();

    expect(plugins.map((p) => p.id).sort()).toEqual(['a', 'b']);
  });

  it('list(): omits a broken entry with a stderr warning instead of throwing, and keeps the healthy ones', async () => {
    const calls: string[] = [];
    const goodPath = resolvePath(HOME_DIR, 'good.json');
    const brokenPath = resolvePath(HOME_DIR, 'broken.json');
    const importSource = fakeImporter(
      { [goodPath]: validDefinition('good'), [brokenPath]: brokenDefinitionUnknownAction('broken') },
      calls
    );
    const stderr: string[] = [];
    const registry = new DynamicPluginRegistry({
      evaluator,
      cwd: () => PROJ_DIR,
      importSource,
      stderr: (l) => stderr.push(l),
      configStore: fakeConfigStore({
        global: {
          filepath: resolvePath(HOME_DIR, '.stackfoldrc.json'),
          entries: {
            good: { source: 'good.json', kind: 'scaffold-json' },
            broken: { source: 'broken.json', kind: 'scaffold-json' },
          },
        },
      }),
    });

    const plugins = await registry.list();

    expect(plugins.map((p) => p.id)).toEqual(['good']);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/broken/);
  });

  it('resolve(): an entry that fails to load throws ExternalPluginError on one line, with the original as cause', async () => {
    const cause = new Error('first line\r\n  second line\nthird line');
    const registry = new DynamicPluginRegistry({
      evaluator,
      cwd: () => PROJ_DIR,
      importSource: async () => {
        throw cause;
      },
      configStore: fakeConfigStore({
        project: {
          filepath: resolvePath(PROJ_DIR, '.stackfold-pluginsrc.json'),
          entries: { broken: { source: './broken.js', kind: 'scaffold-module' } },
        },
      }),
    });

    const error = await registry.resolve('broken').catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ExternalPluginError);
    expect((error as ExternalPluginError).message).toBe(
      'stackfold: external plugin "broken" (./broken.js) is registered but failed to load: ' +
        'first line second line third line'
    );
    expect((error as ExternalPluginError).cause).toBe(cause);
  });

  it('resolve() and list(): an error from the config store passes through untouched', async () => {
    const failure = new TypeError('not an expected failure');
    const registry = new DynamicPluginRegistry({
      evaluator,
      cwd: () => PROJ_DIR,
      configStore: {
        ...fakeConfigStore({}),
        findExistingFilepath: async () => {
          throw failure;
        },
      },
    });

    await expect(registry.resolve('any')).rejects.toBe(failure);
    await expect(registry.list()).rejects.toBe(failure);
  });

  it('a project-level id collides with a global-level id: the project entry wins', async () => {
    const calls: string[] = [];
    const globalSharedPath = resolvePath(HOME_DIR, 'shared.json');
    const projectSharedPath = resolvePath(PROJ_DIR, 'shared.json');
    const importSource = fakeImporter(
      { [globalSharedPath]: validDefinition('shared'), [projectSharedPath]: validDefinition('shared') },
      calls
    );
    const registry = new DynamicPluginRegistry({
      evaluator,
      cwd: () => PROJ_DIR,
      importSource,
      configStore: fakeConfigStore({
        global: {
          filepath: resolvePath(HOME_DIR, '.stackfoldrc.json'),
          entries: { shared: { source: 'shared.json', kind: 'scaffold-json' } },
        },
        project: {
          filepath: resolvePath(PROJ_DIR, '.stackfold-pluginsrc.json'),
          entries: { shared: { source: 'shared.json', kind: 'scaffold-json' } },
        },
      }),
    });

    await registry.resolve('shared');

    expect(calls).toEqual([projectSharedPath]);
  });
});

describe('realImportSource — scaffold-module (HALL-017, real import, no double)', () => {
  // A literal `import()` inside a vitest worker is resolved by vite's runner,
  // never by Node's resolver, so this runs the real `loadPluginFromSource` +
  // `realImportSource` in a real child `node` process (through `tsx`, as
  // `npm run dev` does) against a real directory tree under the OS temp dir.
  it('loads a scaffold.js whose external "stackfold/authoring" import cannot resolve from its own directory', async () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
    const registryUrl = pathToFileURL(join(repoRoot, 'src/infra/dynamicPluginRegistry.ts')).href;
    const evaluatorUrl = pathToFileURL(join(repoRoot, 'src/infra/expressionEvaluator.ts')).href;
    const script = `
      import { loadPluginFromSource, realImportSource } from ${JSON.stringify(registryUrl)};
      import { JsonLogicExpressionEvaluator } from ${JSON.stringify(evaluatorUrl)};
      const plugin = await loadPluginFromSource('scaffold.js', 'scaffold-module', process.argv[1], new JsonLogicExpressionEvaluator(), realImportSource);
      console.log('LOADED:' + plugin.id);
    `;

    // The shape `scaffold synth` emits: `packages: 'external'` leaves the bare
    // specifier in place. The directory has no node_modules in any ancestor,
    // like a plugin next to a globally-installed CLI.
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'stackfold-registry-authoring-')));
    try {
      await writeFile(join(dir, 'package.json'), '{"type":"module"}\n', 'utf8');
      await writeFile(
        join(dir, 'scaffold.js'),
        [
          "import { defineScaffold, file } from 'stackfold/authoring';",
          'export default defineScaffold({',
          "  id: 'hall-017-registry',",
          "  description: 'external authoring import',",
          "  questions: [{ id: 'name', message: 'Name', type: 'input', default: 'x', validate: (v) => (v ? true : 'required') }],",
          "  steps: [file('README.md', '{{name}}')],",
          '});',
          '',
        ].join('\n'),
        'utf8'
      );

      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script, dir],
        { cwd: repoRoot, encoding: 'utf8' }
      );

      expect(stdout).toContain('LOADED:hall-017-registry');
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});
