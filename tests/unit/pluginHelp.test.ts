import { describe, expect, it } from 'vitest';
import {
  formatPluginInfo,
  formatPluginListEntry,
  pluginDisplayName,
  toPluginDetails,
  toPluginSummary,
} from '../../src/cli/pluginHelp.js';
import type { QuestionDefinition, StackfoldPlugin } from '../../src/core/types.js';

function fakePlugin(overrides: Partial<StackfoldPlugin> & { id: string; description: string }): StackfoldPlugin {
  return {
    questions: () => [],
    buildBlueprint: () => ({ files: [], postActions: [] }),
    ...overrides,
  };
}

describe('pluginDisplayName', () => {
  it('falls back to the plugin id when help.name is absent', () => {
    const plugin = fakePlugin({ id: 'web-app-spa', description: 'desc' });
    expect(pluginDisplayName(plugin)).toBe('web-app-spa');
  });

  it('falls back to the plugin id when help itself is absent', () => {
    const plugin = fakePlugin({ id: 'web-app-spa', description: 'desc', help: {} });
    expect(pluginDisplayName(plugin)).toBe('web-app-spa');
  });

  it('uses help.name when provided', () => {
    const plugin = fakePlugin({ id: 'web-app-spa', description: 'desc', help: { name: 'Web App (SPA)' } });
    expect(pluginDisplayName(plugin)).toBe('Web App (SPA)');
  });
});

describe('formatPluginListEntry', () => {
  it('returns a heading line plus the description on its own indented line, with no help ' +
    '(name falls back to id, so no parens)', () => {
    const plugin = fakePlugin({ id: 'fake', description: 'fake description' });
    expect(formatPluginListEntry(plugin)).toEqual(['fake', '    fake description']);
  });

  it('includes the plugin id in parens alongside the display name when help.name is set — ' +
    'the id is the literal value `stackfold init <stack>` expects (manual testing finding, 2026-10-18: ' +
    'list used to print only the display name, with no way to recover the id from it)', () => {
    const plugin = fakePlugin({ id: 'fake', description: 'fake description', help: { name: 'Fake Stack' } });
    expect(formatPluginListEntry(plugin)).toEqual(['Fake Stack (fake)', '    fake description']);
  });

  it('word-wraps a description longer than the list width onto several indented lines, ' +
    'never splitting a word (visual-readability fix, 2026-10-27: a long description used to run ' +
    'past the terminal edge as one line and wrap wherever the terminal happened to break it)', () => {
    const longDescription =
      'Electron plus TypeScript desktop app shell with sandboxed windows, an external link policy, ' +
      'and a narrow preload bridge, authored declaratively via the scaffold authoring system as a ' +
      'functional port of the hand written plugin it replaces.';
    const plugin = fakePlugin({ id: 'fake', description: longDescription });
    const lines = formatPluginListEntry(plugin);

    expect(lines[0]).toBe('fake');
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines.slice(1)) {
      expect(line.startsWith('    ')).toBe(true);
      expect(line.length).toBeLessThanOrEqual(80);
    }
    expect(lines.slice(1).join(' ').replace(/\s+/g, ' ').trim()).toBe(longDescription);
  });
});

describe('formatPluginInfo', () => {
  it('omits the details section entirely when help is absent', () => {
    const plugin = fakePlugin({ id: 'fake', description: 'fake description' });
    const lines = formatPluginInfo(plugin);

    expect(lines).toEqual(['fake', 'fake description']);
  });

  it('omits the details section when help is present but details is not', () => {
    const plugin = fakePlugin({ id: 'fake', description: 'fake description', help: { name: 'Fake Stack' } });
    const lines = formatPluginInfo(plugin);

    expect(lines).toEqual(['Fake Stack (fake)', 'fake description']);
  });

  it('includes the details block when provided, after a blank line', () => {
    const plugin = fakePlugin({
      id: 'fake',
      description: 'fake description',
      help: { name: 'Fake Stack', details: 'Longer prose about the plugin.' },
    });
    const lines = formatPluginInfo(plugin);

    expect(lines).toEqual(['Fake Stack (fake)', 'fake description', '', 'Longer prose about the plugin.']);
  });

  it('lists questions, including a default when one is declared', () => {
    const questions: QuestionDefinition[] = [
      { id: 'appName', message: 'Application name', type: 'input', default: 'my-app' },
      { id: 'includeFoo', message: 'Include foo?', type: 'confirm', default: false },
    ];
    const plugin = fakePlugin({ id: 'fake', description: 'fake description', questions: () => questions });
    const lines = formatPluginInfo(plugin);

    expect(lines).toEqual([
      'fake',
      'fake description',
      '',
      'Questions:',
      '  appName (input): Application name [default: my-app]',
      '  includeFoo (confirm): Include foo? [default: false]',
    ]);
  });

  it('omits the questions section entirely when there are none', () => {
    const plugin = fakePlugin({ id: 'fake', description: 'fake description' });
    expect(formatPluginInfo(plugin)).not.toContain('Questions:');
  });

  it('shows every choice of a select question, before its default', () => {
    const questions: QuestionDefinition[] = [
      { id: 'flavor', message: 'Flavor', type: 'select', choices: ['a', 'b', 'c'], default: 'b' },
      { id: 'size', message: 'Size', type: 'select', choices: ['small', 'large'] },
    ];
    const plugin = fakePlugin({ id: 'fake', description: 'fake description', questions: () => questions });

    expect(formatPluginInfo(plugin).slice(-2)).toEqual([
      '  flavor (select): Flavor [one of: a, b, c] [default: b]',
      '  size (select): Size [one of: small, large]',
    ]);
  });

  it('shows no choices part when there is nothing to choose from', () => {
    const questions: QuestionDefinition[] = [
      { id: 'none', message: 'None', type: 'select' },
      { id: 'empty', message: 'Empty', type: 'select', choices: [] },
      { id: 'text', message: 'Text', type: 'input', choices: ['ignored'] },
    ];
    const plugin = fakePlugin({ id: 'fake', description: 'fake description', questions: () => questions });

    expect(formatPluginInfo(plugin).slice(-3)).toEqual([
      '  none (select): None',
      '  empty (select): Empty',
      '  text (input): Text',
    ]);
  });
});

