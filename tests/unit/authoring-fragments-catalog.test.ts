/**
 * The official fragment catalog, published as `stackfold/fragments`: its
 * runtime export surface, what each fragment writes, how it mounts, and that
 * its templates reach `dist/`.
 *
 * Generated content is checked through the real pipeline (`compileScaffold()`
 * + `runPlugin()`, real Handlebars rendering); only the `FileWriter`,
 * `Prompter` and `ProcessRunner` ports are in-memory.
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, it } from 'vitest';
import { defineScaffold } from '../../src/authoring/builder.js';
import { mountFragment, resetFragmentNamespaceRegistry, type Fragment } from '../../src/authoring/fragment.js';
import * as catalog from '../../src/authoring/fragments/index.js';
import { compileScaffold } from '../../src/core/authoring.js';
import { runPlugin } from '../../src/core/orchestrator.js';
import type { FileWriter } from '../../src/core/ports.js';
import type { Answers, QuestionDefinition } from '../../src/core/types.js';
import { authorConstraints } from '../../src/core/validation.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';

const { gitignoreFragment, licenseFragment, tsconfigNodeFragment, vitestNodeFragment } = catalog;

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const CATALOG_SRC = join(REPO_ROOT, 'src/authoring/fragments');
const CATALOG_DIST = join(REPO_ROOT, 'dist/authoring/fragments');

beforeEach(() => {
  resetFragmentNamespaceRegistry();
});

class InMemoryFileWriter implements FileWriter {
  readonly files = new Map<string, string>();
  async ensureEmptyDir(): Promise<void> {}
  async writeFile(path: string, content: string | Buffer): Promise<void> {
    this.files.set(relative('TARGET', path).replaceAll('\\', '/'), content.toString());
  }
  async readFile(): Promise<string | undefined> {
    return undefined;
  }
  async overwriteFile(): Promise<void> {}
}

/** Runs `fragment` as a whole plugin and returns the generated files. */
async function generate(
  fragment: Fragment,
  answers: Answers = {},
  rootQuestions: QuestionDefinition[] = []
): Promise<Record<string, string>> {
  const definition = defineScaffold({
    id: 'catalog-test',
    description: 'catalog test',
    ...fragment,
    questions: [...rootQuestions, ...fragment.questions],
  });
  const writer = new InMemoryFileWriter();
  await runPlugin(compileScaffold(definition, new JsonLogicExpressionEvaluator()), 'TARGET', {
    prompter: { ask: async () => answers },
    fileWriter: writer,
    processRunner: { run: async () => {} },
  });
  return Object.fromEntries(writer.files);
}

/** Evaluates a generated `vitest.config.ts` and returns the object given to `defineConfig()`. */
function evaluateVitestConfig(source: string): { test: Record<string, unknown> } {
  const body = source.replace("import { defineConfig } from 'vitest/config';", '').replace('export default', 'return');
  return new Function('defineConfig', body)((config: unknown) => config) as { test: Record<string, unknown> };
}

function findTemplates(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return findTemplates(full);
    return entry.name.endsWith('.hbs') ? [relative(CATALOG_SRC, full)] : [];
  });
}

describe('stackfold/fragments: public surface', () => {
  it('exports exactly the four official fragments', () => {
    expect(Object.keys(catalog).sort()).toEqual([
      'gitignoreFragment',
      'licenseFragment',
      'tsconfigNodeFragment',
      'vitestNodeFragment',
    ]);
  });

  it('is published as the "./fragments" subpath, next to an unchanged "./authoring"', () => {
    const { exports } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { exports: unknown };

    expect(exports).toEqual({
      './authoring': './dist/authoring/index.js',
      './fragments': './dist/authoring/fragments/index.js',
    });
  });
});

describe('stackfold/fragments: templates', { timeout: 30_000 }, () => {
  it('reads no template when the catalog is imported, only when a fragment is used (real child process)', async () => {
    // Records every `.hbs` read through `node:fs` before the catalog is loaded, whatever helper does the reading.
    const script = `
import { createRequire, syncBuiltinESMExports } from 'node:module';
const fs = createRequire(import.meta.url)('node:fs');
const reads = [];
const original = fs.readFileSync;
fs.readFileSync = (path, ...rest) => { if (String(path).endsWith('.hbs')) reads.push(String(path)); return original(path, ...rest); };
syncBuiltinESMExports();
const catalog = await import(${JSON.stringify(pathToFileURL(join(CATALOG_SRC, 'index.ts')).href)});
const onImport = reads.length;
catalog.licenseFragment({});
const onLicense = reads.length;
catalog.gitignoreFragment({});
console.log('REPORT:' + JSON.stringify({ onImport, onLicense, onGitignore: reads.length }));
`;
    const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });

    const report = stdout.split('\n').find((line) => line.startsWith('REPORT:'));
    expect(JSON.parse(report?.slice('REPORT:'.length) ?? 'null')).toEqual({ onImport: 0, onLicense: 1, onGitignore: 2 });
  });

  it('every catalog template in src/ is copied to dist/ by the build', () => {
    if (!existsSync(join(REPO_ROOT, 'dist'))) {
      throw new Error('this test requires a built dist/: run "npm run build" first');
    }
    const templates = findTemplates(CATALOG_SRC);
    expect(templates.length).toBeGreaterThan(0);

    expect(templates.filter((template) => !existsSync(join(CATALOG_DIST, template)))).toEqual([]);
  });
});

