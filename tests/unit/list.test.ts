import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { registerListCommand, runList } from '../../src/cli/commands/list.js';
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

describe('runList', () => {
  it('lists every registered plugin as its own block, separated by a blank line', async () => {
    const stdout: string[] = [];
    const registry: PluginRegistry = {
      resolve: async () => undefined,
      list: async () => [fakePlugin('fake', 'fake description'), fakePlugin('other', 'other description')],
    };

    await runList({ registry, stdout: (l) => stdout.push(l) });

    expect(stdout).toEqual([
      'Available stacks:',
      '  fake',
      '      fake description',
      '',
      '  other',
      '      other description',
    ]);
  });

  it('uses the display name from help.name when present', async () => {
    const stdout: string[] = [];
    const registry: PluginRegistry = {
      resolve: async () => undefined,
      list: async () => [fakePlugin('fake', 'fake description', { name: 'Fake Stack' })],
    };

    await runList({ registry, stdout: (l) => stdout.push(l) });

    expect(stdout).toEqual(['Available stacks:', '  Fake Stack (fake)', '      fake description']);
  });

  it('reports no plugins registered rather than an empty list', async () => {
    const stdout: string[] = [];
    const registry: PluginRegistry = { resolve: async () => undefined, list: async () => [] };

    await runList({ registry, stdout: (l) => stdout.push(l) });

    expect(stdout).toEqual(['No plugins registered.']);
  });
});

describe('list --json', () => {
  function registryOf(plugins: StackfoldPlugin[]): PluginRegistry {
    return { resolve: async () => undefined, list: async () => plugins };
  }

  it('writes one JSON document with the id, name and description of every plugin', async () => {
    const stdout: string[] = [];
    const registry = registryOf([
      fakePlugin('fake', 'fake description', { name: 'Fake Stack', details: 'More.' }),
      fakePlugin('other', 'other description'),
    ]);

    await runList({ registry, stdout: (l) => stdout.push(l) }, { json: true });

    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toEqual({
      stacks: [
        { id: 'fake', name: 'Fake Stack', description: 'fake description' },
        { id: 'other', name: 'other', description: 'other description' },
      ],
    });
  });

  it('writes an empty list, not a sentence, when there are no plugins', async () => {
    const stdout: string[] = [];

    await runList({ registry: registryOf([]), stdout: (l) => stdout.push(l) }, { json: true });

    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toEqual({ stacks: [] });
  });

  it('is wired to the --json flag of the command', async () => {
    const stdout: string[] = [];
    const program = new Command();
    program.exitOverride();
    registerListCommand(program, { registry: registryOf([]), stdout: (l) => stdout.push(l) });

    await program.parseAsync(['list', '--json'], { from: 'user' });

    expect(JSON.parse(stdout.join('\n'))).toEqual({ stacks: [] });
  });
});
