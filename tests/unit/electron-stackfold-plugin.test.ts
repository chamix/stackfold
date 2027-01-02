/**
 * `electron-stackfold` input validation, escaping and rendered content.
 *
 * The plugin runs through the production pipeline (`core/orchestrator.ts`'s
 * `runPlugin()`) with a stub `Prompter` that hands back fixed answers, a no-op
 * `ProcessRunner` and a small in-memory `FileWriter`. It is compiled from its
 * own `scaffold.json`, the same object the real CLI registers, with real
 * Handlebars rendering underneath.
 */
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compileScaffold, type ScaffoldDefinition } from '../../src/core/authoring.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import { runPlugin, InvalidAnswersError } from '../../src/core/orchestrator.js';
import type { FileWriter, ProcessRunner, Prompter } from '../../src/core/ports.js';
import type { Answers } from '../../src/core/types.js';
import { synth } from '../../src/authoring/synth.js';
import electronStackfoldDefinitionTs from '../../src/plugins/electron-stackfold/scaffold.js';
import electronStackfoldJson from '../../src/plugins/electron-stackfold/scaffold.json' with { type: 'json' };

const evaluator = new JsonLogicExpressionEvaluator();
const electronStackfold = compileScaffold(electronStackfoldJson as ScaffoldDefinition, evaluator);

/**
 * Minimal in-memory `FileWriter` — a port, so a fake here never stands in
 * for a third-party library or the OS (the thing `.claude/project/testing.md`
 * cares about); the file-writing *behavior under test* is `core/authoring.ts`'s
 * real Handlebars rendering and escaping, not this adapter.
 */
class InMemoryFileWriter implements FileWriter {
  readonly files = new Map<string, string>();

  async ensureEmptyDir(): Promise<void> {
    // Nothing on disk to check — every run starts from an empty map.
  }

  async writeFile(absolutePath: string, content: string | Buffer): Promise<void> {
    if (this.files.has(absolutePath)) {
      throw new Error(`InMemoryFileWriter: "${absolutePath}" already written`);
    }
    this.files.set(absolutePath, typeof content === 'string' ? content : content.toString('utf8'));
  }

  async readFile(absolutePath: string): Promise<string | undefined> {
    return this.files.get(absolutePath);
  }

  async overwriteFile(absolutePath: string, content: string): Promise<void> {
    this.files.set(absolutePath, content);
  }
}

const NOOP_PROCESS_RUNNER: ProcessRunner = { run: async () => {} };

function stubPrompter(answers: Answers): Prompter {
  return { ask: async () => answers };
}

interface RunOutcome {
  ok: true;
  files: Map<string, string>;
}
interface RunFailure {
  ok: false;
  message: string;
  files: Map<string, string>;
}

/** Runs the plugin through the real orchestrator against a fresh in-memory FileWriter. */
async function run(answers: Answers): Promise<RunOutcome | RunFailure> {
  const writer = new InMemoryFileWriter();
  try {
    await runPlugin(electronStackfold, 'TARGET', {
      prompter: stubPrompter(answers),
      fileWriter: writer,
      processRunner: NOOP_PROCESS_RUNNER,
    });
    return { ok: true, files: writer.files };
  } catch (err) {
    if (err instanceof InvalidAnswersError) {
      return { ok: false, message: err.message, files: writer.files };
    }
    throw err;
  }
}

/** Strips the common `TARGET\` (or `TARGET/`) prefix the in-memory writer's absolute paths carry. */
function relativeTree(files: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [absolutePath, content] of files) {
    const rel = absolutePath.replace(/^TARGET[\\/]/, '').split('\\').join('/');
    out.set(rel, content);
  }
  return out;
}

/** The generated tree, by relative path; fails the test if the answers are rejected. */
async function generateTree(answers: Answers): Promise<Map<string, string>> {
  const result = await run(answers);
  if (!result.ok) throw new Error(`unexpectedly rejected: ${result.message}`);
  return relativeTree(result.files);
}

