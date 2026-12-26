import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExecaProcessRunner } from '../../src/infra/processRunner.js';

// Real adapter, real execa, real child processes, no doubles: what is under test is that an argument reaches the
// child as the literal string it was, also through a Windows `.cmd` shim, which `cmd.exe` parses. The adapter
// inherits stdio, so the child reports its argv through a file in its working directory.

const TIMEOUT_MS = 30_000;
const isWindows = process.platform === 'win32';

const HOSTILE_ARGS = [
  'a b',
  'a&echo HI',
  'a|b',
  '%PATH%',
  '^x',
  '"q"',
  'a"b&c',
  '!x!',
  '(p)',
  '<>',
  '',
  'tr\\',
  'a b\\',
  'ñ',
  '*',
];

const RECORDER_SOURCE = `import { writeFileSync } from 'node:fs';
writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));
`;

const runner = new ExecaProcessRunner();
let dir: string;
let recorderPath: string;
let argvPath: string;

beforeEach(async () => {
  dir = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-process-runner-')));
  recorderPath = join(dir, 'recorder.mjs');
  argvPath = join(dir, 'argv.json');
  await writeFile(recorderPath, RECORDER_SOURCE, 'utf8');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Writes a batch shim that forwards its arguments to the recorder, like the ones npm generates, and returns its path. */
async function writeCmdShim(): Promise<string> {
  const shimPath = join(dir, 'recorder.cmd');
  await writeFile(shimPath, `@echo off\r\n"${process.execPath}" "%~dp0recorder.mjs" %*\r\n`, 'utf8');
  return shimPath;
}

/** What the recorder received for `args`, or the error that kept it from running to completion. */
async function record(command: string, prefix: string[], args: string[]): Promise<unknown> {
  await rm(argvPath, { force: true });
  try {
    await runner.run(command, [...prefix, ...args], { cwd: dir });
    return JSON.parse(await readFile(argvPath, 'utf8'));
  } catch (err) {
    return `error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Returns one line per argument that did not arrive literally. All of them go in a single run; only if that run
 * differs is each one sent alone, so that a failure names the arguments that broke.
 */
async function findAlteredArgs(command: string, prefix: string[]): Promise<string[]> {
  const matches = (received: unknown, sent: string[]) => JSON.stringify(received) === JSON.stringify(sent);
  const describeRun = (sent: unknown, received: unknown) => `${JSON.stringify(sent)} arrived as ${JSON.stringify(received)}`;

  const together = await record(command, prefix, HOSTILE_ARGS);
  if (matches(together, HOSTILE_ARGS)) return [];

  const altered: string[] = [];
  for (const arg of HOSTILE_ARGS) {
    const received = await record(command, prefix, [arg]);
    if (!matches(received, [arg])) altered.push(describeRun(arg, received));
  }
  return altered.length > 0 ? altered : [describeRun(HOSTILE_ARGS, together)];
}

describe('ExecaProcessRunner (real execa, real child process)', { timeout: TIMEOUT_MS }, () => {
  it('delivers hostile arguments literally to an executable, in the given cwd', async () => {
    expect(await findAlteredArgs(process.execPath, [recorderPath])).toEqual([]);
  });

  it('rejects when the command exits with a non-zero code', async () => {
    await expect(runner.run(process.execPath, ['-e', 'process.exit(3)'], { cwd: dir })).rejects.toMatchObject({ exitCode: 3 });
  });

  it.runIf(isWindows)('delivers hostile arguments literally through a .cmd shim', async () => {
    expect(await findAlteredArgs(await writeCmdShim(), [])).toEqual([]);
  });

  it.runIf(isWindows)('rejects arguments with a line break for a .cmd shim, without running it', async () => {
    const shimPath = await writeCmdShim();

    for (const arg of ['a\nb', 'a\rb', 'a\r\nb']) {
      const label = JSON.stringify(arg);
      await expect(runner.run(shimPath, [arg], { cwd: dir }), label).rejects.toThrow(/line break/);
      expect(existsSync(argvPath), `the recorder ran for ${label}`).toBe(false);
    }
  });
});
