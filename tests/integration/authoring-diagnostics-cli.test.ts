import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * What the real, *built* CLI (`dist/cli/index.js`) tells a plugin author who
 * makes a common mistake. Nothing is stubbed: Handlebars, tsx, Node's module
 * resolution, cosmiconfig and the filesystem are the real ones.
 *
 * Precondition: `npm run build` must have run at least once before this file
 * runs (same precondition as `agent-ready-cli.test.ts`).
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const STACKFOLD_CLI = join(REPO_ROOT, 'dist/cli/index.js');
const CLI_TIMEOUT = 30_000;
const TEST_TIMEOUT = 120_000;
const TYPE_MODULE = '{"name":"fixture","type":"module"}\n';

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

let root: string;
let fakeHome: string;
let pluginDir: string;

function runBuiltCli(args: string[], cwd = root): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [STACKFOLD_CLI, ...args], { cwd, timeout: CLI_TIMEOUT, env }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      resolvePromise({ code, stdout, stderr });
    });
  });
}

/** A `scaffold.ts` whose only file has `content`. The id is `diagnostics-fixture`. */
function scaffoldSource(content: string, { steps = '', validate = '' } = {}): string {
  return `import { defineScaffold, file, runCommand } from 'stackfold/authoring';

export default defineScaffold({
  id: 'diagnostics-fixture',
  description: 'A fixture plugin.',
  questions: [{ id: 'appName', message: 'App name?', type: 'input', default: 'app'${validate} }],
  steps: [file('ci.yml', ${JSON.stringify(content)}), ${steps}],
});
`;
}

async function writePlugin(source: string, packageJson: string | undefined = TYPE_MODULE): Promise<void> {
  await writeFile(join(pluginDir, 'scaffold.ts'), source, 'utf8');
  if (packageJson !== undefined) await writeFile(join(pluginDir, 'package.json'), packageJson, 'utf8');
}

function placeholderError(command: string, path = 'ci.yml', name = 'matrix'): string {
  return (
    `stackfold ${command}: "${path}" uses {{${name}}}, which is not a question id or a value derived in preInit, ` +
    'so it would render as empty text. To write a literal "{{", put a backslash before it: "\\{{".\n'
  );
}

/** Every file under `dirs` with its content and modification time, to compare the disk before and after a command. */
async function snapshot(...dirs: string[]): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const dir of dirs) {
    for (const name of await readdir(dir, { recursive: true })) {
      const path = join(dir, name);
      const info = await stat(path);
      files[path] = info.isDirectory() ? '(directory)' : `${info.mtimeMs} ${await readFile(path, 'utf8')}`;
    }
  }
  return files;
}

/** Registers plugins without `plugin register`, as an earlier version may have left them. */
async function writeProjectConfig(plugins: Record<string, { source: string; kind: string }>): Promise<void> {
  await writeFile(join(root, '.stackfold-pluginsrc.json'), JSON.stringify({ plugins }), 'utf8');
}

beforeEach(async () => {
  root = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-diagnostics-')));
  fakeHome = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-diagnostics-home-')));
  pluginDir = join(root, 'my-plugin');
  await mkdir(pluginDir);
});

