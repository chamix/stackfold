import Handlebars from 'handlebars';
import { describe, expect, it } from 'vitest';
import type { ActionStep, ScaffoldDefinition } from '../../src/core/authoring.js';
import { findPlaceholderProblems } from '../../src/core/templateReferences.js';
import electronStackfold from '../../src/plugins/electron-stackfold/scaffold.js';
import nodeCliStackfold from '../../src/plugins/node-cli-stackfold/scaffold.js';
import nodeHttpApiStackfold from '../../src/plugins/node-http-api-stackfold/scaffold.js';
import pluginBuilder from '../../src/plugins/plugin-builder/scaffold.js';
import pluginScaffold from '../../src/plugins/plugin-scaffold/scaffold.js';
import webAppStackfold from '../../src/plugins/web-app-stackfold/scaffold.js';

function write(content: unknown, path: unknown = 'out.txt', when?: unknown): ActionStep {
  return { action: 'writeFile', params: { path, content }, ...(when !== undefined ? { when } : {}) };
}

function definitionWith(steps: ActionStep[], hooks?: ScaffoldDefinition['hooks']): ScaffoldDefinition {
  return {
    id: 'fixture',
    description: 'A fixture.',
    questions: ['a', 'b'].map((id) => ({ id, message: id, type: 'input' as const })),
    steps,
    ...(hooks ? { hooks } : {}),
  };
}

/** The unknown names of a single template; `a` and `b` are the known ones. */
function unknownNames(content: string): string[] {
  return findPlaceholderProblems(definitionWith([write(content)])).flatMap((problem) =>
    'names' in problem ? problem.names : [`does not compile: ${problem.reason}`]
  );
}

const derive = (to: unknown): ActionStep => ({
  action: 'deriveAnswer',
  params: { from: 'a', to, transform: 'npm-slug' },
});

describe('findPlaceholderProblems: what counts as a reference', () => {
  it.each([
    ['{{x}}', ['x']],
    ['{{{x}}}', ['x']],
    ['{{&x}}', ['x']],
    ['{{~x~}}', ['x']],
    ['{{ x.y.z }}', ['x']],
    ['{{[my key]}}', ['my key']],
    ['{{"quoted"}}', ['quoted']],
    ['{{12}}', ['12']],
    ['{{#if x}}1{{/if}}', ['x']],
    ['{{#unless x}}1{{/unless}}', ['x']],
    ['{{#if a}}{{x}}{{else}}{{y}}{{/if}}', ['x', 'y']],
    ['{{#if a}}1{{else if x}}2{{/if}}', ['x']],
    ['{{#x}}1{{/x}}', ['x']],
    ['{{^x}}{{y}}{{/x}}', ['x', 'y']],
    ['{{lookup x "k"}}', ['x']],
    ['{{lookup a x}}', ['x']],
    ['{{#if (lookup x y)}}1{{/if}}', ['x', 'y']],
    ['{{#if (x)}}1{{/if}}', ['x']],
    ['{{log a level=x}}', ['x']],
    ['{{#each x}}1{{/each}}', ['x']],
    ['{{#with x}}1{{/with}}', ['x']],
    ['{{#each a}}1{{else}}{{x}}{{/each}}', ['x']],
    ['{{#with a}}1{{else}}{{x}}{{/with}}', ['x']],
    // These only look like `this` or `./x`.
    ['{{this-x}}', ['this-x']],
    ['{{[.x]}}', ['.x']],
    ['{{[./x]}}', ['./x']],
    ['{{[this]}}', ['this']],
    // Only as a helper is the name of a helper not a placeholder.
    ['{{#if log}}1{{/if}}', ['log']],
    // Two backslashes are a literal backslash and a real placeholder.
    ['\\\\{{x}}', ['x']],
  ])('%s reads %j', (content, names) => {
    expect(unknownNames(content)).toEqual(names);
  });

  it.each([
    'plain text',
    '{{a}} {{{b}}} {{~a}}',
    '{{a.length}}',
    '{{#if a}}{{b}}{{else if b}}{{a}}{{/if}}',
    '{{log "text"}}',
    '{{log}}',
    '{{! x }}{{!-- {{x}} --}}',
    '\\{{x}}',
    '$\\{{ x }}',
    '{{#each a}}{{x}}{{this}}{{@index}}{{../x}}{{/each}}',
    '{{#each a as |item|}}{{item}}{{/each}}',
    '{{#with a}}{{x}}{{/with}}',
    '{{#a}}{{x}}{{/a}}',
    '{{#if a as |x|}}{{x}}{{/if}}',
    '{{this}}{{.}}{{this.x}}{{this/x}}{{./x}}{{this.this-x}}{{this.[x]}}',
    '{{../x}}',
    '{{@root.x}}{{@x}}',
    '{{> x}}{{> x y z=w}}',
    '{{#> x}}{{y}}{{/x}}',
  ])('%s has nothing to report', (content) => {
    expect(unknownNames(content)).toEqual([]);
  });

  it('a block parameter only hides its name inside its own block', () => {
    expect(unknownNames('{{#if a as |x|}}{{x}}{{else}}{{x}}{{/if}}')).toEqual(['x']);
  });

  it('every simple name it reports really renders as empty text', () => {
    for (const content of ['{{x}}', '{{{x}}}', '{{ x.y }}', '{{[my key]}}', '{{"quoted"}}', '{{12}}', '{{#x}}1{{/x}}', '{{this-x}}', '{{[.x]}}', '{{[./x]}}', '{{[this]}}']) {
      expect(Handlebars.compile(content, { noEscape: true })({ a: 'A', b: 'B' }), content).toBe('');
    }
  });
});

