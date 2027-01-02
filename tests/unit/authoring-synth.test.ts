import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScaffoldDefinition } from '../../src/core/authoring.js';
import { PlaceholderProblemsError, scaffoldDefinitionSchema, synth, synthWithModule } from '../../src/authoring/synth.js';
import { GENERATED_MODULE_BANNER, type ScaffoldModuleEmitter } from '../../src/authoring/emitModule.js';
import electronStackfold from '../../src/plugins/electron-stackfold/scaffold.js';
import nodeCliStackfold from '../../src/plugins/node-cli-stackfold/scaffold.js';
import nodeHttpApiStackfold from '../../src/plugins/node-http-api-stackfold/scaffold.js';
import pluginBuilder from '../../src/plugins/plugin-builder/scaffold.js';
import pluginScaffold from '../../src/plugins/plugin-scaffold/scaffold.js';
import webAppStackfold from '../../src/plugins/web-app-stackfold/scaffold.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stackfold-synth-test-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const VALID_DEFINITION: ScaffoldDefinition = {
  id: 'fixture-plugin',
  description: 'A fixture plugin.',
  questions: [{ id: 'appName', message: 'App name', type: 'input', default: 'my-app' }],
  steps: [
    { action: 'mkdir', params: { path: 'src' } },
    { action: 'writeFile', params: { path: 'README.md', content: '# {{appName}}\n' } },
  ],
};

describe('scaffoldDefinitionSchema', () => {
  it('accepts a well-formed ScaffoldDefinition', () => {
    expect(scaffoldDefinitionSchema.safeParse(VALID_DEFINITION).success).toBe(true);
  });

  it('accepts hooks when present', () => {
    const withHooks: ScaffoldDefinition = {
      ...VALID_DEFINITION,
      hooks: { postInit: [{ action: 'patchFile', params: { path: 'x', anchor: 'y', insert: 'z', position: 'after' } }] },
    };
    expect(scaffoldDefinitionSchema.safeParse(withHooks).success).toBe(true);
  });

  it('rejects a missing/empty id', () => {
    expect(scaffoldDefinitionSchema.safeParse({ ...VALID_DEFINITION, id: '' }).success).toBe(false);
  });

  it('rejects a non-array "steps"', () => {
    expect(scaffoldDefinitionSchema.safeParse({ ...VALID_DEFINITION, steps: 'nope' }).success).toBe(false);
  });

  it('rejects a question with an invalid "type"', () => {
    const bad = { ...VALID_DEFINITION, questions: [{ id: 'a', message: 'm', type: 'weird' }] };
    expect(scaffoldDefinitionSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a step missing "params"', () => {
    const bad = { ...VALID_DEFINITION, steps: [{ action: 'mkdir' }] };
    expect(scaffoldDefinitionSchema.safeParse(bad).success).toBe(false);
  });

  // SYNTH-002 (.agents/specs/synth-002-declarative-validation.md D4;
  // SK-ADR-010): "constraints" is data, accepted strictly by
  // questionDefinitionSchema, and malformed/misplaced constraints are
  // rejected here, before compileScaffold()/synth() ever run.
  describe('"constraints" (SYNTH-002 D4)', () => {
    it('accepts a well-formed "constraints" on a "input" question', () => {
      const withConstraints = {
        ...VALID_DEFINITION,
        questions: [
          {
            id: 'appName',
            message: 'App name',
            type: 'input',
            constraints: { trim: true, minLength: { value: 1, message: 'required' }, rules: [{ matches: 'a', message: 'needs an a' }] },
          },
        ],
      };
      expect(scaffoldDefinitionSchema.safeParse(withConstraints).success).toBe(true);
    });

    it.each([
      ['unknown top-level key', { bogus: true }],
      ['non-boolean trim', { trim: 'yes' }],
      ['minLength negative', { minLength: { value: -1, message: 'm' } }],
      ['minLength > maxLength', { minLength: { value: 5, message: 'm' }, maxLength: { value: 1, message: 'm' } }],
      ['rule with invalid regex', { rules: [{ matches: '(unterminated', message: 'm' }] }],
      ['rule with empty message', { rules: [{ matches: 'a', message: '' }] }],
    ])('rejects malformed constraints: %s', (_label, badConstraints) => {
      const bad = {
        ...VALID_DEFINITION,
        questions: [{ id: 'appName', message: 'App name', type: 'input', constraints: badConstraints }],
      };
      expect(scaffoldDefinitionSchema.safeParse(bad).success).toBe(false);
    });

    it('rejects "constraints" declared on a "confirm"/"select" question', () => {
      const badConfirm = {
        ...VALID_DEFINITION,
        questions: [
          { id: 'ok', message: 'OK?', type: 'confirm', constraints: { minLength: { value: 1, message: 'm' } } },
        ],
      };
      const result = scaffoldDefinitionSchema.safeParse(badConfirm);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.message.includes('only valid on a "input" question'))).toBe(
          true
        );
      }
    });
  });

  it('rejects a duplicate questions[].id, with no fragments involved (D6, Task 041 amendment)', () => {
    const withDuplicateIds = {
      ...VALID_DEFINITION,
      questions: [
        { id: 'appName', message: 'App name', type: 'input' },
        { id: 'appName', message: 'App name again', type: 'input' },
      ],
    };

    const result = scaffoldDefinitionSchema.safeParse(withDuplicateIds);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.message.includes('appName'))).toBe(true);
    }
  });
});

