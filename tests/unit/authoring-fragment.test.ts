import Handlebars from 'handlebars';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ActionStep } from '../../src/core/authoring.js';
import type { Answers, QuestionDefinition } from '../../src/core/types.js';
import {
  composeFragments,
  mergeHooks,
  mountFragment,
  resetFragmentNamespaceRegistry,
  type Fragment,
} from '../../src/authoring/fragment.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import { file } from '../../src/authoring/builder.js';

const evaluator = new JsonLogicExpressionEvaluator();

function renderHandlebars(content: string, answers: Answers): string {
  return Handlebars.compile(content, { noEscape: true, strict: false })(answers);
}

/** A minimal question, just enough shape for `mountFragment()`'s own concerns (id/type). */
function q(id: string, type: QuestionDefinition['type'] = 'input'): QuestionDefinition {
  return { id, message: id, type };
}

beforeEach(() => {
  resetFragmentNamespaceRegistry();
});

// ---------------------------------------------------------------------------
// D4 — namespace collision registry, owned by mountFragment() itself.
// ---------------------------------------------------------------------------

describe('mountFragment — namespace registry (D4)', () => {
  const emptyFragment = (): Fragment => ({ questions: [], steps: [] });

  it('mounts successfully the first time a namespace is used', () => {
    expect(() => mountFragment(emptyFragment, {}, { namespace: 'license' })).not.toThrow();
  });

  it('throws immediately, at mount time, when a namespace is reused', () => {
    mountFragment(emptyFragment, {}, { namespace: 'license' });
    expect(() => mountFragment(emptyFragment, {}, { namespace: 'license' })).toThrow(/license/);
  });

  it('throws before factory() runs for the colliding mount', () => {
    mountFragment(emptyFragment, {}, { namespace: 'license' });
    let factoryRan = false;
    const trackedFactory = (): Fragment => {
      factoryRan = true;
      return emptyFragment();
    };
    expect(() => mountFragment(trackedFactory, {}, { namespace: 'license' })).toThrow();
    expect(factoryRan).toBe(false);
  });

  it('resetFragmentNamespaceRegistry() allows a namespace to be reused across independent test cases', () => {
    mountFragment(emptyFragment, {}, { namespace: 'license' });
    resetFragmentNamespaceRegistry();
    expect(() => mountFragment(emptyFragment, {}, { namespace: 'license' })).not.toThrow();
  });

  it('two different namespaces never collide with each other', () => {
    expect(() => {
      mountFragment(emptyFragment, {}, { namespace: 'license' });
      mountFragment(emptyFragment, {}, { namespace: 'readme' });
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// D1/D3 — default namespaced questions + explicit `inputs` override wiring.
// ---------------------------------------------------------------------------

describe('mountFragment — default namespacing + inputs override (D1/D3)', () => {
  const licenseFragment = (): Fragment => ({
    questions: [q('author'), q('includeAuthor', 'confirm')],
    steps: [{ action: 'writeFile', params: { path: 'LICENSE', content: '{{author}}' } }],
  });

  it('namespaces every local question id to "${namespace}__${id}" by default', () => {
    const mounted = mountFragment(licenseFragment, {}, { namespace: 'license' });
    expect(mounted.questions.map((question) => question.id)).toEqual(['license__author', 'license__includeAuthor']);
  });

  it('an id overridden via "inputs" is omitted entirely from questions[]', () => {
    const mounted = mountFragment(licenseFragment, {}, {
      namespace: 'license',
      inputs: { author: 'root__author' },
    });
    expect(mounted.questions.map((question) => question.id)).toEqual(['license__includeAuthor']);
  });

  it('rewrites internal references to an overridden id to the external id, not a namespaced one', () => {
    const mounted = mountFragment(licenseFragment, {}, {
      namespace: 'license',
      inputs: { author: 'root__author' },
    });
    const step = mounted.steps[0] as ActionStep;
    expect((step.params as { content: string }).content).toBe('{{root__author}}');
  });

  it('never calls factory() with live answers — only the authoring-time props it was given', () => {
    const propsSeen: unknown[] = [];
    const factory = (props: { greeting: string }): Fragment => {
      propsSeen.push(props);
      return { questions: [], steps: [] };
    };
    mountFragment(factory, { greeting: 'hi' }, { namespace: 'ns' });
    expect(propsSeen).toEqual([{ greeting: 'hi' }]);
  });
});

// ---------------------------------------------------------------------------
// D5 — rewrite engine, ported from the Task 040 spike
// (.agents/scratch/spike-namespace-rewrite.mjs). Render-output equivalence
// is the actual assertion in every case: compile the fragment unnamespaced
// (against local-id answers) and namespaced (against qualified-id answers,
// via a real mountFragment() call), and compare the two real renders.
// ---------------------------------------------------------------------------

describe('mountFragment — Handlebars rewrite engine (D5, ported spike battery)', () => {
  /** Mounts a single writeFile fragment with the given template as its content, returning the rewritten content. */
  function mountedContent(tpl: string, localIds: string[], namespace = 'license'): string {
    const fragment = (): Fragment => ({
      questions: localIds.map((id) => q(id)),
      steps: [{ action: 'writeFile', params: { path: 'OUT', content: tpl } }],
    });
    const mounted = mountFragment(fragment, {}, { namespace });
    const step = mounted.steps[0] as ActionStep;
    return (step.params as { content: string }).content;
  }

  it('bare var simple', () => {
    const tpl = 'Copyright (c) {{author}}';
    const rendA = renderHandlebars(tpl, { author: 'Camilo' });
    const rendB = renderHandlebars(mountedContent(tpl, ['author']), { license__author: 'Camilo' });
    expect(rendB).toBe(rendA);
  });

  it('adversarial: id is a substring of another identifier (authorEmail) — never touched', () => {
    const tpl = 'Contact: {{authorEmail}}, by {{author}}';
    const rendA = renderHandlebars(tpl, { authorEmail: 'c@x.com', author: 'Camilo' });
    const rewritten = mountedContent(tpl, ['author']);
    expect(rewritten).toContain('{{authorEmail}}');
    expect(rewritten).not.toContain('license__authorEmail');
    const rendB = renderHandlebars(rewritten, { authorEmail: 'c@x.com', license__author: 'Camilo' });
    expect(rendB).toBe(rendA);
  });

  it('#if block + bare var inside', () => {
    const tpl = '{{#if includeAuthor}}Author: {{author}}{{/if}}';
    const rendA = renderHandlebars(tpl, { includeAuthor: true, author: 'Camilo' });
    const rendB = renderHandlebars(mountedContent(tpl, ['author', 'includeAuthor']), {
      license__includeAuthor: true,
      license__author: 'Camilo',
    });
    expect(rendB).toBe(rendA);
  });

  it('#unless block', () => {
    const tpl = '{{#unless includeAuthor}}Anonymous{{/unless}}{{#if includeAuthor}}{{author}}{{/if}}';
    const rendA = renderHandlebars(tpl, { includeAuthor: false, author: 'Camilo' });
    const rendB = renderHandlebars(mountedContent(tpl, ['author', 'includeAuthor']), {
      license__includeAuthor: false,
      license__author: 'Camilo',
    });
    expect(rendB).toBe(rendA);
  });

  it('varied internal whitespace: {{ author }}, {{#if  includeAuthor }}', () => {
    const tpl = '{{ author }} / {{#if  includeAuthor }}yes{{/if}}';
    const rendA = renderHandlebars(tpl, { author: 'Camilo', includeAuthor: true });
    const rendB = renderHandlebars(mountedContent(tpl, ['author', 'includeAuthor']), {
      license__author: 'Camilo',
      license__includeAuthor: true,
    });
    expect(rendB).toBe(rendA);
  });

  it('{{else}} with no id passes through untouched', () => {
    const tpl = '{{#if includeAuthor}}{{author}}{{else}}anon{{/if}}';
    const rendA = renderHandlebars(tpl, { includeAuthor: false, author: 'Camilo' });
    const rendB = renderHandlebars(mountedContent(tpl, ['author', 'includeAuthor']), {
      license__includeAuthor: false,
      license__author: 'Camilo',
    });
    expect(rendB).toBe(rendA);
  });

  it('multiple occurrences of the same id', () => {
    const tpl = '{{author}} wrote this. Thanks {{author}}!';
    const rendA = renderHandlebars(tpl, { author: 'Camilo' });
    const rendB = renderHandlebars(mountedContent(tpl, ['author']), { license__author: 'Camilo' });
    expect(rendB).toBe(rendA);
  });

  it('id inside a JSON-escaped string (same shape as a real package.json template)', () => {
    const tpl = '{\n  "author": "{{author}}"\n}';
    const rendA = renderHandlebars(tpl, { author: 'Camilo' });
    const rendB = renderHandlebars(mountedContent(tpl, ['author']), { license__author: 'Camilo' });
    expect(rendB).toBe(rendA);
  });

  it('nesting: a fragment-internal mountFragment() call is namespaced again by the outer mount, two levels deep', () => {
    // Mimics the spec's recursive-by-construction invariant (D2/Step 0 item
    // 4): readmeFragment() internally mounts licenseFragment() under
    // 'license', producing an already-qualified 'license__author' id; the
    // outer mount (namespace 'readme') must prefix that once more, to
    // 'readme__license__author' — no special-cased nesting logic anywhere.
    const innerLicenseFragment = (): Fragment => ({
      questions: [q('author')],
      steps: [{ action: 'writeFile', params: { path: 'LICENSE', content: '{{author}}' } }],
    });
    const outerReadmeFragment = (): Fragment => {
      const license = mountFragment(innerLicenseFragment, {}, { namespace: 'license' });
      return {
        questions: [...license.questions],
        steps: [
          ...license.steps,
          { action: 'writeFile', params: { path: 'README.md', content: 'See {{license__author}}' } },
        ],
      };
    };

    const mounted = mountFragment(outerReadmeFragment, {}, { namespace: 'readme' });
    expect(mounted.questions.map((question) => question.id)).toEqual(['readme__license__author']);

    const licenseStep = mounted.steps[0] as ActionStep;
    const readmeStep = mounted.steps[1] as ActionStep;
    expect((licenseStep.params as { content: string }).content).toBe('{{readme__license__author}}');
    expect((readmeStep.params as { content: string }).content).toBe('See {{readme__license__author}}');

    const rendA = renderHandlebars('See {{license__author}}', { license__author: 'Camilo' });
    const rendB = renderHandlebars((readmeStep.params as { content: string }).content, {
      readme__license__author: 'Camilo',
    });
    expect(rendB).toBe(rendA);
  });
});

// ---------------------------------------------------------------------------
// Backlog items 3-4 (review Task 041, 2026-10-24; fixed Task 047,
// 2026-10-27): two literalKeys-holding actions carry local-id references
// that the rewrite engine above never touched — `writeFile`'s
// `jsonEscapeKeys`-family fields (array of local ids) and `deriveAnswer`'s
// `from`/`to` (single local-id strings). Neither bug is exercised by any
// real plugin today (confirmed: no shipped fragment combines
// `mountFragment()` with either), so every case here is a from-scratch
// regression battery, not a port of an existing spike.
// ---------------------------------------------------------------------------

describe('mountFragment — id-bearing literalKeys rewrite (Task 047)', () => {
  it.each(['jsonEscapeKeys', 'jsEscapeKeys', 'htmlEscapeKeys', 'scriptCloseEscapeKeys'] as const)(
    'rewrites a local id inside writeFile\'s "%s" to its namespaced form',
    (escapeKeyField) => {
      const fragment = (): Fragment => ({
        questions: [q('author')],
        steps: [
          {
            action: 'writeFile',
            params: { path: 'OUT', content: '{{author}}', [escapeKeyField]: ['author'] },
          },
        ],
      });

      const mounted = mountFragment(fragment, {}, { namespace: 'license' });
      const step = mounted.steps[0] as ActionStep;
      const params = step.params as Record<string, unknown>;

      expect(params[escapeKeyField]).toEqual(['license__author']);
    }
  );

  it('leaves an id absent from idMap inside jsonEscapeKeys untouched — same "unknown id passes through" convention as the Handlebars/JSONLogic engines', () => {
    const fragment = (): Fragment => ({
      questions: [q('author')],
      steps: [
        {
          action: 'writeFile',
          // 'rootAnswer' is not one of this fragment's own questions — a
          // real case: a scaffold-root answer, shared unqualified across
          // every mount, same as `WHEN_AUTHOR_PROVIDED`-style JSONLogic
          // already supports for `when`.
          params: { path: 'OUT', content: '{{author}}', jsonEscapeKeys: ['author', 'rootAnswer'] },
        },
      ],
    });

    const mounted = mountFragment(fragment, {}, { namespace: 'license' });
    const step = mounted.steps[0] as ActionStep;
    const params = step.params as Record<string, unknown>;

    expect(params['jsonEscapeKeys']).toEqual(['license__author', 'rootAnswer']);
  });

  it('rewrites deriveAnswer\'s "from" to the namespaced form of a declared question id', () => {
    const fragment = (): Fragment => ({
      questions: [q('appName')],
      steps: [{ action: 'deriveAnswer', params: { from: 'appName', to: 'packageName', transform: 'npm-slug' } }],
    });

    const mounted = mountFragment(fragment, {}, { namespace: 'ns' });
    const step = mounted.steps[0] as ActionStep;
    const params = step.params as Record<string, unknown>;

    expect(params['from']).toBe('ns__appName');
  });

  it('namespaces deriveAnswer\'s "to" exactly like a declared question id, even though it is never one', () => {
    const fragment = (): Fragment => ({
      questions: [q('appName')],
      steps: [{ action: 'deriveAnswer', params: { from: 'appName', to: 'packageName', transform: 'npm-slug' } }],
    });

    const mounted = mountFragment(fragment, {}, { namespace: 'ns' });
    const step = mounted.steps[0] as ActionStep;
    const params = step.params as Record<string, unknown>;

    expect(params['to']).toBe('ns__packageName');
  });

  it('a later step\'s "from" sees the same namespaced id a deriveAnswer step\'s "to" introduced — cross-step consistency', () => {
    const fragment = (): Fragment => ({
      questions: [q('appName')],
      steps: [
        { action: 'deriveAnswer', params: { from: 'appName', to: 'packageName', transform: 'npm-slug' } },
        {
          action: 'deriveAnswer',
          params: { from: 'packageName', to: 'bridgeGlobal', transform: 'js-identifier-suffix', suffix: 'Api' },
        },
      ],
    });

    const mounted = mountFragment(fragment, {}, { namespace: 'ns' });
    const second = mounted.steps[1]!.params as Record<string, unknown>;

    expect(second['from']).toBe('ns__packageName');
    expect(second['to']).toBe('ns__bridgeGlobal');
  });

  it('a from in hooks.preInit sees the same namespaced id a "to" introduced by a step in hooks.postInit — pass-ordering does not matter (Task 047 design: collect-then-rewrite, not a single ordered walk)', () => {
    const fragment = (): Fragment => ({
      questions: [],
      steps: [],
      hooks: {
        preInit: [
          { action: 'deriveAnswer', params: { from: 'packageName', to: 'year', transform: 'current-year' } },
        ],
        postInit: [
          { action: 'deriveAnswer', params: { from: 'appName', to: 'packageName', transform: 'npm-slug' } },
        ],
      },
    });

    const mounted = mountFragment(fragment, {}, { namespace: 'ns' });
    const preInitStep = mounted.hooks!.preInit![0]!.params as Record<string, unknown>;

    expect(preInitStep['from']).toBe('ns__packageName');
  });

  it('does NOT rewrite deriveAnswer\'s "transform" or "suffix" — only "from"/"to" are id-bearing', () => {
    const fragment = (): Fragment => ({
      questions: [q('packageName')],
      steps: [
        {
          action: 'deriveAnswer',
          params: { from: 'packageName', to: 'bridgeGlobal', transform: 'js-identifier-suffix', suffix: 'Api' },
        },
      ],
    });

    const mounted = mountFragment(fragment, {}, { namespace: 'ns' });
    const params = mounted.steps[0]!.params as Record<string, unknown>;

    expect(params['transform']).toBe('js-identifier-suffix');
    expect(params['suffix']).toBe('Api');
  });

  it('does NOT rewrite patchFile\'s "anchor"/"path" — the id-bearing treatment is opt-in per action+field, not blanket over every literalKey', () => {
    const fragment = (): Fragment => ({
      questions: [q('anchor')],
      steps: [{ action: 'patchFile', params: { path: 'anchor', anchor: 'anchor', insert: 'x', position: 'after' } }],
    });

    const mounted = mountFragment(fragment, {}, { namespace: 'ns' });
    const params = mounted.steps[0]!.params as Record<string, unknown>;

    expect(params['path']).toBe('anchor');
    expect(params['anchor']).toBe('anchor');
  });

  // Backlog note (review Task 041, 2026-10-24; confirmed correct by the
  // reviewer via manual proof at the time, never covered by a real test):
  // a deriveAnswer "to" introduced by a fragment mounted INSIDE another
  // fragment gets re-namespaced correctly by the outer mount too, same
  // pattern as the existing Handlebars nesting test above
  // ("nesting: a fragment-internal mountFragment() call is namespaced
  // again by the outer mount, two levels deep").
  it('nesting: a deriveAnswer "to" introduced by an inner mountFragment() call is namespaced again by the outer mount, two levels deep', () => {
    const innerFragment = (): Fragment => ({
      questions: [q('appName')],
      steps: [{ action: 'deriveAnswer', params: { from: 'appName', to: 'packageName', transform: 'npm-slug' } }],
    });
    const outerFragment = (): Fragment => {
      const inner = mountFragment(innerFragment, {}, { namespace: 'inner' });
      return {
        questions: [...inner.questions],
        steps: [
          ...inner.steps,
          {
            action: 'deriveAnswer',
            params: { from: 'inner__packageName', to: 'bridgeGlobal', transform: 'js-identifier-suffix', suffix: 'Api' },
          },
        ],
      };
    };

    const mounted = mountFragment(outerFragment, {}, { namespace: 'outer' });
    const innerStep = mounted.steps[0]!.params as Record<string, unknown>;
    const outerStep = mounted.steps[1]!.params as Record<string, unknown>;

    expect(innerStep['to']).toBe('outer__inner__packageName');
    expect(outerStep['from']).toBe('outer__inner__packageName');
    expect(outerStep['to']).toBe('outer__bridgeGlobal');
  });

  // FIX-001: a file()-built step carrying one of the 3 keys that were
  // previously silently dropped by file() is renamed exactly like the
  // equivalent raw step('writeFile', ...) case above, via the real file()
  // builder (not a hand-written ActionStep literal).
  it.each(['jsEscapeKeys', 'htmlEscapeKeys', 'scriptCloseEscapeKeys'] as const)(
    'rewrites a local id inside a file()-built step\'s "%s" to its namespaced form',
    (escapeKeyField) => {
      const fragment = (): Fragment => ({
        questions: [q('author')],
        steps: [file('OUT', '{{author}}', { [escapeKeyField]: ['author'] })],
      });

      const mounted = mountFragment(fragment, {}, { namespace: 'license' });
      const step = mounted.steps[0] as ActionStep;
      const params = step.params as Record<string, unknown>;

      expect(params[escapeKeyField]).toEqual(['license__author']);
    }
  );
});

describe('mountFragment — JSONLogic rewrite engine (D5, ported spike battery)', () => {
  /** Mounts a fragment whose single step gates on `when`, returning the rewritten `when`. */
  function mountedWhen(when: unknown, localIds: string[], namespace = 'license'): unknown {
    const fragment = (): Fragment => ({
      questions: localIds.map((id) => q(id)),
      steps: [{ action: 'mkdir', params: { path: 'x' }, when }],
    });
    const mounted = mountFragment(fragment, {}, { namespace });
    return (mounted.steps[0] as ActionStep).when;
  }

  it('var simple', () => {
    const expr = { var: 'author' };
    const a = evaluator.evaluate(expr, { author: 'x' });
    const rewritten = mountedWhen(expr, ['author']);
    const b = evaluator.evaluate(rewritten, { license__author: 'x' });
    expect(b).toEqual(a);
  });

  it('nested and/!== mixed with a literal', () => {
    const expr = { and: [{ var: 'includeAuthor' }, { '!==': [{ var: 'author' }, ''] }] };
    const a = evaluator.evaluate(expr, { includeAuthor: true, author: 'x' });
    const rewritten = mountedWhen(expr, ['author', 'includeAuthor']);
    const b = evaluator.evaluate(rewritten, { license__includeAuthor: true, license__author: 'x' });
    expect(b).toEqual(a);
  });

  it('a var absent from the fragment\'s own questions (e.g. a shared root id like appName) is left untouched', () => {
    const expr = { var: 'appName' };
    const a = evaluator.evaluate(expr, { appName: 'root-val' });
    const rewritten = mountedWhen(expr, []);
    expect(rewritten).toEqual(expr);
    const b = evaluator.evaluate(rewritten, { appName: 'root-val' });
    expect(b).toEqual(a);
  });
});

// ---------------------------------------------------------------------------
// composeFragments() / mergeHooks() — purely structural merge (D4
// simplification), same concat-by-HookName semantics as
// core/authoring.ts's compileHooks().
// ---------------------------------------------------------------------------

describe('composeFragments()', () => {
  it('concatenates questions/steps across fragments, in declaration order', () => {
    const a: Fragment = { questions: [q('a1')], steps: [{ action: 'mkdir', params: { path: 'a' } }] };
    const b: Fragment = { questions: [q('b1')], steps: [{ action: 'mkdir', params: { path: 'b' } }] };

    const composed = composeFragments(a, b);

    expect(composed.questions.map((question) => question.id)).toEqual(['a1', 'b1']);
    expect(composed.steps.map((step) => (step.params as { path: string }).path)).toEqual(['a', 'b']);
  });

  it('merges hooks per HookName, concatenating in declaration order', () => {
    const a: Fragment = {
      questions: [],
      steps: [],
      hooks: { postInit: [{ action: 'patchFile', params: { path: '1' } }] },
    };
    const b: Fragment = {
      questions: [],
      steps: [],
      hooks: { postInit: [{ action: 'patchFile', params: { path: '2' } }], preInit: [{ action: 'deriveAnswer', params: {} }] },
    };

    const composed = composeFragments(a, b);

    expect(composed.hooks?.postInit?.map((step) => (step.params as { path: string }).path)).toEqual(['1', '2']);
    expect(composed.hooks?.preInit).toHaveLength(1);
  });

  it('omits "hooks" entirely when no fragment declares any', () => {
    const composed = composeFragments({ questions: [], steps: [] }, { questions: [], steps: [] });
    expect('hooks' in composed).toBe(false);
  });

  it('does no collision detection of its own — that is mountFragment()\'s job (D4)', () => {
    // Two fragments with a literally duplicate question id compose without
    // throwing; catching this is synth.ts's D6 refine's job, not
    // composeFragments()'s.
    const a: Fragment = { questions: [q('dup')], steps: [] };
    const b: Fragment = { questions: [q('dup')], steps: [] };
    expect(() => composeFragments(a, b)).not.toThrow();
    expect(composeFragments(a, b).questions).toHaveLength(2);
  });
});

describe('mergeHooks()', () => {
  it('returns undefined when both inputs are undefined', () => {
    expect(mergeHooks(undefined, undefined)).toBeUndefined();
  });

  it('returns the other side untouched (shape-wise) when one side is undefined', () => {
    const hooks = { postInit: [{ action: 'patchFile', params: { path: '1' } }] };
    expect(mergeHooks(hooks, undefined)).toEqual(hooks);
    expect(mergeHooks(undefined, hooks)).toEqual(hooks);
  });

  it('concatenates matching HookName arrays from both sides, in order', () => {
    const a = { postInit: [{ action: 'patchFile', params: { path: '1' } }] };
    const b = { postInit: [{ action: 'patchFile', params: { path: '2' } }] };
    expect(mergeHooks(a, b)).toEqual({
      postInit: [{ action: 'patchFile', params: { path: '1' } }, { action: 'patchFile', params: { path: '2' } }],
    });
  });
});

describe('mountFragment: an escaped "\\{{" is literal text', () => {
  beforeEach(() => resetFragmentNamespaceRegistry());

  function mountContent(content: string): string {
    const fragment = mountFragment(() => ({ questions: [q('x')], steps: [file('f', content)] }), {}, { namespace: 'ns' });
    return (fragment.steps[0]?.params as { content: string }).content;
  }

  /** Real Handlebars, with the same options the scaffold compiler uses. */
  const render = (template: string, answers: Record<string, unknown>): string =>
    Handlebars.compile(template, { noEscape: true })(answers);

  it.each([
    '$\\{{ x }}',
    '\\{{x}}',
    '\\{{{x}}}',
    '\\{{#if x}}yes\\{{/if}}',
    '\\{{#unless  x}}no\\{{/unless}}',
    'a \\{{x}} b \\{{ x }}',
  ])('%s stays byte for byte', (content) => {
    expect(mountContent(content)).toBe(content);
  });

  it.each([
    ['\\\\{{x}}', '\\V'],
    ['\\\\\\{{x}}', '\\\\V'],
    ['\\\\{{#if x}}yes{{/if}}', '\\yes'],
    ['\\\\{{#unless x}}no{{else}}{{x}}{{/unless}}', '\\V'],
    ['\\\\{{{x}}}', '\\V'],
    ['\\{{x}} {{x}}', '{{x}} V'],
    ['\\{{x}}\\\\{{x}}', '{{x}}\\V'],
    ['\\{{#if x}} {{#if x}}{{x}}{{/if}}', '{{#if x}} V'],
    ['$\\{{ x }} is {{ x }}', '${{ x }} is V'],
  ])('%s renders the same before and after mounting', (content, expected) => {
    expect(render(content, { x: 'V' })).toBe(expected);
    expect(render(mountContent(content), { ns__x: 'V' })).toBe(expected);
  });
});
