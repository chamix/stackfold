import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * A padded `pluginId` answer is stored trimmed, end to end: real CLI as a
 * child process, no build step (`tsx` running `src/cli/index.ts`), checked on
 * the generated files.
 *
 * `plugin-scaffold` also runs a bare `stackfold scaffold synth .`, which is not
 * what this test is about and is not installed here. A no-op `stackfold` goes
 * first on the child's PATH so that step succeeds.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI_ENTRY = join(REPO_ROOT, 'src/cli/index.ts');
const TSX_CLI = join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');

interface RunResult {
  code: number;
  output: string;
}

function runCli(args: string[], cwd: string, fakeHome: string, path: string, timeout: number): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [TSX_CLI, CLI_ENTRY, ...args],
      {
        cwd,
        timeout,
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PATH: path, Path: path },
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolvePromise({ code, output: `${stdout}${stderr}`.trim() });
      }
    );
  });
}

/**
 * A no-op `stackfold` on PATH — see this file's header comment. Both a
 * plain POSIX shell script and a Windows `.cmd` shim are written; whichever
 * one the OS's own PATHEXT/exec resolution picks up is the one that runs.
 */
async function createFakeStackfoldBin(dir: string): Promise<void> {
  const shPath = join(dir, 'stackfold');
  await writeFile(shPath, '#!/bin/sh\nexit 0\n', 'utf8');
  await chmod(shPath, 0o755);
  await writeFile(join(dir, 'stackfold.cmd'), '@echo off\r\nexit /b 0\r\n', 'utf8');
}

let root: string;
let fakeHome: string;
let fakeBin: string;

beforeEach(async () => {
  const madeRoot = await mkdtemp(join(tmpdir(), 'stackfold-trim-cli-'));
  root = realpathSync.native(madeRoot);
  const madeHome = await mkdtemp(join(tmpdir(), 'stackfold-trim-cli-home-'));
  fakeHome = realpathSync.native(madeHome);
  const madeBin = await mkdtemp(join(tmpdir(), 'stackfold-trim-cli-bin-'));
  fakeBin = realpathSync.native(madeBin);
  await createFakeStackfoldBin(fakeBin);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  await rm(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  await rm(fakeBin, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('plugin-scaffold — real CLI, padded pluginId', () => {
  it(
    'a padded pluginId answer reaches the generated files trimmed',
    async () => {
      const path = `${fakeBin}${delimiter}${process.env.PATH ?? ''}`;

      const result = await runCli(
        [
          'init',
          'plugin-scaffold',
          'my-plugin',
          '--no-open',
          '--answer',
          'pluginId= my-plugin ',
          '--answer',
          'displayName=My Plugin',
          '--answer',
          'description=A plugin',
          '--answer',
          'author=Ada Lovelace',
        ],
        root,
        fakeHome,
        path,
        30_000
      );

      expect(result.code, `init failed:\n${result.output}`).toBe(0);
      await expect(readFile(join(root, 'my-plugin', 'scaffold.ts'), 'utf8')).resolves.toContain("id: 'my-plugin'");
      expect(JSON.parse(await readFile(join(root, 'my-plugin', 'package.json'), 'utf8'))).toMatchObject({ name: 'my-plugin' });
    },
    60_000
  );
});