const BOOL_COMBINATIONS: Array<{ includeSettings: boolean; includeSkins: boolean; includeAboutHelp: boolean }> = [
  { includeSettings: false, includeSkins: false, includeAboutHelp: false },
  { includeSettings: true, includeSkins: false, includeAboutHelp: false },
  { includeSettings: false, includeSkins: true, includeAboutHelp: false },
  { includeSettings: false, includeSkins: false, includeAboutHelp: true },
  { includeSettings: true, includeSkins: true, includeAboutHelp: false },
  { includeSettings: true, includeSkins: false, includeAboutHelp: true },
  { includeSettings: false, includeSkins: true, includeAboutHelp: true },
  { includeSettings: true, includeSkins: true, includeAboutHelp: true },
];

interface AcceptedText {
  appName: string;
  description: string;
  packageName: string;
  htmlAppName: string;
  htmlDescription: string;
}

const ACCEPTED_TEXTS: Record<string, AcceptedText> = {
  plain: {
    appName: 'MyApp',
    description: 'A plain description',
    packageName: 'myapp',
    htmlAppName: 'MyApp',
    htmlDescription: 'A plain description',
  },
  htmlSpecial: {
    appName: '"q" <b> & ok',
    description: '"d" <i> & ok',
    packageName: 'q-b-ok',
    htmlAppName: '&quot;q&quot; &lt;b&gt; &amp; ok',
    htmlDescription: '&quot;d&quot; &lt;i&gt; &amp; ok',
  },
  unicode: {
    appName: 'Café 日本語',
    description: 'Ünïcödé déscription',
    packageName: 'cafe',
    htmlAppName: 'Café 日本語',
    htmlDescription: 'Ünïcödé déscription',
  },
};

