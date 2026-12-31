import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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

function placeholderWarning(command: string): string {
  return (
    `stackfold ${command}: warning: "ci.yml" uses {{matrix}}, which is not a question id or a value derived in preInit, ` +
    'so it renders as empty text. To write a literal "{{", put a backslash before it: "\\{{". ' +
    'This will be an error in 3.0.0.\n'
  );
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
  it(
    'synth and register warn on stderr, and only they do; stdout, exit code and files do not change',
    async () => {
      await writeFile(join(root, 'package.json'), TYPE_MODULE, 'utf8');
      await writePlugin(scaffoldSource('node: ${{ matrix.node }} {{appName}}\n'));
      const jsonPath = join(pluginDir, 'scaffold.json');

      const synth = await runBuiltCli(['scaffold', 'synth', 'my-plugin']);
      expect(synth).toEqual({
        code: 0,
        stdout: `stackfold scaffold synth: wrote ${jsonPath}\n`,
        stderr: placeholderWarning('scaffold synth'),
      });

      const register = await runBuiltCli(['plugin', 'register', './my-plugin/scaffold.json', '--project']);
      expect(register).toEqual({
        code: 0,
        stdout: `stackfold plugin register: registered "diagnostics-fixture" (scaffold-json) in ${join(root, '.stackfold-pluginsrc.json')}\n`,
        stderr: placeholderWarning('plugin register'),
      });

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
    'an escaped "{{" gives no warning and reaches the generated file',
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
  it(
    'register still succeeds and warns about its other files',
    async () => {
      await writeFile(join(root, 'package.json'), TYPE_MODULE, 'utf8');
      await writeFile(
        join(root, 'p.js'),
        `export default { id: 'p', description: 'd', questions: [], steps: [
  { action: 'writeFile', when: false, params: { path: 'o', get content() { throw new Error('lazy'); } } },
  { action: 'writeFile', params: { path: 'ci.yml', content: '{{matrix}}' } },
] };\n`,
        'utf8'
      );
      const configPath = join(root, '.stackfold-pluginsrc.json');

      expect(await runBuiltCli(['plugin', 'register', './p.js', '--project'])).toEqual({
        code: 0,
        stdout: `stackfold plugin register: registered "p" (scaffold-module) in ${configPath}\n`,
        stderr: placeholderWarning('plugin register'),
      });
      expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({
        plugins: { p: { source: './p.js', kind: 'scaffold-module' } },
      });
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
  const WARNING =
    'stackfold: runCommand("npm", [...]) ignores its arguments. ' +
    'Pass them as runCommand("npm", { args: [...] }). This will be an error in 3.0.0.\n';
  const steps = "runCommand('npm', ['run', 'build']), runCommand('npm', ['test'])";

  it(
    'synth warns once and writes the same step as before',
    async () => {
      await writePlugin(scaffoldSource('ok', { steps }));

      const result = await runBuiltCli(['scaffold', 'synth', 'my-plugin']);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe(WARNING);
      expect(result.stdout).toBe(`stackfold scaffold synth: wrote ${join(pluginDir, 'scaffold.json')}\n`);
      const written = JSON.parse(await readFile(join(pluginDir, 'scaffold.json'), 'utf8')) as { steps: unknown[] };
      expect(written.steps.slice(1)).toEqual(Array(2).fill({ action: 'runCommand', params: { command: 'npm' } }));
    },
    TEST_TIMEOUT
  );

  it(
    'a registered scaffold.js still loads, and list --json keeps a single JSON document on stdout',
    async () => {
      await writeFile(join(root, 'package.json'), TYPE_MODULE, 'utf8');
      await writePlugin(scaffoldSource('ok', { steps, validate: ', validate: () => true' }));

      const synth = await runBuiltCli(['scaffold', 'synth', 'my-plugin']);
      expect(synth.code, synth.stderr).toBe(0);
      // synth imports the plugin twice here, scaffold.ts and then the emitted scaffold.js,
      // and each import may get its own copy of the authoring module.
      expect([WARNING, WARNING + WARNING]).toContain(synth.stderr);
      expect(synth.stdout).not.toContain('ignores its arguments');

      const register = await runBuiltCli(['plugin', 'register', './my-plugin/scaffold.js', '--project']);
      expect(register.code, register.stderr).toBe(0);

      const list = await runBuiltCli(['list', '--json']);
      expect(list.code).toBe(0);
      expect(list.stderr).toBe(WARNING);
      const { stacks } = JSON.parse(list.stdout) as { stacks: { id: string }[] };
      expect(stacks.map((stack) => stack.id)).toContain('diagnostics-fixture');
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