describe('synth', () => {
  // ARCH-003 Decision 1 regression guard: `plugin-builder`'s own invocation
  // (`scaffold synth src/plugins/<pluginId>`) resolves `outDir` to exactly
  // `src/plugins/<pluginId>`, so passing that same nested path as `outDir`
  // here must still produce the byte-identical final path the old,
  // hardcoded `resolve(cwd, 'src', 'plugins', <id>, 'scaffold.json')`
  // convention always did.
  const pluginOutDir = () => join(root, 'src', 'plugins', 'fixture-plugin');

  it('writes a well-formed definition to scaffold.json inside outDir', () => {
    const result = synth(VALID_DEFINITION, { outDir: pluginOutDir() });

    const expectedPath = join(pluginOutDir(), 'scaffold.json');
    expect(result.outputPath).toBe(expectedPath);
  });

  it('the written file is valid, formatted JSON matching the definition exactly', async () => {
    const result = synth(VALID_DEFINITION, { outDir: pluginOutDir() });

    const raw = await readFile(result.outputPath, 'utf8');
    expect(JSON.parse(raw)).toEqual(VALID_DEFINITION);
    expect(raw).toContain('\n');
    expect(raw.endsWith('\n')).toBe(true);
  });

  it('the written scaffold.json is itself consumable by compileScaffold() directly', async () => {
    const result = synth(VALID_DEFINITION, { outDir: pluginOutDir() });
    const raw = await readFile(result.outputPath, 'utf8');
    const parsed = JSON.parse(raw) as ScaffoldDefinition;

    const { compileScaffold } = await import('../../src/core/authoring.js');
    const { JsonLogicExpressionEvaluator } = await import('../../src/infra/expressionEvaluator.js');
    expect(() => compileScaffold(parsed, new JsonLogicExpressionEvaluator())).not.toThrow();
  });

  it('throws on structural validation failure and never writes any file', async () => {
    const invalid = { ...VALID_DEFINITION, steps: 'not-an-array' } as unknown as ScaffoldDefinition;

    expect(() => synth(invalid, { outDir: pluginOutDir() })).toThrow();

    await expect(stat(pluginOutDir())).rejects.toThrow();
  });

  it('throws when compileScaffold() smoke test fails (unknown action) and never writes any file', async () => {
    const invalid: ScaffoldDefinition = {
      ...VALID_DEFINITION,
      steps: [{ action: 'thisActionDoesNotExist', params: {} }],
    };

    expect(() => synth(invalid, { outDir: pluginOutDir() })).toThrow(/thisActionDoesNotExist|smoke test/);

    await expect(stat(pluginOutDir())).rejects.toThrow();
  });

  // SYNTH-002 acceptance criteria 3/6: "constraints" is data, not a
  // closure — it survives synth() into scaffold.json byte-for-byte and is
  // never counted in droppedClosures; malformed constraints fail synth()
  // the same way any other malformed ScaffoldDefinition does.
  describe('"constraints" (SYNTH-002)', () => {
    const DEFINITION_WITH_CONSTRAINTS: ScaffoldDefinition = {
      ...VALID_DEFINITION,
      questions: [
        {
          id: 'appName',
          message: 'App name',
          type: 'input',
          default: 'my-app',
          constraints: { trim: true, minLength: { value: 1, message: 'required' } },
        },
      ],
    };

    it('preserves "constraints" in scaffold.json verbatim, with an empty droppedClosures', async () => {
      const result = synth(DEFINITION_WITH_CONSTRAINTS, { outDir: pluginOutDir() });

      expect(result.droppedClosures).toEqual([]);

      const raw = await readFile(result.outputPath, 'utf8');
      const parsed = JSON.parse(raw);
      expect(parsed.questions[0].constraints).toEqual(DEFINITION_WITH_CONSTRAINTS.questions[0]!.constraints);
    });

    it('rejects malformed "constraints" at synth time, before any file is written', async () => {
      const invalid: ScaffoldDefinition = {
        ...VALID_DEFINITION,
        questions: [
          { id: 'appName', message: 'App name', type: 'input', constraints: { minLength: { value: -1, message: 'm' } } },
        ],
      };

      expect(() => synth(invalid, { outDir: pluginOutDir() })).toThrow();
      await expect(stat(pluginOutDir())).rejects.toThrow();
    });
  });

  it('never overwrites/corrupts a pre-existing scaffold.json when a later synth() call fails', async () => {
    synth(VALID_DEFINITION, { outDir: pluginOutDir() });
    const outputPath = join(pluginOutDir(), 'scaffold.json');
    const before = await readFile(outputPath, 'utf8');

    const invalid: ScaffoldDefinition = { ...VALID_DEFINITION, steps: [{ action: 'nope', params: {} }] };
    expect(() => synth(invalid, { outDir: pluginOutDir() })).toThrow();

    const after = await readFile(outputPath, 'utf8');
    expect(after).toBe(before);
  });

  it('leaves no stray temp file behind after a successful write', async () => {
    const result = synth(VALID_DEFINITION, { outDir: pluginOutDir() });
    const { readdir } = await import('node:fs/promises');
    const entries = await readdir(pluginOutDir());
    expect(entries).toEqual(['scaffold.json']);
    expect(result.outputPath.endsWith('scaffold.json')).toBe(true);
  });

  it('creates the outDir directory tree when it does not already exist', async () => {
    await synth(VALID_DEFINITION, { outDir: pluginOutDir() });
    const dirStat = await stat(pluginOutDir());
    expect(dirStat.isDirectory()).toBe(true);
  });

  it('defaults outDir to process.cwd() when not supplied', async () => {
    // Temporarily chdir into the per-test tmpdir (created by beforeEach,
    // removed by afterEach) so the real process.cwd() default can be
    // exercised for real, without ever risking a write into the actual
    // repo tree. Restored in `finally` even if synth() itself throws.
    const originalCwd = process.cwd();
    process.chdir(root);
    try {
      const result = synth(VALID_DEFINITION, {});

      const expectedPath = join(root, 'scaffold.json');
      expect(result.outputPath).toBe(expectedPath);

      const raw = await readFile(result.outputPath, 'utf8');
      expect(JSON.parse(raw)).toEqual(VALID_DEFINITION);
    } finally {
      process.chdir(originalCwd);
    }
  });

  // ARCH-003 Decision 1 — the actual bug fix: an external author's
  // `outDir` is never required to look like `src/plugins/<id>` at all.
  it('writes beside an arbitrary outDir that is NOT src/plugins/<id> (external-author case)', async () => {
    const externalOutDir = join(root, 'my-plugin');
    const result = synth(VALID_DEFINITION, { outDir: externalOutDir });

    const expectedPath = join(externalOutDir, 'scaffold.json');
    expect(result.outputPath).toBe(expectedPath);

    const raw = await readFile(expectedPath, 'utf8');
    expect(JSON.parse(raw)).toEqual(VALID_DEFINITION);

    // Confirms this really didn't fall back to the old src/plugins/<id> convention.
    await expect(stat(join(root, 'src'))).rejects.toThrow();
  });
});

