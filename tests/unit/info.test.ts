import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { registerInfoCommand, runInfo } from '../../src/cli/commands/info.js';
import type { PluginRegistry } from '../../src/core/ports.js';
import type { StackfoldPlugin } from '../../src/core/types.js';

function fakePlugin(id: string, description: string, help?: StackfoldPlugin['help']): StackfoldPlugin {
  return {
    id,
    description,
    help,
    questions: () => [],
    buildBlueprint: () => ({ files: [], postActions: [] }),
  };
}

describe('runInfo', () => {
  it('prints the resolved plugin\'s formatted info and returns 0', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const plugin = fakePlugin('fake', 'fake description', { name: 'Fake Stack', details: 'More prose.' });
    const registry: PluginRegistry = {
      resolve: async (id) => (id === 'fake' ? plugin : undefined),
      list: async () => [plugin],
    };

    const code = await runInfo('fake', { registry, stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) });

    expect(code).toBe(0);
    expect(stdout).toEqual(['Fake Stack (fake)', 'fake description', '', 'More prose.']);
    expect(stderr).toEqual([]);
  });

  it('reports an unknown stack as a single stderr line, without listing the catalog, and returns 1', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let listCalls = 0;
    const plugin = fakePlugin('fake', 'fake description');
    const registry: PluginRegistry = {
      resolve: async () => undefined,
      list: async () => {
        listCalls += 1;
        return [plugin];
      },
    };

    const code = await runInfo('rails', { registry, stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) });

    expect(code).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(['stackfold info: unknown stack "rails". Run `stackfold list` to see the available stacks. A plugin registered with --project is only found from its own project, up to the nearest folder with a package.json.']);
    expect(listCalls).toBe(0);
  });
});

describe.each([{ json: false }, { json: true }])('runInfo on a removed stack, %j', (options) => {
  async function info(id: string, plugins: StackfoldPlugin[] = []) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const registry: PluginRegistry = {
      resolve: async (wanted) => plugins.find((plugin) => plugin.id === wanted),
      list: async () => plugins,
    };
    const code = await runInfo(id, { registry, stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) }, options);
    return { code, stdout, stderr };
  }

  it('names the successor in one stderr line, prints nothing on stdout and returns 1', async () => {
    expect(await info('electron-ts')).toEqual({
      code: 1,
      stdout: [],
      stderr: [
        'stackfold info: "electron-ts" was removed in 3.0.0. Use "electron-stackfold", which generates the same project.',
      ],
    });
  });

  it('describes a registered plugin that reuses the id', async () => {
    const result = await info('electron-ts', [fakePlugin('electron-ts', 'external description')]);

    expect(result.code).toBe(0);
    expect(result.stdout.join('\n')).toContain('external description');
    expect(result.stderr).toEqual([]);
  });

  it.each(['__proto__', 'constructor', 'toString'])('%s is an unknown stack, not a removed one', async (id) => {
    const result = await info(id);

    expect(result.code).toBe(1);
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toContain(`stackfold info: unknown stack "${id}".`);
  });
});

describe('info --json', () => {
  const plugin: StackfoldPlugin = {
    ...fakePlugin('fake', 'fake description', { name: 'Fake Stack', details: 'More prose.' }),
    questions: () => [
      { id: 'flavor', message: 'Flavor', type: 'select', choices: ['a', 'b'], default: 'a', validate: () => true },
    ],
  };
  const registry: PluginRegistry = {
    resolve: async (id) => (id === 'fake' ? plugin : undefined),
    list: async () => [plugin],
  };

  it('writes one JSON document describing the plugin and returns 0', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runInfo(
      'fake',
      { registry, stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) },
      { json: true }
    );

    expect(code).toBe(0);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toEqual({
      id: 'fake',
      name: 'Fake Stack',
      description: 'fake description',
      details: 'More prose.',
      questions: [{ id: 'flavor', message: 'Flavor', type: 'select', choices: ['a', 'b'], default: 'a' }],
    });
    expect(stderr).toEqual([]);
  });

  it('keeps the stderr message and exit code of an unknown stack, with nothing on stdout', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runInfo(
      'rails',
      { registry, stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) },
      { json: true }
    );

    expect(code).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(['stackfold info: unknown stack "rails". Run `stackfold list` to see the available stacks. A plugin registered with --project is only found from its own project, up to the nearest folder with a package.json.']);
  });

  it('is wired to the --json flag of the command', async () => {
    const stdout: string[] = [];
    const program = new Command();
    program.exitOverride();
    registerInfoCommand(program, { registry, stdout: (l) => stdout.push(l), stderr: () => {} });
    const previousExitCode = process.exitCode;

    try {
      await program.parseAsync(['info', 'fake', '--json'], { from: 'user' });
      expect(process.exitCode).toBe(0);
    } finally {
      process.exitCode = previousExitCode;
    }

    expect(JSON.parse(stdout.join('\n'))).toMatchObject({ id: 'fake' });
  });
});
