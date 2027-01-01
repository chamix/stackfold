import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runInit, type InitCommandDependencies } from '../../src/cli/commands/init.js';
import { compileScaffold, type ScaffoldDefinition } from '../../src/core/authoring.js';
import type { PluginRegistry } from '../../src/core/ports.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import { NodeFileRemover, NodeFileWriter } from '../../src/infra/fs.js';
import { ExecaProcessRunner } from '../../src/infra/processRunner.js';
import { StaticPluginRegistry } from '../../src/infra/pluginLoader.js';

/**
 * Real-disk proof that a failing `postWrite` hook rolls the written files back
 * by default, and that `--keep-on-failure` leaves them in place.
 *
 * Real `NodeFileWriter`, `NodeFileRemover` and `ExecaProcessRunner` (the hook
 * is a `node` child process that exits 1), never fakes: this is the tier meant
 * to prove actual disk state, not call order.
 */
const evaluator = new JsonLogicExpressionEvaluator();

const failingDefinition: ScaffoldDefinition = {
  id: 'failing-post-write',
  description: 'Writes two files, then fails in postWrite.',
  questions: [],
  steps: [
    { action: 'writeFile', params: { path: 'package.json', content: '{}' } },
    { action: 'writeFile', params: { path: 'src/index.ts', content: 'export {};' } },
  ],
  hooks: { postWrite: [{ action: 'runHookCommand', params: { command: 'node', args: ['-e', 'process.exit(1)'] } }] },
};

let projectDir: string;
let originalCwd: string;

beforeEach(async () => {
  projectDir = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-rollback-')));
  originalCwd = process.cwd();
});

afterEach(async () => {
  process.chdir(originalCwd);
  await rm(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function registry(): PluginRegistry {
  return new StaticPluginRegistry([compileScaffold(failingDefinition, evaluator)]);
}

function initDeps(opts: { withFileRemover: boolean }): InitCommandDependencies & { stderrLines: string[] } {
  const stderrLines: string[] = [];
  return {
    registry: registry(),
    ports: {
      prompter: {
        ask: async () => ({}),
      },
      fileWriter: new NodeFileWriter(),
      processRunner: new ExecaProcessRunner(),
      ...(opts.withFileRemover ? { fileRemover: new NodeFileRemover() } : {}),
    },
    opener: { open: async () => {} },
    cwd: () => projectDir,
    stdout: () => {},
    stderr: (l) => stderrLines.push(l),
    stderrLines,
  };
}

describe('a failing postWrite child process — real-disk rollback', () => {
  it(
    'rolls back by default: exits non-zero and leaves no files behind',
    async () => {
      const targetDir = join(projectDir, 'target');
      await mkdir(targetDir, { recursive: true });
      const deps = initDeps({ withFileRemover: true });

      process.chdir(projectDir);
      let code: number;
      try {
        code = await runInit(failingDefinition.id, targetDir, deps, { open: false });
      } finally {
        process.chdir(originalCwd);
      }

      expect(code).toBe(1);
      expect(deps.stderrLines.join('\n')).toMatch(/Hook "postWrite" handler #0 failed: .*exit code 1/);
      expect(deps.stderrLines.join('\n')).toMatch(/Rolled back \d+ file\(s\)\./);

      // Every written file is gone; only the empty target directory itself may remain.
      await expect(readdir(targetDir)).resolves.toEqual([]);
    },
    30000
  );

  it(
    '--keep-on-failure: exits non-zero but leaves the partial files in place, same as today',
    async () => {
      const targetDir = join(projectDir, 'target');
      await mkdir(targetDir, { recursive: true });
      const deps = initDeps({ withFileRemover: true });

      process.chdir(projectDir);
      let code: number;
      try {
        code = await runInit(failingDefinition.id, targetDir, deps, { open: false, keepOnFailure: true });
      } finally {
        process.chdir(originalCwd);
      }

      expect(code).toBe(1);
      expect(deps.stderrLines.join('\n')).toMatch(/Hook "postWrite" handler #0 failed: .*exit code 1/);
      expect(deps.stderrLines.join('\n')).toContain('Written before the failure (remove or keep by hand):');
      expect(deps.stderrLines.join('\n')).not.toMatch(/Rolled back/);

      const entries = await readdir(targetDir);
      expect(entries.sort()).toEqual(['package.json', 'src']);
    },
    30000
  );
});