describe('every official fragment', () => {
  const WHEN = { var: 'enabled' };
  const cases: Array<{ name: string; path: string; strategy: string | undefined; build: (when?: unknown) => Fragment }> = [
    { name: 'licenseFragment', path: 'LICENSE', strategy: undefined, build: (when) => licenseFragment({ when }) },
    { name: 'gitignoreFragment', path: '.gitignore', strategy: 'append', build: (when) => gitignoreFragment({ when }) },
    {
      name: 'vitestNodeFragment',
      path: 'vitest.config.ts',
      strategy: undefined,
      build: (when) => vitestNodeFragment({ when, include: ['tests/**/*.test.ts'] }),
    },
    {
      name: 'tsconfigNodeFragment',
      path: 'tsconfig.json',
      strategy: undefined,
      build: (when) => tsconfigNodeFragment({ when, target: 'ES2023' }),
    },
  ];

  it.each(cases)('$name writes only $path, with its documented merge strategy', ({ path, strategy, build }) => {
    const written = build().steps.map((step) => ({ action: step.action, params: step.params as Record<string, unknown> }));

    expect(written.map((step) => step.action)).toEqual(['writeFile']);
    expect(written[0]?.params.path).toBe(path);
    expect(written[0]?.params.strategy).toBe(strategy);
  });

  it.each(cases)('$name applies "when" to every step, and leaves it absent when not given', ({ build }) => {
    expect(build(WHEN).steps.map((step) => step.when)).toEqual([WHEN]);
    expect(build().steps.every((step) => !('when' in step))).toBe(true);
  });

  it.each(cases)('$name is pure: two calls give equal and independent results', ({ build }) => {
    expect(build()).toEqual(build());
    expect(build().steps).not.toBe(build().steps);
  });

  it.each(cases.filter(({ name }) => name !== 'licenseFragment'))(
    '$name asks nothing and derives nothing, so mounting it leaves its steps unchanged',
    ({ build }) => {
      const mounted = mountFragment(() => build(WHEN), undefined, { namespace: 'any' });

      expect(mounted).toEqual({ questions: [], steps: build(WHEN).steps });
    }
  );
});

describe('namespaces of the built-in plugins', () => {
  it('leave the ordinary names free: namespaces are unique per process and the CLI loads built-ins on every run', async () => {
    const pluginsDir = join(REPO_ROOT, 'src/plugins');
    const builtIns = readdirSync(pluginsDir).filter((name) => existsSync(join(pluginsDir, name, 'scaffold.ts')));
    for (const name of builtIns) {
      await import(pathToFileURL(join(pluginsDir, name, 'scaffold.ts')).href);
    }
    const isTaken = (namespace: string): boolean => {
      try {
        mountFragment(() => ({ questions: [], steps: [] }), undefined, { namespace });
        return false;
      } catch {
        return true;
      }
    };

    // Premise: the imports above really registered their namespaces in this process.
    expect(isTaken('webAppLicense')).toBe(true);
    expect(['license', 'gitignore', 'vitest', 'tsconfig', 'eslint'].filter(isTaken)).toEqual([]);
  });
});

describe('licenseFragment', () => {
  const YEAR = new Date().getFullYear();

  it('without "inputs" asks for the author under its namespace and derives the year there too', async () => {
    const mounted = mountFragment(licenseFragment, {}, { namespace: 'license' });

    expect(mounted.questions.map((question) => question.id)).toEqual(['license__author']);
    expect(mounted.questions[0]?.constraints).toEqual(authorConstraints);
    expect(mounted.hooks?.preInit?.map((step) => step.params)).toEqual([
      { from: 'license__author', to: 'license__year', transform: 'current-year' },
    ]);
    const files = await generate(mounted, { license__author: 'Ada Lovelace' });
    expect(files.LICENSE).toMatch(/^MIT License\n\nCopyright \(c\) \d{4} Ada Lovelace\n\nPermission is hereby granted/);
    expect(files.LICENSE).toContain(`Copyright (c) ${YEAR} Ada Lovelace\n`);
  });

  it('with "inputs" reuses the plugin question and asks nothing', async () => {
    const mounted = mountFragment(licenseFragment, {}, { namespace: 'license', inputs: { author: 'owner' } });

    expect(mounted.questions).toEqual([]);
    const files = await generate(mounted, { owner: 'Ada' }, [{ id: 'owner', message: 'Owner', type: 'input' }]);
    expect(files.LICENSE).toContain(`Copyright (c) ${YEAR} Ada\n`);
  });

  it('writes the author exactly as typed (LICENSE is plain text)', async () => {
    const author = 'Ann "Q" \\ B & <Co> {{year}}';
    const mounted = mountFragment(licenseFragment, {}, { namespace: 'license' });

    const files = await generate(mounted, { license__author: author });

    expect(files.LICENSE).toContain(`Copyright (c) ${YEAR} ${author}\n`);
  });

  it('"when" can read the author through its local id, so the plugin can skip a LICENSE without a holder', async () => {
    const when = { '!!': { var: 'author' } };
    const mounted = mountFragment(licenseFragment, { when }, { namespace: 'license' });

    expect(Object.keys(await generate(mounted, { license__author: '' }))).toEqual([]);
    expect(Object.keys(await generate(mounted, { license__author: 'Ada' }))).toEqual(['LICENSE']);
  });
});