describe('toPluginSummary', () => {
  it('has exactly id, name and description', () => {
    const plugin = fakePlugin({ id: 'fake', description: 'desc', help: { name: 'Fake Stack', details: 'More.' } });
    expect(toPluginSummary(plugin)).toStrictEqual({ id: 'fake', name: 'Fake Stack', description: 'desc' });
  });

  it('falls back to the id as the name', () => {
    const plugin = fakePlugin({ id: 'fake', description: 'desc' });
    expect(toPluginSummary(plugin)).toStrictEqual({ id: 'fake', name: 'fake', description: 'desc' });
  });
});

describe('toPluginDetails', () => {
  // toStrictEqual tells an omitted field from one that is present but undefined.
  it('omits every optional field that is absent', () => {
    const plugin = fakePlugin({
      id: 'fake',
      description: 'desc',
      questions: () => [{ id: 'appName', message: 'Name', type: 'input' }],
    });

    expect(toPluginDetails(plugin)).toStrictEqual({
      id: 'fake',
      name: 'fake',
      description: 'desc',
      questions: [{ id: 'appName', message: 'Name', type: 'input' }],
    });
  });

  it('has an empty questions list when the plugin asks nothing', () => {
    expect(toPluginDetails(fakePlugin({ id: 'fake', description: 'desc' })).questions).toStrictEqual([]);
  });

  it('copies details, choices, falsy defaults and every kind of constraint', () => {
    const questions: QuestionDefinition[] = [
      { id: 'flavor', message: 'Flavor', type: 'select', choices: ['a', 'b'], default: 'b' },
      { id: 'flag', message: 'Flag?', type: 'confirm', default: false },
      { id: 'author', message: 'Author', type: 'input', default: '' },
      {
        id: 'appName',
        message: 'Name',
        type: 'input',
        constraints: {
          trim: true,
          minLength: { value: 1, message: 'too short' },
          maxLength: { value: 9, message: 'too long' },
          rules: [
            { matches: '^[a-z]', message: 'start with a letter' },
            { notMatches: '\\.$', message: 'no final dot' },
          ],
        },
      },
      { id: 'partial', message: 'Partial', type: 'input', constraints: { minLength: { value: 0, message: 'm' } } },
    ];
    const plugin = fakePlugin({
      id: 'fake',
      description: 'desc',
      help: { name: 'Fake Stack', details: 'More prose.' },
      questions: () => questions,
    });

    expect(toPluginDetails(plugin)).toStrictEqual({
      id: 'fake',
      name: 'Fake Stack',
      description: 'desc',
      details: 'More prose.',
      questions,
    });
  });

  it('never lets an undeclared field or validate through, at any level', () => {
    const question = {
      id: 'appName',
      message: 'Name',
      type: 'input',
      validate: () => true,
      internal: 1,
      constraints: {
        internal: 2,
        minLength: { value: 1, message: 'm', internal: 3 },
        rules: [{ matches: 'x', message: 'm', internal: 4 }],
      },
    } as unknown as QuestionDefinition;
    const plugin = {
      ...fakePlugin({ id: 'fake', description: 'desc', questions: () => [question] }),
      internal: 5,
    } as StackfoldPlugin;

    expect(toPluginDetails(plugin)).toStrictEqual({
      id: 'fake',
      name: 'fake',
      description: 'desc',
      questions: [
        {
          id: 'appName',
          message: 'Name',
          type: 'input',
          constraints: { minLength: { value: 1, message: 'm' }, rules: [{ matches: 'x', message: 'm' }] },
        },
      ],
    });
  });

  it('agrees with the text output: choices only on a select question', () => {
    const plugin = fakePlugin({
      id: 'fake',
      description: 'desc',
      questions: () => [{ id: 'text', message: 'Text', type: 'input', choices: ['ignored'] }],
    });

    expect(toPluginDetails(plugin).questions).toStrictEqual([{ id: 'text', message: 'Text', type: 'input' }]);
  });
});