describe('electron-stackfold input (constraints + escaping)', () => {
  describe('accepted answers reach every file that shows them, escaped for its format', () => {
    for (const bools of BOOL_COMBINATIONS) {
      for (const author of ['', 'Ada Lovelace']) {
        for (const [label, text] of Object.entries(ACCEPTED_TEXTS)) {
          it(`includeSettings=${bools.includeSettings} includeSkins=${bools.includeSkins} includeAboutHelp=${bools.includeAboutHelp} author=${JSON.stringify(author)} text=${label}`, async () => {
            const { appName, description, packageName, htmlAppName, htmlDescription } = text;
            const tree = await generateTree({ appName, description, author, ...bools });

            const pkg = JSON.parse(tree.get('package.json')!);
            expect(pkg).toMatchObject({ name: packageName, productName: appName, description });
            expect(pkg.author).toBe(author === '' ? undefined : author);
            expect(pkg.license).toBe(author === '' ? undefined : 'MIT');
            expect(tree.has('LICENSE')).toBe(author !== '');

            const html = tree.get('src/renderer/index.html')!;
            expect(html).toContain(`<title>${htmlAppName}</title>`);
            expect(html).toContain(`<h1>${htmlAppName}</h1>\n      <p>${htmlDescription}</p>`);
            expect(tree.get('README.md')!.startsWith(`# ${appName}\n\n${description}\n\n`)).toBe(true);

            // A JSON string is also a valid double-quoted YAML scalar.
            expect(tree.get('electron-builder.yml')).toContain(
              `appId: "com.${packageName}.app"\nproductName: ${JSON.stringify(appName)}\n`
            );
          });
        }
      }
    }
  });

  describe('rejected answers: the exact message, and no file written', () => {
    const base: Answers = {
      appName: 'OK App',
      description: 'A description',
      author: 'Ada',
      includeSettings: false,
      includeSkins: false,
      includeAboutHelp: false,
    };

    it.each<[string, Answers, string]>([
      ['appName empty', { appName: '' }, 'appName: App name must not be empty.'],
      ['appName whitespace-only', { appName: '   ' }, 'appName: App name must not be empty.'],
      ['appName "!!!"', { appName: '!!!' }, 'appName: App name must contain at least one letter or digit.'],
      ['appName "..."', { appName: '...' }, 'appName: App name must contain at least one letter or digit.'],
      ['appName with newline', { appName: 'My\nApp' }, 'appName: App name must not contain control characters.'],
      ['appName over 100 chars', { appName: 'a'.repeat(101) }, 'appName: App name must be 100 characters or fewer.'],
      [
        'description with newline',
        { description: 'line1\nline2' },
        'description: Description must not contain control characters.',
      ],
      [
        'description over 200 chars',
        { description: 'a'.repeat(201) },
        'description: Description must be 200 characters or fewer.',
      ],
      ['author with newline', { author: 'a\nb' }, 'author: Author must not contain control characters.'],
      ['author over 150 chars', { author: 'a'.repeat(151) }, 'author: Author must be 150 characters or fewer.'],
    ])('%s', async (_label, overrides, problem) => {
      expect(await run({ ...base, ...overrides })).toEqual({
        ok: false,
        message: `Invalid answers:\n  - ${problem}`,
        files: new Map(),
      });
    });
  });

  it.each([
    ['a scoped-looking name', { appName: '@a/b', description: 'd' }, { name: 'a-b', productName: '@a/b' }],
    ['an empty description', { appName: 'MyApp', description: '' }, { name: 'myapp', description: '' }],
  ])('accepts %s', async (_label, answers, expected) => {
    const tree = await generateTree({ ...answers, author: '' });
    expect(JSON.parse(tree.get('package.json')!)).toMatchObject(expected);
  });

  it('trims a padded appName everywhere, keeping its inner spaces', async () => {
    const tree = await generateTree({ appName: '  spaced  name  ', description: 'd', author: '' });
    expect(tree.get('src/renderer/index.html')).toContain('<title>spaced  name</title>');
    expect(tree.get('README.md')).toMatch(/^# spaced  name\n/);
    expect(JSON.parse(tree.get('package.json')!)).toMatchObject({ name: 'spaced-name', productName: 'spaced  name' });
  });

  // LICENSE is plain text, so the author appears exactly as typed; package.json
  // is JSON, so the same value must round-trip through its escaping.
  it('an author with quotes, backslash, ampersand and angle brackets is raw in LICENSE and round-trips in package.json', async () => {
    const author = 'Ana "La Jefa" \\ Perez & <Co>';
    const tree = await generateTree({ appName: 'PlainApp', description: 'd', author });
    expect(tree.get('LICENSE')).toContain(` ${author}\n`);
    expect(JSON.parse(tree.get('package.json')!).author).toBe(author);
  });
});

describe('electron-stackfold generated package.json', () => {
  it('overrides the electron-builder transitive dependencies that have audit findings', async () => {
    const tree = await generateTree({
      appName: 'MyApp',
      description: 'A plain description',
      author: '',
      includeSettings: true,
      includeSkins: true,
      includeAboutHelp: true,
    });
    const pkg = JSON.parse(tree.get('package.json')!);
    expect(pkg.overrides).toEqual({
      '@electron/get': '^5.1.0',
      glob: '^15.0.14',
      'minimatch@^9.0.0': '^11.0.26',
      'minimatch@^10.0.0': '^11.0.26',
      'node-gyp': '^13.2.0',
      rimraf: '^6.1.5',
      'semver@~7.7.3': '^7.8.6',
      tar: '^8.2.2',
    });
  });
});

describe('electron-stackfold scaffold.json stays in sync with scaffold.ts', () => {
  it('a real `synth()` of the authoring scaffold.ts deep-equals the committed scaffold.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'stackfold-electron-stackfold-synth-check-'));
    try {
      const result = synth(electronStackfoldDefinitionTs as ScaffoldDefinition, { outDir: dir, evaluator });
      const written = JSON.parse(await readFile(result.outputPath, 'utf8'));
      expect(written).toEqual(electronStackfoldJson);
      expect(result.droppedClosures).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