afterEach(async () => {
  for (const dir of [root, fakeHome]) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('real built CLI: placeholders nothing provides', () => {
  const TYPO = 'node: ${{ matrix.node }} {{appName}}\n';
  const SECOND_FILE = "file('two.txt', '{{other}}')";
  const VALIDATE = ', validate: () => true';

  /** A `scaffold.json` whose two files have an unknown placeholder each. `synth` no longer writes one like it. */
  async function writeTypoJson(): Promise<void> {
    const definition = {
      id: 'diagnostics-fixture',
      description: 'A fixture plugin.',
      questions: [{ id: 'appName', message: 'App name?', type: 'input', default: 'app' }],
      steps: [
        { action: 'writeFile', params: { path: 'ci.yml', content: TYPO } },
        { action: 'writeFile', params: { path: 'two.txt', content: '{{other}}' } },
      ],
    };
    await writeFile(join(root, 'scaffold.json'), JSON.stringify(definition), 'utf8');
  }

  const synthFailure = {
    code: 1,
    stdout: '',
    stderr: placeholderError('scaffold synth') + placeholderError('scaffold synth', 'two.txt', 'other'),
  };
  const registerFailure = {
    code: 1,
    stdout: '',
    stderr: placeholderError('plugin register') + placeholderError('plugin register', 'two.txt', 'other'),
  };

  it.each([
    { label: 'no closures', validate: '', flags: [] },
    { label: 'a validate closure', validate: VALIDATE, flags: [] },
    { label: 'a validate closure and --no-emit-js', validate: VALIDATE, flags: ['--no-emit-js'] },
  ])(
    'synth fails with one line per file and writes nothing, with $label',
    async ({ validate, flags }) => {
      await writePlugin(scaffoldSource(TYPO, { steps: SECOND_FILE, validate }));
      const before = await snapshot(root, fakeHome);

      expect(await runBuiltCli(['scaffold', 'synth', 'my-plugin', ...flags])).toEqual(synthFailure);

      expect(await snapshot(root, fakeHome)).toEqual(before);
    },
    TEST_TIMEOUT
  );

  it(
    'synth leaves the files of an earlier run as they were',
    async () => {
      await writePlugin(scaffoldSource('ok', { validate: VALIDATE }));
      const earlier = await runBuiltCli(['scaffold', 'synth', 'my-plugin']);
      expect(earlier.code, earlier.stderr).toBe(0);

      for (const [validate, ...flags] of [[''], [VALIDATE], [VALIDATE, '--no-emit-js']] as const) {
        await writePlugin(scaffoldSource(TYPO, { steps: SECOND_FILE, validate }));
        const before = await snapshot(root);
        expect(Object.keys(before)).toEqual(
          expect.arrayContaining([join(pluginDir, 'scaffold.json'), join(pluginDir, 'scaffold.js')])
        );

        expect(await runBuiltCli(['scaffold', 'synth', 'my-plugin', ...flags])).toEqual(synthFailure);

        expect(await snapshot(root)).toEqual(before);
      }

      // A scaffold.js that synth did not write is not mentioned either.
      await writeFile(join(pluginDir, 'scaffold.js'), '// written by hand\n', 'utf8');
      await writePlugin(scaffoldSource(TYPO, { steps: SECOND_FILE }));
      const before = await snapshot(root);
      expect(await runBuiltCli(['scaffold', 'synth', 'my-plugin'])).toEqual(synthFailure);
      expect(await snapshot(root)).toEqual(before);
    },
    TEST_TIMEOUT
  );

  it.each([
    { level: 'project', flags: ['--project'] },
    { level: 'global', flags: [] },
  ])(
    'register fails with one line per file and leaves the $level config alone',
    async ({ level, flags }) => {
      await writeFile(join(root, 'package.json'), TYPE_MODULE, 'utf8');
      await writeTypoJson();
      const register = ['plugin', 'register', './scaffold.json', ...flags];

      const withoutConfig = await snapshot(root, fakeHome);
      expect(await runBuiltCli(register)).toEqual(registerFailure);
      expect(await snapshot(root, fakeHome)).toEqual(withoutConfig);

      const config = level === 'project' ? join(root, '.stackfold-pluginsrc.json') : join(fakeHome, '.stackfoldrc.json');
      // The second one cannot even be read, which would be reported if register looked at it.
      for (const content of ['{ "plugins": { } }', '{oops']) {
        await writeFile(config, content, 'utf8');
        const withConfig = await snapshot(root, fakeHome);
        expect(await runBuiltCli(register)).toEqual(registerFailure);
        expect(await snapshot(root, fakeHome)).toEqual(withConfig);
      }
    },
    TEST_TIMEOUT
  );

  it(
    'a plugin that is already registered keeps working, without a message',
    async () => {
      await writeFile(join(root, 'package.json'), TYPE_MODULE, 'utf8');
      await writeTypoJson();
      await writeProjectConfig({ 'diagnostics-fixture': { source: './scaffold.json', kind: 'scaffold-json' } });

      for (const args of [
        ['list', '--json'],
        ['info', 'diagnostics-fixture', '--json'],
        ['plugin', 'list'],
        ['init', 'diagnostics-fixture', 'out', '--answer', 'appName=demo'],
      ]) {
        const result = await runBuiltCli(args);
        expect(result.code, args.join(' ')).toBe(0);
        expect(result.stderr, args.join(' ')).toBe('');
      }
      expect(await readFile(join(root, 'out', 'ci.yml'), 'utf8')).toBe('node: $ demo\n');
    },
    TEST_TIMEOUT
  );

  it(
    'an escaped "{{" gives no error and reaches the generated file',
    async () => {
      await writeFile(join(root, 'package.json'), TYPE_MODULE, 'utf8');
      await writePlugin(scaffoldSource('node: $\\{{ x }} {{appName}}\n'));

      for (const args of [
        ['scaffold', 'synth', 'my-plugin'],
        ['plugin', 'register', './my-plugin/scaffold.json', '--project'],
        ['init', 'diagnostics-fixture', 'out', '--answer', 'appName=demo'],
      ]) {
        const result = await runBuiltCli(args);
        expect(result.code, result.stderr).toBe(0);
        expect(result.stderr, args.join(' ')).toBe('');
      }
      expect(await readFile(join(root, 'out', 'ci.yml'), 'utf8')).toBe('node: ${{ x }} demo\n');
    },
    TEST_TIMEOUT
  );
});

describe('real built CLI: a plugin whose template throws when it is read', () => {
  async function registerWithSecondFile(content: string): Promise<RunResult> {
    await writeFile(join(root, 'package.json'), TYPE_MODULE, 'utf8');
    await writeFile(
      join(root, 'p.js'),
      `export default { id: 'p', description: 'd', questions: [], steps: [
  { action: 'writeFile', when: false, params: { path: 'o', get content() { throw new Error('lazy'); } } },
  { action: 'writeFile', params: { path: 'ci.yml', content: '${content}' } },
] };\n`,
      'utf8'
    );
    return runBuiltCli(['plugin', 'register', './p.js', '--project']);
  }

  it(
    'register succeeds when its other files have no problem',
    async () => {
      const configPath = join(root, '.stackfold-pluginsrc.json');

      expect(await registerWithSecondFile('ok')).toEqual({
        code: 0,
        stdout: `stackfold plugin register: registered "p" (scaffold-module) in ${configPath}\n`,
        stderr: '',
      });
      expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({
        plugins: { p: { source: './p.js', kind: 'scaffold-module' } },
      });
    },
    TEST_TIMEOUT
  );

  it(
    'register still finds the problem of another file',
    async () => {
      expect(await registerWithSecondFile('{{matrix}}')).toEqual({
        code: 1,
        stdout: '',
        stderr: placeholderError('plugin register'),
      });
      expect((await readdir(root)).sort()).toEqual(['my-plugin', 'p.js', 'package.json']);
    },
    TEST_TIMEOUT
  );
});

/** The nearest package.json above the temp directory. A few machines have one, and nothing here can hide it. */
function packageJsonAboveTemp(): string | undefined {
  let dir = realpathSync.native(tmpdir());
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return join(dir, 'package.json');
    if (dirname(dir) === dir) return undefined;
    dir = dirname(dir);
  }
}

describe('real built CLI: scaffold synth without "type": "module"', () => {
  const UNREACHABLE = "Cannot find module 'stackfold/authoring'";
  const WRONG_SHAPE = 'synth: invalid ScaffoldDefinition "(unknown id)"';

  /** A local `stackfold` the plugin can import, as after `npm install stackfold`. */
  async function installStackfold(): Promise<void> {
    const packageDir = join(pluginDir, 'node_modules', 'stackfold');
    await mkdir(packageDir, { recursive: true });
    await writeFile(
      join(packageDir, 'package.json'),
      JSON.stringify({ name: 'stackfold', version: '0.0.0', type: 'module', exports: { './authoring': './authoring.js' } }),
      'utf8'
    );
    const authoring = pathToFileURL(join(REPO_ROOT, 'dist/authoring/index.js')).href;
    await writeFile(join(packageDir, 'authoring.js'), `export * from ${JSON.stringify(authoring)};\n`, 'utf8');
  }

  async function synthFailure(): Promise<string> {
    const result = await runBuiltCli(['scaffold', 'synth', 'my-plugin']);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    await expect(stat(join(pluginDir, 'scaffold.json'))).rejects.toThrow();
    return result.stderr;
  }

  const installs = [
    { installed: false, reason: UNREACHABLE },
    { installed: true, reason: WRONG_SHAPE },
  ];

  it.each(
    installs.flatMap((install) => [
      { ...install, packageJson: '{"type":"commonjs"}' },
      { ...install, packageJson: '{"name":"no-type"}' },
    ])
  )(
    'names the package.json $packageJson first and keeps the reason (stackfold installed: $installed)',
    async ({ installed, reason, packageJson }) => {
      await writePlugin(scaffoldSource('ok'), packageJson);
      if (installed) await installStackfold();

      const stderr = await synthFailure();

      expect(stderr).toMatch(/^[^\r\n]+\n$/);
      expect(stderr.startsWith(
        'stackfold scaffold synth: scaffold.ts needs "type": "module" in the nearest package.json, and ' +
          `"${join(pluginDir, 'package.json')}" does not declare it. Original error: `
      ), stderr).toBe(true);
      expect(stderr).toContain(reason);
    },
    TEST_TIMEOUT
  );

  it.skipIf(packageJsonAboveTemp() !== undefined).each(installs)(
    'says that no package.json was found and keeps the reason (stackfold installed: $installed)',
    async ({ installed, reason }) => {
      await writeFile(join(pluginDir, 'scaffold.ts'), scaffoldSource('ok'), 'utf8');
      if (installed) await installStackfold();

      const stderr = await synthFailure();

      expect(stderr).toMatch(/^[^\r\n]+\n$/);
      expect(stderr.startsWith(
        'stackfold scaffold synth: scaffold.ts needs "type": "module" in the nearest package.json, and ' +
          `no package.json was found in "${pluginDir}" or any folder above it. Original error: `
      ), stderr).toBe(true);
      expect(stderr).toContain(reason);
    },
    TEST_TIMEOUT
  );

  it(
    'finds the package.json of a parent folder',
    async () => {
      await writeFile(join(root, 'package.json'), '{"type":"commonjs"}', 'utf8');
      await writeFile(join(pluginDir, 'scaffold.ts'), scaffoldSource('ok'), 'utf8');

      expect(await synthFailure()).toContain(`and "${join(root, 'package.json')}" does not declare it.`);
    },
    TEST_TIMEOUT
  );

  it.each([
    {
      label: 'the definition is invalid under "type": "module"',
      packageJson: TYPE_MODULE,
      source: "export default { id: '', description: 'd', questions: [], steps: [] };\n",
      expected: () => 'stackfold scaffold synth: synth: invalid ScaffoldDefinition "": id: ScaffoldDefinition requires a non-empty "id"\n',
    },
    {
      label: 'scaffold.ts throws under "type": "module"',
      packageJson: TYPE_MODULE,
      source: "throw new Error('boom');\n",
      expected: () => `stackfold scaffold synth: failed to load "${join(pluginDir, 'scaffold.ts')}": boom\n`,
    },
    {
      label: 'the smoke test fails, which has nothing to do with the module format',
      packageJson: '{"type":"commonjs"}',
      source: "module.exports = { id: 'x', description: 'd', questions: [], steps: [{ action: 'nope', params: {} }] };\n",
      expected: () =>
        'stackfold scaffold synth: synth: compileScaffold() smoke test failed for "x": Scaffold "x" references unknown action "nope"\n',
    },
  ])(
    'keeps the usual message when $label',
    async ({ packageJson, source, expected }) => {
      await writePlugin(source, packageJson);
      expect(await synthFailure()).toBe(expected());
    },
    TEST_TIMEOUT
  );

  it(
    'does not blame the module format when scaffold.ts is missing or package.json is not valid JSON',
    async () => {
      await writeFile(join(pluginDir, 'package.json'), '{"type":"commonjs"}', 'utf8');
      const missing = await synthFailure();
      expect(missing.startsWith('stackfold scaffold synth: failed to load ')).toBe(true);
      expect(missing).not.toContain('"type"');

      await writePlugin(scaffoldSource('ok'), '{oops');
      const invalid = await synthFailure();
      expect(invalid.startsWith('stackfold scaffold synth: failed to load ')).toBe(true);
      expect(invalid).toContain('Invalid package config');
      expect(invalid).not.toContain('"type"');
    },
    TEST_TIMEOUT
  );

  it(
    'a CommonJS scaffold.ts that works today keeps working, without a message',
    async () => {
      await writePlugin("module.exports = { id: 'x', description: 'd', questions: [], steps: [] };\n", '{"type":"commonjs"}');
      const result = await runBuiltCli(['scaffold', 'synth', 'my-plugin']);
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
    },
    TEST_TIMEOUT
  );
});

describe('real built CLI: runCommand() with the arguments passed as an array', () => {
  const MESSAGE = 'runCommand("npm", [...]) ignores its arguments. Pass them as runCommand("npm", { args: [...] }).';
  const steps = "runCommand('npm', ['run', 'build']), runCommand('npm', ['test'])";

  it(
    'synth reports it as a load error and writes nothing, also over the files of an earlier run',
    async () => {
      const failure = {
        code: 1,
        stdout: '',
        stderr: `stackfold scaffold synth: failed to load "${join(pluginDir, 'scaffold.ts')}": ${MESSAGE}\n`,
      };
      const validate = ', validate: () => true';

      await writePlugin(scaffoldSource('ok', { steps }));
      const fresh = await snapshot(root);
      expect(await runBuiltCli(['scaffold', 'synth', 'my-plugin'])).toEqual(failure);
      expect(await snapshot(root)).toEqual(fresh);

      await writePlugin(scaffoldSource('ok', { validate }));
      const earlier = await runBuiltCli(['scaffold', 'synth', 'my-plugin']);
      expect(earlier.code, earlier.stderr).toBe(0);
      await writePlugin(scaffoldSource('ok', { steps, validate }));
      const before = await snapshot(root);
      expect(Object.keys(before)).toEqual(
        expect.arrayContaining([join(pluginDir, 'scaffold.json'), join(pluginDir, 'scaffold.js')])
      );
      expect(await runBuiltCli(['scaffold', 'synth', 'my-plugin'])).toEqual(failure);
      expect(await snapshot(root)).toEqual(before);
    },
    TEST_TIMEOUT
  );

  it(
    'a registered scaffold.js that does it stops loading, and every other plugin keeps working',
    async () => {
      await writeFile(join(root, 'package.json'), TYPE_MODULE, 'utf8');
      await writeFile(join(root, 'array.js'), scaffoldSource('ok', { steps }), 'utf8');
      await writeFile(join(root, 'healthy.js'), scaffoldSource('{{appName}}').replace('diagnostics-fixture', 'healthy'), 'utf8');
      await writeProjectConfig({
        'diagnostics-fixture': { source: './array.js', kind: 'scaffold-module' },
        healthy: { source: './healthy.js', kind: 'scaffold-module' },
      });
      const line = `stackfold: external plugin "diagnostics-fixture" (./array.js) is registered but failed to load: ${MESSAGE}\n`;
      const before = await snapshot(root, fakeHome);

      for (const args of [
        ['info', 'diagnostics-fixture'],
        ['info', 'diagnostics-fixture', '--json'],
        ['init', 'diagnostics-fixture', 'out', '--answer', 'appName=demo'],
      ]) {
        expect(await runBuiltCli(args), args.join(' ')).toEqual({ code: 1, stdout: '', stderr: line });
      }
      expect(await runBuiltCli(['plugin', 'register', './array.js', '--project'])).toEqual({
        code: 1,
        stdout: '',
        stderr: `stackfold plugin register: ${MESSAGE}\n`,
      });

      const pluginList = await runBuiltCli(['plugin', 'list']);
      expect(pluginList.code, pluginList.stderr).toBe(0);
      expect(pluginList.stdout).toContain(`diagnostics-fixture [scaffold-module] ./array.js — ✗ ${MESSAGE}\n`);
      expect(pluginList.stdout).toContain('healthy [scaffold-module] ./healthy.js — ✓ resolves\n');

      const text = await runBuiltCli(['list']);
      expect({ code: text.code, stderr: text.stderr }).toEqual({ code: 0, stderr: line });
      expect(text.stdout).toContain('healthy');

      const list = await runBuiltCli(['list', '--json']);
      expect({ code: list.code, stderr: list.stderr }).toEqual({ code: 0, stderr: line });
      const ids = (JSON.parse(list.stdout) as { stacks: { id: string }[] }).stacks.map((stack) => stack.id);
      expect(ids).toEqual(expect.arrayContaining(['node-cli-stackfold', 'healthy']));
      expect(ids).not.toContain('diagnostics-fixture');
      expect(await snapshot(root, fakeHome)).toEqual(before);

      const init = await runBuiltCli(['init', 'healthy', 'out', '--answer', 'appName=demo']);
      expect({ code: init.code, stderr: init.stderr }).toEqual({ code: 0, stderr: '' });
      expect(await readFile(join(root, 'out', 'ci.yml'), 'utf8')).toBe('demo');
    },
    TEST_TIMEOUT
  );
});

describe('real built CLI: a plugin registered with --project, used from another project', () => {
  it(
    'init and info explain where such a plugin is found',
    async () => {
      const subfolder = join(root, 'packages', 'app');
      await mkdir(subfolder, { recursive: true });
      for (const dir of [root, subfolder]) await writeFile(join(dir, 'package.json'), TYPE_MODULE, 'utf8');
      await writePlugin(scaffoldSource('ok'));
      for (const args of [
        ['scaffold', 'synth', 'my-plugin'],
        ['plugin', 'register', './my-plugin/scaffold.json', '--project'],
        ['info', 'diagnostics-fixture'],
      ]) {
        const result = await runBuiltCli(args);
        expect(result.code, result.stderr).toBe(0);
      }

      for (const [command, args] of [
        ['info', ['info', 'diagnostics-fixture', '--json']],
        ['init', ['init', 'diagnostics-fixture', 'out']],
      ] as const) {
        expect(await runBuiltCli([...args], subfolder)).toEqual({
          code: 1,
          stdout: '',
          stderr:
            `stackfold ${command}: unknown stack "diagnostics-fixture". Run \`stackfold list\` to see the available stacks. ` +
            'A plugin registered with --project is only found from its own project, up to the nearest folder with a package.json.\n',
        });
      }
    },
    TEST_TIMEOUT
  );
});