// SYNTH-001 / SK-ADR-009 — synthWithModule(): the full orchestration (D1-D8).
describe('synthWithModule', () => {
  const pluginOutDir = () => join(root, 'plugin');

  const DEFINITION_WITH_VALIDATE: ScaffoldDefinition = {
    id: 'closure-fixture',
    description: 'Closure fixture.',
    questions: [{ id: 'name', message: 'Name', type: 'input', validate: () => true }],
    steps: [{ action: 'mkdir', params: { path: 'src' } }],
  };

  /** Real, hand-written ESM text — never a mock of `esbuild` itself (per `emitModule.ts`'s own header comment). */
  const matchingFakeEmitter: ScaffoldModuleEmitter = {
    async emit() {
      return `${GENERATED_MODULE_BANNER}
export default {
  id: 'closure-fixture',
  description: 'Closure fixture.',
  questions: [{ id: 'name', message: 'Name', type: 'input', validate: (value) => true }],
  steps: [{ action: 'mkdir', params: { path: 'src' } }],
};
`;
    },
  };

  const divergingFakeEmitter: ScaffoldModuleEmitter = {
    async emit() {
      return `${GENERATED_MODULE_BANNER}
export default {
  id: 'closure-fixture-WRONG-ID',
  description: 'Closure fixture.',
  questions: [{ id: 'name', message: 'Name', type: 'input', validate: (value) => true }],
  steps: [{ action: 'mkdir', params: { path: 'src' } }],
};
`;
    },
  };

  it('no closures: writes only scaffold.json, no scaffold.js, no $synth key', async () => {
    const result = await synthWithModule(VALID_DEFINITION, { outDir: pluginOutDir() });

    expect(result.droppedClosures).toEqual([]);
    expect(result.modulePath).toBeUndefined();
    await expect(stat(join(pluginOutDir(), 'scaffold.js'))).rejects.toThrow();

    const raw = await readFile(result.outputPath, 'utf8');
    expect(JSON.parse(raw)).not.toHaveProperty('$synth');
  });

  it('closures + emitJs (default): writes the verified pair, with a $synth marker naming the module', async () => {
    const result = await synthWithModule(DEFINITION_WITH_VALIDATE, {
      outDir: pluginOutDir(),
      scaffoldTsPath: join(pluginOutDir(), 'scaffold.ts'),
      emitter: matchingFakeEmitter,
    });

    expect(result.droppedClosures).toEqual(['questions.name.validate']);
    expect(result.modulePath).toBe(join(pluginOutDir(), 'scaffold.js'));

    const jsonRaw = JSON.parse(await readFile(result.outputPath, 'utf8'));
    expect(jsonRaw.$synth).toEqual({ droppedClosures: ['questions.name.validate'], module: 'scaffold.js' });
    expect(jsonRaw.questions[0]).not.toHaveProperty('validate');

    const moduleRaw = await readFile(result.modulePath!, 'utf8');
    expect(moduleRaw.split(/\r?\n/, 1)[0]).toBe(GENERATED_MODULE_BANNER);
  });

  it('parity mismatch (diverging fake emitter): throws, and writes NEITHER file', async () => {
    await expect(
      synthWithModule(DEFINITION_WITH_VALIDATE, {
        outDir: pluginOutDir(),
        scaffoldTsPath: join(pluginOutDir(), 'scaffold.ts'),
        emitter: divergingFakeEmitter,
      })
    ).rejects.toThrow(/parity/i);

    await expect(stat(join(pluginOutDir(), 'scaffold.json'))).rejects.toThrow();
    await expect(stat(join(pluginOutDir(), 'scaffold.js'))).rejects.toThrow();
    // verifyModule() does create outDir itself (mkdirSync, same as the
    // existing JSON-only writer always has) before staging its temp .mjs —
    // the real invariant is "no leftover temp file", not "the directory
    // itself never gets created".
    const { readdir } = await import('node:fs/promises');
    await expect(readdir(pluginOutDir())).resolves.toEqual([]);
  });

  it('a stale scaffold.js (carrying the generated banner) is removed when this run has no closures', async () => {
    await mkdir(pluginOutDir(), { recursive: true });
    await writeFile(join(pluginOutDir(), 'scaffold.js'), `${GENERATED_MODULE_BANNER}\nexport default {};\n`, 'utf8');

    await synthWithModule(VALID_DEFINITION, { outDir: pluginOutDir() });

    await expect(stat(join(pluginOutDir(), 'scaffold.js'))).rejects.toThrow();
  });

  it('a foreign scaffold.js (no generated banner) is left untouched, with a warning, when this run has no closures', async () => {
    await mkdir(pluginOutDir(), { recursive: true });
    const foreignContent = '// hand-written, not from synth\nexport default {};\n';
    await writeFile(join(pluginOutDir(), 'scaffold.js'), foreignContent, 'utf8');

    const warnings: string[] = [];
    await synthWithModule(VALID_DEFINITION, { outDir: pluginOutDir(), stderr: (l) => warnings.push(l) });

    const after = await readFile(join(pluginOutDir(), 'scaffold.js'), 'utf8');
    expect(after).toBe(foreignContent);
    expect(warnings.some((l) => l.includes('scaffold.js'))).toBe(true);
  });

  it('closures + emitJs with a foreign scaffold.js (no generated banner): throws before writing or emitting anything, and leaves the foreign file untouched', async () => {
    await mkdir(pluginOutDir(), { recursive: true });
    const foreignContent = '// hand-written workaround, not from synth\nexport default {};\n';
    await writeFile(join(pluginOutDir(), 'scaffold.js'), foreignContent, 'utf8');

    let emitterCalled = false;
    const countingEmitter: ScaffoldModuleEmitter = {
      async emit(path) {
        emitterCalled = true;
        return matchingFakeEmitter.emit(path);
      },
    };

    const failure = synthWithModule(DEFINITION_WITH_VALIDATE, {
      outDir: pluginOutDir(),
      scaffoldTsPath: join(pluginOutDir(), 'scaffold.ts'),
      emitter: countingEmitter,
    });
    await expect(failure).rejects.toThrow(/not generated by synth/);
    await expect(failure).rejects.toThrow(/--no-emit-js/);

    expect(emitterCalled).toBe(false);
    expect(await readFile(join(pluginOutDir(), 'scaffold.js'), 'utf8')).toBe(foreignContent);
    // Nothing else was written: no scaffold.json, no staged/temp files.
    expect(await readdir(pluginOutDir())).toEqual(['scaffold.js']);
  });

  it('closures + emitJs with a scaffold.js that synth itself generated earlier (carries the banner): regenerates it normally', async () => {
    await mkdir(pluginOutDir(), { recursive: true });
    await writeFile(join(pluginOutDir(), 'scaffold.js'), `${GENERATED_MODULE_BANNER}\nexport default {};\n`, 'utf8');

    const result = await synthWithModule(DEFINITION_WITH_VALIDATE, {
      outDir: pluginOutDir(),
      scaffoldTsPath: join(pluginOutDir(), 'scaffold.ts'),
      emitter: matchingFakeEmitter,
    });

    expect(result.modulePath).toBe(join(pluginOutDir(), 'scaffold.js'));
    expect(await readFile(result.modulePath!, 'utf8')).toContain("id: 'closure-fixture'");
  });

  it('closures + --no-emit-js with a foreign scaffold.js: succeeds and leaves the foreign file untouched', async () => {
    await mkdir(pluginOutDir(), { recursive: true });
    const foreignContent = '// hand-written workaround, not from synth\nexport default {};\n';
    await writeFile(join(pluginOutDir(), 'scaffold.js'), foreignContent, 'utf8');

    const result = await synthWithModule(DEFINITION_WITH_VALIDATE, {
      outDir: pluginOutDir(),
      emitJs: false,
      stderr: () => {},
    });

    expect(result.modulePath).toBeUndefined();
    expect(await readFile(join(pluginOutDir(), 'scaffold.js'), 'utf8')).toBe(foreignContent);
  });

  it('--no-emit-js (emitJs: false) with closures present: writes JSON with $synth (no module field), warns on stderr, succeeds', async () => {
    const warnings: string[] = [];
    const result = await synthWithModule(DEFINITION_WITH_VALIDATE, {
      outDir: pluginOutDir(),
      emitJs: false,
      stderr: (l) => warnings.push(l),
    });

    expect(result.droppedClosures).toEqual(['questions.name.validate']);
    expect(result.modulePath).toBeUndefined();
    await expect(stat(join(pluginOutDir(), 'scaffold.js'))).rejects.toThrow();

    const jsonRaw = JSON.parse(await readFile(result.outputPath, 'utf8'));
    expect(jsonRaw.$synth).toEqual({ droppedClosures: ['questions.name.validate'] });
    expect(jsonRaw.$synth.module).toBeUndefined();

    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.join('\n')).toContain('questions.name.validate');
  });

  it('throws on structural validation failure before ever touching the emitter or the disk', async () => {
    const invalid = { ...VALID_DEFINITION, steps: 'not-an-array' } as unknown as ScaffoldDefinition;
    let emitterCalled = false;
    const neverCalledEmitter: ScaffoldModuleEmitter = {
      async emit() {
        emitterCalled = true;
        return '';
      },
    };

    await expect(
      synthWithModule(invalid, { outDir: pluginOutDir(), emitter: neverCalledEmitter })
    ).rejects.toThrow();

    expect(emitterCalled).toBe(false);
    await expect(stat(pluginOutDir())).rejects.toThrow();
  });
});

