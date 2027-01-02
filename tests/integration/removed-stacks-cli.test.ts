import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * What a user of a removed stack gets from the real, *built* CLI
 * (`dist/cli/index.js`), run as a child process with nothing stubbed.
 *
 * Precondition: `npm run build` must have run at least once before this file
 * runs.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const STACKFOLD_CLI = join(REPO_ROOT, 'dist/cli/index.js');
const CLI_TIMEOUT = 30_000;
const TEST_TIMEOUT = 120_000;

const removedLine = (command: string): string =>
  `stackfold ${command}: "electron-ts" was removed in 3.0.0. Use "electron-stackfold", which generates the same project.\n`;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

let root: string;
let fakeHome: string;

function runBuiltCli(args: string[]): Promise<RunResult> {
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, NO_COLOR: '1' };
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [STACKFOLD_CLI, ...args], { cwd: root, timeout: CLI_TIMEOUT, env }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, stdout, stderr });
    });
  });
}

async function listedIds(): Promise<string[]> {
  const result = await runBuiltCli(['list', '--json']);
  expect(result.code, result.stderr).toBe(0);
  return (JSON.parse(result.stdout) as { stacks: { id: string }[] }).stacks.map((stack) => stack.id);
}

beforeEach(async () => {
  root = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-removed-stacks-cli-')));
  fakeHome = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-removed-stacks-cli-home-')));
  await writeFile(join(root, 'package.json'), '{"name":"fixture","version":"0.0.0"}\n', 'utf8');
});

afterEach(async () => {
  for (const dir of [root, fakeHome]) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('real built CLI: the removed stack electron-ts', () => {
  it(
    'is not listed, and its successor is',
    async () => {
      const ids = await listedIds();
      expect(ids).not.toContain('electron-ts');
      expect(ids).toContain('electron-stackfold');

      const text = await runBuiltCli(['list']);
      expect(text.code).toBe(0);
      expect(text.stdout).not.toContain('electron-ts');
    },
    TEST_TIMEOUT
  );

  it.each([
    { label: 'without answers', answers: [] },
    { label: 'with --answer', answers: ['--answer', 'appName=Demo'] },
  ])(
    'init names the successor and creates nothing, $label',
    async ({ answers }) => {
      expect(await runBuiltCli(['init', 'electron-ts', 'my-app', ...answers])).toEqual({
        code: 1,
        stdout: '',
        stderr: removedLine('init'),
      });
      expect(await readdir(root)).toEqual(['package.json']);
    },
    TEST_TIMEOUT
  );

  it.each([{ flags: [] }, { flags: ['--json'] }])(
    'info names the successor on stderr and leaves stdout empty, flags: $flags',
    async ({ flags }) => {
      expect(await runBuiltCli(['info', 'electron-ts', ...flags])).toEqual({
        code: 1,
        stdout: '',
        stderr: removedLine('info'),
      });
    },
    TEST_TIMEOUT
  );

  it(
    'an external plugin with that id can be registered, listed, inspected and generated',
    async () => {
      await writeFile(
        join(root, 'my-plugin.json'),
        JSON.stringify({
          id: 'electron-ts',
          description: 'An external plugin that reuses the id.',
          questions: [{ id: 'appName', message: 'App name?', type: 'input', default: 'Fixture App' }],
          steps: [{ action: 'writeFile', params: { path: 'README.md', content: '# {{appName}}\n' } }],
        }),
        'utf8'
      );
      const register = await runBuiltCli(['plugin', 'register', 'my-plugin.json', '--project']);
      expect(register.code, register.stderr).toBe(0);

      expect(await listedIds()).toContain('electron-ts');

      const info = await runBuiltCli(['info', 'electron-ts', '--json']);
      expect(info).toMatchObject({ code: 0, stderr: '' });
      expect(JSON.parse(info.stdout)).toMatchObject({
        id: 'electron-ts',
        description: 'An external plugin that reuses the id.',
      });

      const init = await runBuiltCli(['init', 'electron-ts', 'my-app', '--answer', 'appName=Demo']);
      expect(init).toMatchObject({ code: 0, stderr: '' });
      expect(await readFile(join(root, 'my-app', 'README.md'), 'utf8')).toBe('# Demo\n');
    },
    TEST_TIMEOUT
  );
});