describe('findPlaceholderProblems: known names', () => {
  it('a value derived in preInit is known, also from a step with "when"', () => {
    const hooks = { preInit: [{ ...derive('slug'), when: { var: 'a' } }] };
    expect(findPlaceholderProblems(definitionWith([write('{{slug}}')], hooks))).toEqual([]);
  });

  it('spaces around "to" do not count, as when the hook runs', () => {
    const hooks = { preInit: [derive(' slug ')] };
    expect(findPlaceholderProblems(definitionWith([write('{{slug}}')], hooks))).toEqual([]);
  });

  it('a value derived in postWrite or postInit is unknown: the files are rendered before', () => {
    const hooks = { postWrite: [derive('late')], postInit: [derive('later')] };
    expect(findPlaceholderProblems(definitionWith([write('{{late}} {{later}}')], hooks))).toEqual([
      { path: 'out.txt', names: ['late', 'later'] },
    ]);
  });

  it('only a literal "to" of deriveAnswer counts', () => {
    const hooks = {
      preInit: [derive({ var: 'a' }), { action: 'runHookCommand', params: { command: 'x', to: 'other' } }],
    };
    expect(findPlaceholderProblems(definitionWith([write('{{other}}')], hooks))).toEqual([
      { path: 'out.txt', names: ['other'] },
    ]);
  });
});

describe('findPlaceholderProblems: grouping', () => {
  it('names each unknown once per file, in order of appearance', () => {
    const steps = [write('{{y}}{{x}}{{y}}', 'one'), write('{{a}}', 'two'), write('{{x}}', 'three')];
    expect(findPlaceholderProblems(definitionWith(steps))).toEqual([
      { path: 'one', names: ['y', 'x'] },
      { path: 'three', names: ['x'] },
    ]);
  });

  it('two steps that write the same file share one problem', () => {
    const steps = [write('{{x}}', 'one'), write('{{y}}{{x}}', 'one', false)];
    expect(findPlaceholderProblems(definitionWith(steps))).toEqual([{ path: 'one', names: ['x', 'y'] }]);
  });

  it('steps with "when" are read, other actions are not', () => {
    const steps = [write('{{x}}', 'one', false), { action: 'runCommand', params: { command: '{{x}}', content: '{{x}}' } }];
    expect(findPlaceholderProblems(definitionWith(steps))).toEqual([{ path: 'one', names: ['x'] }]);
  });
});

describe('findPlaceholderProblems: a template that does not compile', () => {
  it.each([
    ['{{#if a}}', 'Parse error on line 1:'],
    ['{{#if a}}{{/each}}', "if doesn't match each - 1:3"],
    ['{{> p a b}}', 'Unsupported number of partial arguments: 2 - 1:0'],
  ])('%s gives the first line of the reason', (content, reason) => {
    expect(findPlaceholderProblems(definitionWith([write(content)]))).toEqual([{ path: 'out.txt', reason }]);
  });
});

