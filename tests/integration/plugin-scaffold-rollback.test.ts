import { realpathSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runInit, type InitCommandDependencies } from '../../src/cli/commands/init.js';
import { compileScaffold } from '../../src/core/authoring.js';
import type { ProcessRunner } from '../../src/core/ports.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import { NodeFileRemover, NodeFileWriter } from '../../src/infra/fs.js';
import { StaticPluginRegistry } from '../../src/infra/pluginLoader.js';
import { ExecaProcessRunner } from '../../src/infra/processRunner.js';
import pluginScaffoldDefinition from '../../src/plugins/plugin-scaffold/scaffold.js';

/**
 * `plugin-scaffold`'s `scaffold synth` step runs in `postWrite`, the stage the
 * orchestrator rolls back, so a failed synth must not leave a half-made
 * plugin behind (default), and `--keep-on-failure` must still keep the files.
 *
 * Real: orchestrator, `NodeFileWriter` and `NodeFileRemover`. Declared double:
 * the `stackfold scaffold synth` command is made to fail. The behavior under test
 * is the rollback, not the spawn of a `stackfold` binary (that one is proven
 * by `smoke:pack` / `e2e:plugin-scaffold`).
 */
const evaluator = new JsonLogicExpressionEvaluator();
const PLUGIN_ID = 'rollback-probe';

let projectDir: string;
let originalCwd: string;

beforeEach(async () => {
  originalCwd = process.cwd();
  projectDir = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-scaffold-rollback-')));
});

afterEach(async () => {
  process.chdir(originalCwd);
  await rm(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface SynthCall {
  args: string[];
  cwd: string | undefined;
}

function makeDeps(synthCalls: SynthCall[]): InitCommandDependencies & { stderrLines: string[] } {
  const real = new ExecaProcessRunner();
  const processRunner: ProcessRunner = {
    async run(command, args, options) {
      if (command === 'stackfold' && args[0] === 'scaffold' && args[1] === 'synth') {
        synthCalls.push({ args, cwd: options?.cwd });
        throw new Error('simulated "stackfold scaffold synth" failure');
      }
      await real.run(command, args, options);
    },
  };
  const stderrLines: string[] = [];
  return {
    registry: new StaticPluginRegistry([compileScaffold(pluginScaffoldDefinition, evaluator)]),
    ports: {
      prompter: {
        ask: async () => ({ pluginId: PLUGIN_ID, displayName: 'Probe', description: 'Probe plugin.', author: 'Test' }),
      },
      fileWriter: new NodeFileWriter(),
      fileRemover: new NodeFileRemover(),
      processRunner,
    },
    opener: { open: async () => {} },
    cwd: () => projectDir,
    stdout: () => {},
    stderr: (l) => stderrLines.push(l),
    stderrLines,
  };
}

async function runFailingInit(keepOnFailure: boolean) {
  const synthCalls: SynthCall[] = [];
  const deps = makeDeps(synthCalls);
  // Invoked from the parent of the target directory, like a user would.
  process.chdir(projectDir);
  let code: number;
  try {
    code = await runInit('plugin-scaffold', join(projectDir, PLUGIN_ID), deps, { open: false, keepOnFailure });
  } finally {
    process.chdir(originalCwd);
  }
  return { code, deps, synthCalls };
}

describe('plugin-scaffold — a failing "scaffold synth" rolls the init back', () => {
  it(
    'exits 1, removes the 4 written files and reports the rollback (target directory itself is kept)',
    async () => {
      const { code, deps, synthCalls } = await runFailingInit(false);

      expect(synthCalls).toEqual([{ args: ['scaffold', 'synth', '.'], cwd: join(projectDir, PLUGIN_ID) }]);
      expect(code).toBe(1);
      expect(deps.stderrLines.join('\n')).toContain('simulated "stackfold scaffold synth" failure');
      expect(deps.stderrLines.join('\n')).toContain('Rolled back 4 file(s)');
      await expect(readdir(join(projectDir, PLUGIN_ID))).resolves.toEqual([]);
    },
    30000
  );

  it(
    'with keepOnFailure the 4 files stay and no rollback is reported',
    async () => {
      const { code, deps } = await runFailingInit(true);

      expect(code).toBe(1);
      expect(deps.stderrLines.join('\n')).not.toMatch(/Rolled back/);
      const entries = await readdir(join(projectDir, PLUGIN_ID));
      expect(entries.sort()).toEqual(['package.json', 'scaffold.test.ts', 'scaffold.ts', 'templates']);
    },
    30000
  );
});
