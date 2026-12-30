import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * What the real, *built* CLI (`dist/cli/index.js`) prints when a registered
 * external plugin does not load, or when the plugin config itself is broken:
 * one line on stderr, nothing on stdout, exit code 1, no Node stack trace.
 * Nothing is stubbed.
 *
 * Precondition: `npm run build` must have run at least once before this file
 * runs (same precondition as `agent-ready-cli.test.ts`).
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const STACKFOLD_CLI = join(REPO_ROOT, 'dist/cli/index.js');
const CLI_TIMEOUT = 30_000;
const TEST_TIMEOUT = 120_000;
const STACK_LINE = /^\s+at /m;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

let root: string;
let fakeHome: string;
let projectConfig: string;
let globalConfig: string;

function runBuiltCli(args: string[], nodeArgs: string[] = []): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [...nodeArgs, STACKFOLD_CLI, ...args],
      { cwd: root, timeout: CLI_TIMEOUT, env },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
        resolvePromise({ code, stdout, stderr });
      }
    );
  });
}

/** Exit code 1, empty stdout, and exactly one stderr line, which is returned without its newline. */
function expectOneLineFailure(result: RunResult, label: string): string {
  expect(result.stderr, label).not.toMatch(STACK_LINE);
  expect(result.stderr, label).toMatch(/^stackfold: [^\r\n]+\r?\n$/);
  expect(result.stderr, label).not.toContain('stackfold: stackfold:');
  expect(result.stdout, label).toBe('');
  expect(result.code, label).toBe(1);
  return result.stderr.trimEnd();
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

async function registerInProject(plugins: Record<string, { source: string; kind: string }>): Promise<void> {
  await writeFile(projectConfig, JSON.stringify({ plugins }), 'utf8');
}

beforeEach(async () => {
  root = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-broken-plugin-')));
  fakeHome = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-broken-plugin-home-')));
  projectConfig = join(root, '.stackfold-pluginsrc.json');
  globalConfig = join(fakeHome, '.stackfoldrc.json');
  await writeFile(join(root, 'package.json'), '{"name":"fixture","version":"0.0.0"}\n', 'utf8');
  await writeFile(
    join(root, 'good.json'),
    JSON.stringify({
      id: 'good-fixture',
      description: 'A fixture plugin that loads.',
      questions: [],
      steps: [{ action: 'writeFile', params: { path: 'README.md', content: 'ok\n' } }],
    }),
    'utf8'
  );
});

afterEach(async () => {
  for (const dir of [root, fakeHome]) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('real built CLI: a registered plugin that does not load', () => {
  const cases = [
    {
      label: 'its module throws a multi-line error',
      source: './throws.mjs',
      kind: 'scaffold-module',
      reason: 'first line second line',
    },
    { label: 'its module file is missing', source: './missing.json', kind: 'scaffold-json', reason: 'Cannot find module' },
  ];

  it.each(cases)(
    'info and init name the plugin, its source and the cause when $label',
    async ({ source, kind, reason }) => {
      await writeFile(join(root, 'throws.mjs'), "throw new Error('first line\\n  second line');\n", 'utf8');
      await registerInProject({ 'broken-fixture': { source, kind } });

      for (const args of [
        ['info', 'broken-fixture'],
        ['info', 'broken-fixture', '--json'],
        ['init', 'broken-fixture', 'out'],
      ]) {
        const line = expectOneLineFailure(await runBuiltCli(args), args.join(' '));
        expect(line).toContain(`external plugin "broken-fixture" (${source}) is registered but failed to load: `);
        expect(line).toContain(reason);
      }
      expect(await readdir(root)).not.toContain('out');
    },
    TEST_TIMEOUT
  );

  it(
    'list still warns in one line, lists the other plugins and exits 0',
    async () => {
      await writeFile(join(root, 'throws.mjs'), "throw new Error('first line\\n  second line');\n", 'utf8');
      await registerInProject({
        'broken-fixture': { source: './throws.mjs', kind: 'scaffold-module' },
        'good-fixture': { source: './good.json', kind: 'scaffold-json' },
      });

      const result = await runBuiltCli(['list', '--json']);

      expect(result.code, result.stderr).toBe(0);
      const ids = (JSON.parse(result.stdout) as { stacks: { id: string }[] }).stacks.map((stack) => stack.id);
      expect(ids).toEqual(expect.arrayContaining(['node-cli-stackfold', 'good-fixture']));
      expect(ids).not.toContain('broken-fixture');
      expect(result.stderr.trimEnd()).toBe(
        'stackfold: external plugin "broken-fixture" (./throws.mjs) is registered but failed to load: first line second line'
      );
    },
    TEST_TIMEOUT
  );

  it(
    'info and init exit at once, with the whole message, when the module leaves a timer running',
    async () => {
      // Long enough to be cut off if the process exited before the write to the stderr pipe finished.
      await writeFile(
        join(root, 'timer.mjs'),
        "setInterval(() => {}, 1000);\nthrow new Error('x'.repeat(200_000) + ' end of message');\n",
        'utf8'
      );
      await registerInProject({ 'broken-fixture': { source: './timer.mjs', kind: 'scaffold-module' } });

      for (const args of [
        ['info', 'broken-fixture'],
        ['init', 'broken-fixture', 'out'],
      ]) {
        const startedAt = Date.now();
        const result = await runBuiltCli(args);
        const elapsed = Date.now() - startedAt;

        expect(elapsed, `${args.join(' ')} took ${elapsed} ms`).toBeLessThan(CLI_TIMEOUT / 2);
        const line = expectOneLineFailure(result, args.join(' '));
        expect(line).toMatch(/failed to load: x{200000} end of message$/);
      }
    },
    TEST_TIMEOUT
  );
});

describe('real built CLI: a broken plugin config', () => {
  const INVALID_JSON = '{\n  "plugins": {\n    "a": oops\n  }\n}\n';
  const WRONG_SHAPE = JSON.stringify({ plugins: { 'broken-fixture': { source: 1, kind: 'scaffold-json' } } });

  it(
    'a global config that cannot be read is named once, with the reason',
    async () => {
      await mkdir(globalConfig);

      for (const args of [['list', '--json'], ['info', 'unknown-fixture'], ['plugin', 'list']]) {
        const line = expectOneLineFailure(await runBuiltCli(args), args.join(' '));
        expect(line).toContain(`failed to read "${globalConfig}": EISDIR`);
      }
    },
    TEST_TIMEOUT
  );

  it.each([
    { label: 'invalid JSON at project level', level: 'project', content: INVALID_JSON, reason: 'Unexpected token' },
    { label: 'a wrong shape at project level', level: 'project', content: WRONG_SHAPE, reason: 'plugins.broken-fixture.source' },
    // package.json can hold the project config, and the library also reads it for its own settings.
    { label: 'invalid JSON in package.json', level: 'package.json', content: INVALID_JSON, reason: 'Unexpected token' },
    { label: 'invalid JSON at global level', level: 'global', content: INVALID_JSON, reason: 'Unexpected token' },
  ])(
    'every command that reads it names the file once, with the reason: $label',
    async ({ level, content, reason }) => {
      const projectFile = level === 'package.json' ? join(root, 'package.json') : projectConfig;
      const file = level === 'global' ? globalConfig : projectFile;
      const levelArgs = level === 'global' ? [] : ['--project'];
      await writeFile(file, content, 'utf8');

      for (const args of [
        ['list'],
        ['list', '--json'],
        ['info', 'unknown-fixture', '--json'],
        ['init', 'unknown-fixture', 'out'],
        ['plugin', 'list'],
        ['plugin', 'unregister', 'broken-fixture', ...levelArgs],
        ['plugin', 'register', './good.json', ...levelArgs],
      ]) {
        const line = expectOneLineFailure(await runBuiltCli(args), args.join(' '));
        expect(occurrences(line, file), line).toBe(1);
        expect(line).toContain(reason);
      }
    },
    TEST_TIMEOUT
  );

  it(
    'an included stack still works, because its config is never read',
    async () => {
      await writeFile(projectConfig, INVALID_JSON, 'utf8');

      const result = await runBuiltCli(['info', 'node-cli-stackfold', '--json']);

      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toMatchObject({ id: 'node-cli-stackfold' });
    },
    TEST_TIMEOUT
  );
});

describe('real built CLI: an unexpected error', () => {
  it(
    'keeps its stack trace',
    async () => {
      // A preloaded module makes the CLI's first write to stdout throw, which stands in for a bug in stackfold.
      const preload = "data:text/javascript,console.log = () => { throw new TypeError('simulated bug'); };";

      const result = await runBuiltCli(['list'], ['--import', preload]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('TypeError: simulated bug');
      expect(result.stderr).toMatch(STACK_LINE);
    },
    TEST_TIMEOUT
  );
});
