import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * HALL-015 — the root version flags of the real, *built* CLI
 * (`dist/cli/index.js`), run as a real child process with `NO_COLOR=1` so
 * assertions compare plain text. `-V` and `--version` are characterization
 * tests (they worked before); `-v` is the new alias and `--help` must list it.
 * `init -v` is deliberately not pinned (incidental commander behavior).
 *
 * Precondition: `npm run build` must have run at least once before this file
 * runs (same precondition as `electron-ts-deprecation-cli.test.ts`).
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const STACKFOLD_CLI = join(REPO_ROOT, 'dist/cli/index.js');
const { version } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runBuiltCli(args: string[], timeout: number): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [STACKFOLD_CLI, ...args],
      { cwd: REPO_ROOT, timeout, env: { ...process.env, NO_COLOR: '1' } },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolvePromise({ code, stdout, stderr });
      }
    );
  });
}

describe('real built CLI (dist/cli/index.js) — HALL-015 version flags', () => {
  it.each(['-V', '--version', '-v'])(
    '`stackfold %s` prints the package version, nothing on stderr, exit 0',
    async (flag) => {
      const result = await runBuiltCli([flag], 30_000);

      expect(result.code, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
      expect(result.stdout).toBe(`${version}\n`);
      expect(result.stderr).toBe('');
    },
    60_000
  );

  it(
    '`stackfold --help` lists `-V, --version` and a `-v` line',
    async () => {
      const result = await runBuiltCli(['--help'], 30_000);

      expect(result.code, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
      expect(result.stdout).toMatch(/-V, --version/);
      expect(result.stdout).toMatch(/^\s*-v\s+output the version number/m);
    },
    60_000
  );

  it(
    '`stackfold -x` still fails with an unknown-option error, exit 1',
    async () => {
      const result = await runBuiltCli(['-x'], 30_000);

      expect(result.code, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(1);
      expect(result.stderr).toMatch(/unknown option '-x'/);
    },
    60_000
  );
});