describe('findPlaceholderProblems: labels for a computed path', () => {
  it.each([
    [{ var: 'a' }, '<a>'],
    [{ cat: ['src/', { var: 'a' }, '.ts'] }, 'src/<a>.ts'],
    [{ if: [{ var: 'a' }, 'x', 'y'] }, '{"if":[{"var":"a"},"x","y"]}'],
    [undefined, '(no path)'],
    [10n, '(no path)'],
  ])('%o', (path, label) => {
    const step = { action: 'writeFile', params: { path, content: '{{x}}' } };
    expect(findPlaceholderProblems(definitionWith([step]))).toEqual([{ path: label, names: ['x'] }]);
  });
});

describe('findPlaceholderProblems: malformed definitions', () => {
  it.each([
    undefined,
    null,
    'text',
    [],
    {},
    { steps: 'x', questions: 1, hooks: 2 },
    { steps: [null, 1, {}, { action: 'writeFile' }, write(1), write(undefined)], questions: [null, {}, { id: 1 }] },
    { steps: [], hooks: { preInit: 'x' } },
    { steps: [], hooks: { preInit: [null, { action: 'deriveAnswer' }] } },
  ])('%j gives no problems and does not throw', (definition) => {
    expect(findPlaceholderProblems(definition as unknown as ScaffoldDefinition)).toEqual([]);
  });
});

describe('findPlaceholderProblems: definitions that throw when read', () => {
  /** `target` with a `key` that returns `values` one read at a time, and then throws. */
  function throwing<T extends object>(target: T, key: PropertyKey, ...values: unknown[]): T {
    return Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get() {
        if (values.length === 0) throw new Error('lazy');
        return values.shift();
      },
    });
  }

  const params = (): object => ({ path: 'lazy.txt', content: '{{x}}' });
  const others = [write('{{y}}', 'before'), write('{{#if a}}', 'after')];
  const otherProblems = [
    { path: 'before', names: ['y'] },
    { path: 'after', reason: 'Parse error on line 1:' },
  ];

  it.each([
    ['content', { action: 'writeFile', params: throwing(params(), 'content') }],
    ['path', { action: 'writeFile', params: throwing(params(), 'path') }],
    ['params', throwing({ action: 'writeFile' }, 'params')],
    ['action', throwing({ params: params() }, 'action')],
  ])('skips a step with an unreadable "%s" and still checks the others', (_label, step) => {
    const steps = [others[0], step, others[1]] as ActionStep[];
    expect(findPlaceholderProblems(definitionWith(steps))).toEqual(otherProblems);
  });

  it('skips a step the array itself cannot give', () => {
    const steps = throwing([others[0], undefined, others[1]], 1) as ActionStep[];
    expect(findPlaceholderProblems(definitionWith(steps))).toEqual(otherProblems);
  });

  it('reads "content" once, so a second read that throws does not matter', () => {
    const step = { action: 'writeFile', params: throwing(params(), 'content', '{{x}}') };
    expect(findPlaceholderProblems(definitionWith([step]))).toEqual([{ path: 'lazy.txt', names: ['x'] }]);
  });

  it('has nothing to report when "steps" cannot be read', () => {
    expect(findPlaceholderProblems(throwing(definitionWith([]), 'steps'))).toEqual([]);

    const unreadable = new Proxy(others, {
      get() {
        throw new Error('lazy');
      },
    });
    expect(findPlaceholderProblems(definitionWith(unreadable))).toEqual([]);
  });

  it.each([
    ['a question id', { ...definitionWith(others), questions: [{ id: 'a' }, throwing({}, 'id')] }],
    ['questions', throwing(definitionWith(others), 'questions')],
    ['hooks', throwing(definitionWith(others), 'hooks')],
    ['preInit', { ...definitionWith(others), hooks: throwing({}, 'preInit') }],
    ['"to" in preInit', definitionWith(others, { preInit: [{ action: 'deriveAnswer', params: throwing({}, 'to') }] })],
  ])('calls no name unknown when it cannot read %s, but still reports what does not compile', (_label, definition) => {
    expect(findPlaceholderProblems(definition as ScaffoldDefinition)).toEqual([otherProblems[1]]);
  });
});

describe('findPlaceholderProblems: included plugins', () => {
  it.each(
    [electronStackfold, nodeCliStackfold, nodeHttpApiStackfold, pluginBuilder, pluginScaffold, webAppStackfold].map(
      (definition) => ({ id: definition.id, definition })
    )
  )('$id has no problems', ({ definition }) => {
    expect(definition.steps.some((step) => step.action === 'writeFile')).toBe(true);
    expect(findPlaceholderProblems(definition)).toEqual([]);
  });
});