describe('placeholders nothing provides', () => {
  const withSteps = (...steps: ScaffoldDefinition['steps']): ScaffoldDefinition => ({ ...VALID_DEFINITION, steps });
  const withTypo = withSteps(
    { action: 'writeFile', params: { path: 'ci.yml', content: '{{appName}} ${{ matrix.node }}' } },
    { action: 'writeFile', params: { path: 'broken.txt', content: '{{#if x}}' }, when: false }
  );
  const withClosure = (definition: ScaffoldDefinition): ScaffoldDefinition => ({
    ...definition,
    questions: definition.questions.map((question) => ({ ...question, validate: () => true as const })),
  });
  const problems = [
    { path: 'ci.yml', names: ['matrix'] },
    { path: 'broken.txt', reason: 'Parse error on line 1:' },
  ];

  /** What `run` threw. */
  async function failureOf(run: () => unknown): Promise<unknown> {
    try {
      await run();
    } catch (err) {
      return err;
    }
    throw new Error('expected a failure');
  }

  function expectProblems(err: unknown): void {
    expect(err).toBeInstanceOf(PlaceholderProblemsError);
    expect((err as PlaceholderProblemsError).problems).toEqual(problems);
  }

  it('synth() throws an error that carries all of them, and writes nothing', async () => {
    const outDir = join(root, 'plugin');

    expectProblems(await failureOf(() => synth(withTypo, { outDir })));

    await expect(stat(outDir)).rejects.toThrow();
  });

  it.each([
    { label: 'no closures', definition: withTypo, emitJs: true },
    { label: 'dropped closures', definition: withClosure(withTypo), emitJs: false },
    { label: 'a module to emit', definition: withClosure(withTypo), emitJs: true },
  ])('synthWithModule() throws before it emits, prints or writes, with $label', async ({ definition, emitJs }) => {
    const emitted: string[] = [];
    const printed: string[] = [];
    const run = (outDir: string) => () =>
      synthWithModule(definition, {
        outDir,
        emitJs,
        scaffoldTsPath: join(outDir, 'scaffold.ts'),
        stderr: (line) => printed.push(line),
        emitter: {
          emit: async (path) => {
            emitted.push(path);
            return '';
          },
        },
      });

    const fresh = join(root, 'fresh');
    expectProblems(await failureOf(run(fresh)));
    await expect(stat(fresh)).rejects.toThrow();

    for (const firstLine of [GENERATED_MODULE_BANNER, '// written by hand']) {
      const files = { 'scaffold.js': `${firstLine}\nexport default {};\n`, 'scaffold.json': '{"old":true}' };
      for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content, 'utf8');

      expectProblems(await failureOf(run(root)));

      expect((await readdir(root)).sort()).toEqual(Object.keys(files));
      for (const [name, content] of Object.entries(files)) expect(await readFile(join(root, name), 'utf8')).toBe(content);
    }
    expect({ emitted, printed }).toEqual({ emitted: [], printed: [] });
  });

  it.each([
    { label: 'an invalid definition', broken: { ...withTypo, description: '' }, message: /invalid ScaffoldDefinition/ },
    {
      label: 'a failed smoke test',
      broken: withSteps(...withTypo.steps, { action: 'nope', params: {} }),
      message: /smoke test failed.*unknown action "nope"/,
    },
  ])('reports $label first and alone', async ({ broken, message }) => {
    for (const run of [() => synth(broken, { outDir: root }), () => synthWithModule(broken, { outDir: root })]) {
      const err = await failureOf(run);
      expect(err).not.toBeInstanceOf(PlaceholderProblemsError);
      expect((err as Error).message).toMatch(message);
      expect((err as Error).message).not.toContain('matrix');
    }
    expect(await readdir(root)).toEqual([]);
  });
});

describe('included plugins', () => {
  it.each(
    [electronStackfold, nodeCliStackfold, nodeHttpApiStackfold, pluginBuilder, pluginScaffold, webAppStackfold].map(
      (definition) => ({ id: definition.id, definition })
    )
  )('$id passes synth()', async ({ id, definition }) => {
    const { outputPath } = synth(definition, { outDir: root });
    expect(JSON.parse(await readFile(outputPath, 'utf8'))).toMatchObject({ id });
  });
});