describe('gitignoreFragment', () => {
  it('writes the base entries, with "extra" appended in order', async () => {
    expect((await generate(gitignoreFragment({})))['.gitignore']).toBe('node_modules/\ndist/\n');
    expect((await generate(gitignoreFragment({ extra: ['out/', '*.log'] })))['.gitignore']).toBe(
      'node_modules/\ndist/\nout/\n*.log\n'
    );
  });

  it('can share .gitignore with another contributor that also appends', async () => {
    const first = mountFragment(gitignoreFragment, {}, { namespace: 'first' });
    const second = mountFragment(gitignoreFragment, { extra: ['coverage/'] }, { namespace: 'second' });

    const files = await generate({ questions: [], steps: [...first.steps, ...second.steps] });

    expect(files['.gitignore']).toBe('node_modules/\ndist/\ncoverage/\n');
  });
});

describe('vitestNodeFragment', () => {
  it('writes a node-environment config', async () => {
    expect((await generate(vitestNodeFragment({ include: ['test/**/*.test.ts'] })))['vitest.config.ts']).toBe(
      `import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
`
    );
  });

  it('adds passWithNoTests only when it is on', async () => {
    const on = await generate(vitestNodeFragment({ include: ['tests/**/*.test.ts'], passWithNoTests: true }));
    const off = await generate(vitestNodeFragment({ include: ['tests/**/*.test.ts'], passWithNoTests: false }));

    expect(on['vitest.config.ts']).toBe(
      `import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    passWithNoTests: true,
  },
});
`
    );
    expect(off['vitest.config.ts']).not.toContain('passWithNoTests');
  });

  it('escapes "include" values: the generated module evaluates to exactly the given strings', async () => {
    const include = ["it's/**", 'back\\slash', 'double"quote', 'line\nbreak\r\u2028', "\\'", '${x}'];

    const files = await generate(vitestNodeFragment({ include }));

    expect(evaluateVitestConfig(files['vitest.config.ts'] ?? '').test).toEqual({ environment: 'node', include });
  });
});

describe('tsconfigNodeFragment', () => {
  async function tsconfig(props: catalog.TsconfigNodeFragmentProps): Promise<unknown> {
    return JSON.parse((await generate(tsconfigNodeFragment(props)))['tsconfig.json'] ?? '');
  }

  const COMMON = {
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    outDir: 'dist',
    rootDir: 'src',
    strict: true,
    esModuleInterop: true,
    forceConsistentCasingInFileNames: true,
    skipLibCheck: true,
  };

  it('by default writes a strict NodeNext config where "target" also sets "lib"', async () => {
    expect(await tsconfig({ target: 'ES2023' })).toEqual({
      compilerOptions: { ...COMMON, target: 'ES2023', lib: ['ES2023'], types: ['node'], noUncheckedIndexedAccess: true },
      include: ['src/**/*.ts'],
    });
  });

  it('honors every prop, and omits an option that is off instead of writing false', async () => {
    expect(
      await tsconfig({
        target: 'ES2022',
        types: ['node', 'electron'],
        include: ['src'],
        noUncheckedIndexedAccess: false,
        sourceMap: true,
      })
    ).toEqual({
      compilerOptions: { ...COMMON, target: 'ES2022', lib: ['ES2022'], types: ['node', 'electron'], sourceMap: true },
      include: ['src'],
    });
  });

  it('escapes string values as JSON', async () => {
    const awkward = 'a"b\\c\nd';

    expect(await tsconfig({ target: awkward, types: [awkward], include: [awkward] })).toMatchObject({
      compilerOptions: { target: awkward, lib: [awkward], types: [awkward] },
      include: [awkward],
    });
  });
});

describe('string props containing "{{" are rejected, because the content is compiled as a Handlebars template', () => {
  it.each([
    ['gitignoreFragment', 'extra', () => gitignoreFragment({ extra: ['ok/', '{{name}}/'] })],
    ['vitestNodeFragment', 'include', () => vitestNodeFragment({ include: ['{{dir}}/*.test.ts'] })],
    ['tsconfigNodeFragment', 'target', () => tsconfigNodeFragment({ target: '{{target}}' })],
    ['tsconfigNodeFragment', 'types', () => tsconfigNodeFragment({ target: 'ES2023', types: ['{{type}}'] })],
    ['tsconfigNodeFragment', 'include', () => tsconfigNodeFragment({ target: 'ES2023', include: ['{{dir}}'] })],
  ])('%s: "%s"', (fragment, prop, call) => {
    expect(call).toThrow(new RegExp(`${fragment}.*"${prop}".*\\{\\{`));
  });
});
