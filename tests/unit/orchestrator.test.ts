import { describe, expect, it } from 'vitest';
import {
  HookError,
  InvalidAnswersError,
  InvalidBlueprintError,
  InvalidQuestionsError,
  PostActionError,
  ScaffoldWriteError,
  formatPostAction,
  runPlugin,
} from '../../src/core/orchestrator.js';
import type { FileRemover, FileWriter, ProcessRunner, Prompter } from '../../src/core/ports.js';
import type {
  Answers,
  HookContext,
  HookHandler,
  HookName,
  HookPorts,
  PostActionDefinition,
  ProjectBlueprint,
  QuestionDefinition,
  StackfoldPlugin,
} from '../../src/core/types.js';

const TARGET = '/work/demo';

/** Shared call log, so tests can assert the Template Method's step order. */
type Call =
  | { step: 'questions' }
  | { step: 'ask'; questions: QuestionDefinition[] }
  | { step: 'buildBlueprint'; answers: Answers }
  | { step: 'ensureEmptyDir'; targetDir: string; options?: { force?: boolean; ignoreEntries?: readonly string[] } }
  | { step: 'writeFile'; path: string; content: string | Buffer }
  | { step: 'readFile'; path: string }
  | { step: 'overwriteFile'; path: string; content: string }
  | { step: 'run'; command: string; args: string[]; cwd: string | undefined }
  | { step: 'hook'; name: HookName; index: number };

/** A test's own hook body — invoked after the harness records the 'hook' call. */
type HookBody = HookHandler;

interface Harness {
  calls: Call[];
  plugin: StackfoldPlugin;
  ports: { prompter: Prompter; fileWriter: FileWriter; processRunner: ProcessRunner };
}

function harness(opts: {
  questions?: QuestionDefinition[];
  answers?: Answers;
  blueprint?: ProjectBlueprint | ((answers: Answers) => ProjectBlueprint);
  ensureEmptyDirError?: Error;
  failWriteOn?: string;
  failRunOn?: string;
  /**
   * Optional (ARCH-001). Omitted entirely — every case above this point in
   * the file — the compiled plugin has no `hooks` field at all, exactly as
   * every pre-ARCH-001 plugin, so none of this wrapping applies. When
   * provided, each body is wrapped so the harness itself records a `'hook'`
   * call (with the real `HookName` and its index in that moment's array)
   * before invoking the test's own body with the real `ports`.
   */
  hooks?: Partial<Record<HookName, HookBody[]>>;
} = {}): Harness {
  const calls: Call[] = [];
  const questions = opts.questions ?? [{ id: 'name', message: 'Name?', type: 'input' }];
  const blueprint =
    opts.blueprint ??
    ((): ProjectBlueprint => ({
      files: [{ path: 'README.md', content: '# demo' }],
      postActions: [{ kind: 'git-init' }],
    }));

  const hooks = opts.hooks
    ? (Object.fromEntries(
        (Object.entries(opts.hooks) as [HookName, HookBody[]][]).map(([name, bodies]) => [
          name,
          bodies.map((body, index) => async (ports: HookPorts, answers: Answers, context?: HookContext) => {
            calls.push({ step: 'hook', name, index });
            await body(ports, answers, context);
          }),
        ])
      ) as NonNullable<StackfoldPlugin['hooks']>)
    : undefined;

  const plugin: StackfoldPlugin = {
    id: 'fake',
    description: 'fake plugin',
    ...(hooks ? { hooks } : {}),
    questions() {
      calls.push({ step: 'questions' });
      return questions;
    },
    buildBlueprint(answers) {
      calls.push({ step: 'buildBlueprint', answers });
      return typeof blueprint === 'function' ? blueprint(answers) : blueprint;
    },
  };

  const prompter: Prompter = {
    async ask(qs) {
      calls.push({ step: 'ask', questions: qs });
      return opts.answers ?? { name: 'demo' };
    },
  };

  // Task 034: in-memory store backing the fake's new readFile/overwriteFile
  // methods, consistent with this harness's existing Map-free-but-call-log
  // style — a real `Map` here since, unlike every other port method, these
  // two need to actually remember content across calls.
  const fileStore = new Map<string, string>();

  const fileWriter: FileWriter = {
    async ensureEmptyDir(targetDir, options) {
      calls.push({ step: 'ensureEmptyDir', targetDir, options });
      if (opts.ensureEmptyDirError) throw opts.ensureEmptyDirError;
    },
    async writeFile(path, content) {
      calls.push({ step: 'writeFile', path, content });
      if (opts.failWriteOn && path.endsWith(opts.failWriteOn)) {
        throw new Error(`disk full writing ${path}`);
      }
    },
    async readFile(path) {
      calls.push({ step: 'readFile', path });
      return fileStore.get(path);
    },
    async overwriteFile(path, content) {
      calls.push({ step: 'overwriteFile', path, content });
      fileStore.set(path, content);
    },
  };

  const processRunner: ProcessRunner = {
    async run(command, args, options) {
      calls.push({ step: 'run', command, args, cwd: options?.cwd });
      if (opts.failRunOn === command) throw new Error(`${command} exited with code 1`);
    },
  };

  return { calls, plugin, ports: { prompter, fileWriter, processRunner } };
}

const steps = (calls: Call[]): string[] => calls.map((c) => c.step);

describe('runPlugin — Template Method sequence', () => {
  it('asks, builds the blueprint, ensures the target, writes files, then runs post-actions — in that order', async () => {
    const h = harness({
      blueprint: {
        files: [
          { path: 'package.json', content: '{}' },
          { path: 'src/index.ts', content: 'export {};' },
        ],
        postActions: [{ kind: 'git-init' }, { kind: 'npm-install' }],
      },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(steps(h.calls)).toEqual([
      'questions',
      'ask',
      'buildBlueprint',
      'ensureEmptyDir',
      'writeFile',
      'writeFile',
      'run',
      'run',
    ]);
  });

  it('passes the plugin question schema to the prompter and the resolved answers to buildBlueprint', async () => {
    const questions: QuestionDefinition[] = [
      { id: 'name', message: 'Name?', type: 'input' },
      { id: 'ts', message: 'TS?', type: 'confirm' },
    ];
    const h = harness({ questions, answers: { name: 'demo', ts: true } });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(h.calls).toContainEqual({ step: 'ask', questions });
    expect(h.calls).toContainEqual({ step: 'buildBlueprint', answers: { name: 'demo', ts: true } });
  });

  it('writes each file at targetDir joined with its relative path, in blueprint order', async () => {
    const h = harness({
      blueprint: {
        files: [
          { path: 'a.txt', content: 'A' },
          { path: 'src/nested/b.ts', content: Buffer.from('B') },
        ],
        postActions: [],
      },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    const writes = h.calls.filter((c) => c.step === 'writeFile');
    expect(writes).toEqual([
      { step: 'writeFile', path: '/work/demo/a.txt', content: 'A' },
      { step: 'writeFile', path: '/work/demo/src/nested/b.ts', content: Buffer.from('B') },
    ]);
  });

  it('does not double the separator when targetDir has a trailing slash', async () => {
    const h = harness();
    await runPlugin(h.plugin, '/work/demo/', h.ports);
    expect(h.calls).toContainEqual({ step: 'writeFile', path: '/work/demo/README.md', content: '# demo' });
  });

  it('maps each declarative post-action onto a ProcessRunner call with cwd = targetDir', async () => {
    const h = harness({
      blueprint: {
        files: [],
        postActions: [
          { kind: 'git-init' },
          { kind: 'npm-install' },
          { kind: 'run-command', command: 'node', args: ['--version'] },
        ],
      },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(h.calls.filter((c) => c.step === 'run')).toEqual([
      { step: 'run', command: 'git', args: ['init'], cwd: TARGET },
      { step: 'run', command: 'npm', args: ['install'], cwd: TARGET },
      { step: 'run', command: 'node', args: ['--version'], cwd: TARGET },
    ]);
  });

  it('returns a summary of what was written and run', async () => {
    const h = harness();
    const result = await runPlugin(h.plugin, TARGET, h.ports);
    expect(result).toEqual({
      targetDir: TARGET,
      filesWritten: ['README.md'],
      postActionsRun: [{ kind: 'git-init' }],
    });
  });

  // Task 044 (UX-001/SK-ADR-004): `ProjectBlueprint.mainFile` is additive —
  // when the plugin's `buildBlueprint()` declares it, `ScaffoldResult`
  // carries it through unchanged; cli/commands/init.ts has no other way to
  // see it, since `runPlugin()`'s return value otherwise drops everything
  // except files/postActions.
  it('carries blueprint.mainFile through onto the returned ScaffoldResult when the plugin declares one', async () => {
    const h = harness({
      blueprint: {
        files: [{ path: 'src/main.ts', content: 'export {};' }],
        postActions: [],
        mainFile: 'src/main.ts',
      },
    });

    const result = await runPlugin(h.plugin, TARGET, h.ports);

    expect(result.mainFile).toBe('src/main.ts');
  });

  it('omits mainFile entirely from the returned ScaffoldResult when the plugin does not declare one', async () => {
    const h = harness();
    const result = await runPlugin(h.plugin, TARGET, h.ports);
    expect('mainFile' in result).toBe(false);
  });
});

describe('runPlugin — FIX-005: constraints.trim normalizes the stored answer', () => {
  // validate() mirrors compileConstraints()'s own trim-then-check semantics
  // (core/constraints.ts): it evaluates the TRIMMED value — a padded answer
  // must pass — while the stored answer is still the raw one until
  // normalizeAnswer() runs afterwards.
  const TRIMMED_QUESTION: QuestionDefinition = {
    id: 'name',
    message: 'Name?',
    type: 'input',
    constraints: { trim: true },
    validate: (v) => (typeof v === 'string' && v.trim().length > 0 ? true : 'must not be blank'),
  };

  it('a padded value that passes validation reaches buildBlueprint trimmed', async () => {
    const h = harness({
      questions: [TRIMMED_QUESTION],
      answers: { name: '  padded  ' },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(h.calls).toContainEqual({ step: 'buildBlueprint', answers: { name: 'padded' } });
  });

  it('a padded default is stored trimmed, same as an explicit answer', async () => {
    const question: QuestionDefinition = { ...TRIMMED_QUESTION, default: '  default-padded  ' };
    const h = harness({ questions: [question], answers: {} });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(h.calls).toContainEqual({ step: 'buildBlueprint', answers: { name: 'default-padded' } });
  });

  it('an invalid padded value is still rejected, with the same message as before this fix', async () => {
    // validate() here runs against the RAW value (checkAnswerType/validate run
    // before normalizeAnswer) — an empty-after-trim value must still be
    // rejected by the question's own validate(), not silently accepted.
    const question: QuestionDefinition = {
      id: 'name',
      message: 'Name?',
      type: 'input',
      constraints: { trim: true },
      validate: (v) => (typeof v === 'string' && v.trim().length > 0 ? true : 'must not be blank'),
    };
    const h = harness({ questions: [question], answers: { name: '   ' } });

    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(InvalidAnswersError);
    expect((err as InvalidAnswersError).issues).toEqual([{ questionId: 'name', message: 'must not be blank' }]);
  });

  it('a question without constraints.trim receives the raw, unnormalized value', async () => {
    const question: QuestionDefinition = { id: 'name', message: 'Name?', type: 'input' };
    const h = harness({ questions: [question], answers: { name: '  padded  ' } });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(h.calls).toContainEqual({ step: 'buildBlueprint', answers: { name: '  padded  ' } });
  });
});

describe('runPlugin — §3.1 no partial answers reach transformation', () => {
  it('fills in declared defaults for unanswered questions', async () => {
    const h = harness({
      questions: [
        { id: 'name', message: 'Name?', type: 'input' },
        { id: 'port', message: 'Port?', type: 'input', default: 3000 },
      ],
      answers: { name: 'demo' },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(h.calls).toContainEqual({ step: 'buildBlueprint', answers: { name: 'demo', port: 3000 } });
  });

  it('drops answers for ids the plugin never declared', async () => {
    const h = harness({ answers: { name: 'demo', injected: 'x' } });
    await runPlugin(h.plugin, TARGET, h.ports);
    expect(h.calls).toContainEqual({ step: 'buildBlueprint', answers: { name: 'demo' } });
  });

  it.each<[string, QuestionDefinition[], Answers]>([
    ['a required answer is missing', [{ id: 'name', message: 'Name?', type: 'input' }], {}],
    [
      'validate() returns a message',
      [{ id: 'name', message: 'Name?', type: 'input', validate: (v) => (v === 'ok' ? true : 'must be ok') }],
      { name: 'nope' },
    ],
    ['a confirm answer is not a boolean', [{ id: 'ts', message: 'TS?', type: 'confirm' }], { ts: 'yes' }],
    ['an input answer is a boolean', [{ id: 'name', message: 'Name?', type: 'input' }], { name: true }],
    [
      'a select answer is not one of its choices',
      [{ id: 'ui', message: 'UI?', type: 'select', choices: ['react', 'vue'] }],
      { ui: 'angular' },
    ],
  ])('rejects with InvalidAnswersError when %s, before building or touching disk', async (_label, questions, answers) => {
    const h = harness({ questions, answers });

    await expect(runPlugin(h.plugin, TARGET, h.ports)).rejects.toBeInstanceOf(InvalidAnswersError);
    expect(steps(h.calls)).toEqual(['questions', 'ask']);
  });

  it('reports every failing question id, not just the first', async () => {
    const h = harness({
      questions: [
        { id: 'a', message: 'A?', type: 'input' },
        { id: 'b', message: 'B?', type: 'confirm' },
      ],
      answers: {},
    });

    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidAnswersError);
    expect((err as InvalidAnswersError).issues.map((i) => i.questionId)).toEqual(['a', 'b']);
  });

  it.each<[string, QuestionDefinition[]]>([
    ['a select question has no choices', [{ id: 'ui', message: 'UI?', type: 'select' }]],
    ['a select question has an empty choices list', [{ id: 'ui', message: 'UI?', type: 'select', choices: [] }]],
    [
      'two questions share an id',
      [
        { id: 'name', message: 'Name?', type: 'input' },
        { id: 'name', message: 'Name again?', type: 'input' },
      ],
    ],
  ])('rejects a malformed question schema (%s) before prompting the user', async (_label, questions) => {
    const h = harness({ questions });

    await expect(runPlugin(h.plugin, TARGET, h.ports)).rejects.toBeInstanceOf(InvalidQuestionsError);
    expect(steps(h.calls)).toEqual(['questions']);
  });
});

describe('runPlugin — blueprint validation happens before the target is touched', () => {
  it.each([
    ['parent traversal', '../escape.txt'],
    ['nested parent traversal', 'src/../../escape.txt'],
    ['POSIX absolute path', '/etc/passwd'],
    ['Windows drive path', 'C:\\Windows\\evil.dll'],
    ['Windows drive-relative path', 'C:evil.dll'],
    ['UNC path', '\\\\server\\share\\x'],
    ['backslash traversal', 'src\\..\\..\\escape.txt'],
    ['empty path', ''],
    ['empty segment', 'src//a.ts'],
    ['dot segment', 'src/./a.ts'],
    ['trailing slash (directory, not file)', 'src/'],
    ['NUL byte', 'a\u0000.txt'],
    ['colon (NTFS alternate data stream)', 'a.txt:stream'],
  ])('rejects %s (%j) with InvalidBlueprintError', async (_label, badPath) => {
    const h = harness({ blueprint: { files: [{ path: badPath, content: 'x' }], postActions: [] } });

    await expect(runPlugin(h.plugin, TARGET, h.ports)).rejects.toBeInstanceOf(InvalidBlueprintError);
    expect(steps(h.calls)).not.toContain('ensureEmptyDir');
    expect(steps(h.calls)).not.toContain('writeFile');
  });

  it('rejects duplicate file paths, case-insensitively (Windows/macOS filesystems)', async () => {
    const h = harness({
      blueprint: {
        files: [
          { path: 'README.md', content: 'a' },
          { path: 'readme.md', content: 'b' },
        ],
        postActions: [],
      },
    });

    await expect(runPlugin(h.plugin, TARGET, h.ports)).rejects.toBeInstanceOf(InvalidBlueprintError);
    expect(steps(h.calls)).not.toContain('ensureEmptyDir');
  });

  it('rejects a run-command action with an empty command', async () => {
    const h = harness({
      blueprint: { files: [], postActions: [{ kind: 'run-command', command: '  ', args: [] }] },
    });

    await expect(runPlugin(h.plugin, TARGET, h.ports)).rejects.toBeInstanceOf(InvalidBlueprintError);
    expect(steps(h.calls)).not.toContain('ensureEmptyDir');
  });

  it('rejects an unknown post-action kind (e.g. from an untyped JS plugin)', async () => {
    const h = harness({
      blueprint: {
        files: [],
        postActions: [{ kind: 'rm-rf' } as unknown as ProjectBlueprint['postActions'][number]],
      },
    });

    await expect(runPlugin(h.plugin, TARGET, h.ports)).rejects.toBeInstanceOf(InvalidBlueprintError);
    expect(steps(h.calls)).not.toContain('ensureEmptyDir');
  });

  it('propagates a buildBlueprint() failure without touching the target', async () => {
    const h = harness({
      blueprint: () => {
        throw new Error('plugin bug');
      },
    });

    await expect(runPlugin(h.plugin, TARGET, h.ports)).rejects.toThrow('plugin bug');
    expect(steps(h.calls)).not.toContain('ensureEmptyDir');
  });
});

describe('runPlugin — §3.3 no pre-existing project is touched', () => {
  it('propagates an ensureEmptyDir() rejection and writes nothing', async () => {
    const h = harness({ ensureEmptyDirError: new Error('target is not empty') });

    await expect(runPlugin(h.plugin, TARGET, h.ports)).rejects.toThrow('target is not empty');
    expect(steps(h.calls)).not.toContain('writeFile');
    expect(steps(h.calls)).not.toContain('run');
  });

  it('forwards the optional force/ignoreEntries options verbatim to ensureEmptyDir (testing finding #1)', async () => {
    const h = harness();
    const options = { force: true, ignoreEntries: ['.git', '.agents'] };

    await runPlugin(h.plugin, TARGET, h.ports, options);

    expect(h.calls).toContainEqual({ step: 'ensureEmptyDir', targetDir: TARGET, options });
  });

  it('omits options from the ensureEmptyDir call when runPlugin is called without a 4th argument', async () => {
    const h = harness();

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(h.calls).toContainEqual({ step: 'ensureEmptyDir', targetDir: TARGET, options: undefined });
  });
});

describe('runPlugin — §3.2 best-effort failure reporting', () => {
  it('on a write failure, stops and reports exactly which files were and were not written', async () => {
    const h = harness({
      blueprint: {
        files: [
          { path: 'a.txt', content: 'A' },
          { path: 'b.txt', content: 'B' },
          { path: 'c.txt', content: 'C' },
        ],
        postActions: [{ kind: 'git-init' }],
      },
      failWriteOn: 'b.txt',
    });

    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ScaffoldWriteError);
    const writeErr = err as ScaffoldWriteError;
    expect(writeErr.targetDir).toBe(TARGET);
    expect(writeErr.writtenFiles).toEqual(['a.txt']);
    expect(writeErr.failedFile).toBe('b.txt');
    expect(writeErr.pendingFiles).toEqual(['c.txt']);
    expect(writeErr.cause).toBeInstanceOf(Error);
    expect(writeErr.message).toContain('b.txt');
    // No further writes and no post-actions after the failure.
    expect(h.calls.filter((c) => c.step === 'writeFile')).toHaveLength(2);
    expect(steps(h.calls)).not.toContain('run');
  });

  it('on a post-action failure, reports completed, failed, and pending actions', async () => {
    const h = harness({
      blueprint: {
        files: [{ path: 'a.txt', content: 'A' }],
        postActions: [
          { kind: 'git-init' },
          { kind: 'npm-install' },
          { kind: 'run-command', command: 'node', args: ['build.js'] },
        ],
      },
      failRunOn: 'npm',
    });

    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PostActionError);
    const actionErr = err as PostActionError;
    expect(actionErr.filesWritten).toEqual(['a.txt']);
    expect(actionErr.completedActions).toEqual([{ kind: 'git-init' }]);
    expect(actionErr.failedAction).toEqual({ kind: 'npm-install' });
    expect(actionErr.pendingActions).toEqual([{ kind: 'run-command', command: 'node', args: ['build.js'] }]);
    expect(actionErr.cause).toBeInstanceOf(Error);
    expect(h.calls.filter((c) => c.step === 'run')).toHaveLength(2);
  });
});

describe('formatPostAction — the single human-readable form of a post-action', () => {
  it.each<[PostActionDefinition, string]>([
    [{ kind: 'git-init' }, 'git init'],
    [{ kind: 'npm-install' }, 'npm install'],
    [{ kind: 'run-command', command: 'node', args: ['build.js', '--prod'] }, 'node build.js --prod'],
    [{ kind: 'run-command', command: 'make', args: [] }, 'make'],
  ])('formats %j as %j', (action, expected) => {
    expect(formatPostAction(action)).toBe(expected);
  });

  it('matches the command the orchestrator actually runs', async () => {
    const actions: PostActionDefinition[] = [
      { kind: 'git-init' },
      { kind: 'npm-install' },
      { kind: 'run-command', command: 'node', args: ['x.js'] },
    ];
    const h = harness({ blueprint: { files: [], postActions: actions } });

    await runPlugin(h.plugin, TARGET, h.ports);

    const ran = h.calls.flatMap((c) => (c.step === 'run' ? [[c.command, ...c.args].join(' ')] : []));
    expect(ran).toEqual(actions.map(formatPostAction));
  });
});

describe('runPlugin — ARCH-001 hook invocation points (preInit/postWrite/postInit)', () => {
  it('a plugin with no hooks field behaves byte-for-byte as before (no hook calls, same step sequence)', async () => {
    const h = harness({
      blueprint: {
        files: [{ path: 'a.txt', content: 'A' }],
        postActions: [{ kind: 'git-init' }],
      },
    });

    const result = await runPlugin(h.plugin, TARGET, h.ports);

    expect(steps(h.calls)).toEqual(['questions', 'ask', 'buildBlueprint', 'ensureEmptyDir', 'writeFile', 'run']);
    expect(h.calls.some((c) => c.step === 'hook')).toBe(false);
    expect(result).toEqual({ targetDir: TARGET, filesWritten: ['a.txt'], postActionsRun: [{ kind: 'git-init' }] });
  });

  it('runs preInit after answers are collected and before the blueprint is built', async () => {
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }], postActions: [] },
      hooks: { preInit: [() => {}] },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(steps(h.calls)).toEqual(['questions', 'ask', 'hook', 'buildBlueprint', 'ensureEmptyDir', 'writeFile']);
  });

  it('runs postWrite after the last writeFile and before any post-action runs', async () => {
    const h = harness({
      blueprint: {
        files: [{ path: 'a.txt', content: 'A' }],
        postActions: [{ kind: 'git-init' }],
      },
      hooks: { postWrite: [() => {}] },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(steps(h.calls)).toEqual([
      'questions',
      'ask',
      'buildBlueprint',
      'ensureEmptyDir',
      'writeFile',
      'hook',
      'run',
    ]);
  });

  it('runs postInit after all post-actions have run', async () => {
    const h = harness({
      blueprint: { files: [], postActions: [{ kind: 'git-init' }] },
      hooks: { postInit: [() => {}] },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(steps(h.calls)).toEqual(['questions', 'ask', 'buildBlueprint', 'ensureEmptyDir', 'run', 'hook']);
  });

  it('runs all three hook moments together, each at its own point, in order', async () => {
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }], postActions: [{ kind: 'git-init' }] },
      hooks: {
        preInit: [() => {}],
        postWrite: [() => {}],
        postInit: [() => {}],
      },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(steps(h.calls)).toEqual([
      'questions',
      'ask',
      'hook', // preInit
      'buildBlueprint',
      'ensureEmptyDir',
      'writeFile',
      'hook', // postWrite
      'run',
      'hook', // postInit
    ]);
    expect(h.calls.filter((c) => c.step === 'hook').map((c) => (c as { name: HookName }).name)).toEqual([
      'preInit',
      'postWrite',
      'postInit',
    ]);
  });

  it('runs multiple handlers for the same moment in array order', async () => {
    const order: string[] = [];
    const h = harness({
      hooks: {
        preInit: [
          () => {
            order.push('first');
          },
          () => {
            order.push('second');
          },
        ],
      },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(order).toEqual(['first', 'second']);
    expect(h.calls.filter((c) => c.step === 'hook').map((c) => (c as { index: number }).index)).toEqual([0, 1]);
  });

  it('passes the real 3 ports (prompter, fileWriter, processRunner) to every hook handler', async () => {
    let seenPorts: HookPorts | undefined;
    const h = harness({
      hooks: {
        postInit: [
          (ports) => {
            seenPorts = ports;
          },
        ],
      },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    // ARCH-004 Invariant A: hooks get a NEW object carrying exactly these 3
    // ports (never `ports` itself, so a hook can never reach the
    // orchestrator-only `fileRemover`) — same port values, deliberately not
    // the same object reference.
    expect(seenPorts).not.toBe(h.ports);
    expect(seenPorts).toEqual({
      prompter: h.ports.prompter,
      fileWriter: h.ports.fileWriter,
      processRunner: h.ports.processRunner,
    });
    expect(Object.keys(seenPorts as object).sort()).toEqual(['fileWriter', 'processRunner', 'prompter']);
  });

  it('passes the same resolved answers reference to every hook moment (preInit/postWrite/postInit), never re-resolved per call', async () => {
    const seenAnswers: Record<HookName, Answers> = {} as Record<HookName, Answers>;
    const h = harness({
      questions: [{ id: 'name', message: 'Name?', type: 'input' }],
      answers: { name: 'demo' },
      blueprint: { files: [{ path: 'a.txt', content: 'A' }], postActions: [{ kind: 'git-init' }] },
      hooks: {
        preInit: [
          (_ports, answers) => {
            seenAnswers.preInit = answers;
          },
        ],
        postWrite: [
          (_ports, answers) => {
            seenAnswers.postWrite = answers;
          },
        ],
        postInit: [
          (_ports, answers) => {
            seenAnswers.postInit = answers;
          },
        ],
      },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(seenAnswers.preInit).toEqual({ name: 'demo' });
    expect(seenAnswers.postWrite).toBe(seenAnswers.preInit);
    expect(seenAnswers.postInit).toBe(seenAnswers.preInit);
  });

  it('passes { targetDir } to every postWrite and postInit handler, and no context to preInit', async () => {
    const seen: Array<[HookName, HookContext | undefined]> = [];
    const record =
      (name: HookName): HookBody =>
      (_ports, _answers, context) => {
        seen.push([name, context]);
      };
    const h = harness({
      hooks: {
        preInit: [record('preInit')],
        postWrite: [record('postWrite'), record('postWrite')],
        postInit: [record('postInit')],
      },
    });

    await runPlugin(h.plugin, TARGET, h.ports);

    expect(seen).toEqual([
      ['preInit', undefined],
      ['postWrite', { targetDir: TARGET }],
      ['postWrite', { targetDir: TARGET }],
      ['postInit', { targetDir: TARGET }],
    ]);
  });

  it('wraps a thrown preInit hook in HookError, naming the hook and the handler index', async () => {
    const boom = new Error('preInit exploded');
    const h = harness({
      hooks: {
        preInit: [
          () => {
            throw boom;
          },
        ],
      },
    });

    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HookError);
    const hookErr = err as HookError;
    expect(hookErr.hookName).toBe('preInit');
    expect(hookErr.handlerIndex).toBe(0);
    expect(hookErr.cause).toBe(boom);
    expect(steps(h.calls)).toEqual(['questions', 'ask', 'hook']);
    expect(steps(h.calls)).not.toContain('buildBlueprint');
  });

  it('wraps a thrown postWrite hook in HookError and stops before running post-actions', async () => {
    const boom = new Error('postWrite exploded');
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }], postActions: [{ kind: 'git-init' }] },
      hooks: {
        postWrite: [
          () => {
            throw boom;
          },
        ],
      },
    });

    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HookError);
    const hookErr = err as HookError;
    expect(hookErr.hookName).toBe('postWrite');
    expect(hookErr.handlerIndex).toBe(0);
    expect(hookErr.cause).toBe(boom);
    expect(steps(h.calls)).not.toContain('run');
  });

  it('wraps a thrown postInit hook in HookError, after post-actions already ran', async () => {
    const boom = new Error('postInit exploded');
    const h = harness({
      blueprint: { files: [], postActions: [{ kind: 'git-init' }] },
      hooks: {
        postInit: [
          () => {
            throw boom;
          },
        ],
      },
    });

    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HookError);
    const hookErr = err as HookError;
    expect(hookErr.hookName).toBe('postInit');
    expect(hookErr.handlerIndex).toBe(0);
    expect(hookErr.cause).toBe(boom);
    expect(h.calls.filter((c) => c.step === 'run')).toHaveLength(1);
  });

  it('reports the index of the specific failing handler when a later handler in the array throws', async () => {
    const boom = new Error('second handler exploded');
    const h = harness({
      hooks: {
        preInit: [
          () => {},
          () => {
            throw boom;
          },
        ],
      },
    });

    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HookError);
    expect((err as HookError).handlerIndex).toBe(1);
    expect(h.calls.filter((c) => c.step === 'hook')).toHaveLength(2);
  });

  describe('the fake FileWriter\'s new readFile/overwriteFile methods (Task 034)', () => {
    it('readFile resolves undefined for a path nothing has written yet', async () => {
      let seen: string | undefined;
      const h = harness({
        hooks: {
          preInit: [
            async (ports) => {
              seen = await ports.fileWriter.readFile('nope.txt');
            },
          ],
        },
      });

      await runPlugin(h.plugin, TARGET, h.ports);

      expect(seen).toBeUndefined();
      expect(h.calls).toContainEqual({ step: 'readFile', path: 'nope.txt' });
    });

    it('overwriteFile stores content that a later readFile call (even in a later hook moment) can see', async () => {
      let seenAfterOverwrite: string | undefined;
      const h = harness({
        blueprint: { files: [{ path: 'a.txt', content: 'A' }], postActions: [] },
        hooks: {
          preInit: [
            async (ports) => {
              await ports.fileWriter.overwriteFile('target.ts', 'patched content');
            },
          ],
          postWrite: [
            async (ports) => {
              seenAfterOverwrite = await ports.fileWriter.readFile('target.ts');
            },
          ],
        },
      });

      await runPlugin(h.plugin, TARGET, h.ports);

      expect(seenAfterOverwrite).toBe('patched content');
      expect(h.calls).toContainEqual({ step: 'overwriteFile', path: 'target.ts', content: 'patched content' });
    });

    it("overwriteFile does not disturb writeFile's own exclusive semantics — both methods remain independent", async () => {
      const h = harness({
        blueprint: { files: [{ path: 'a.txt', content: 'A' }], postActions: [] },
        hooks: {
          postInit: [
            async (ports) => {
              await ports.fileWriter.overwriteFile('a.txt', 'overwritten via the new method');
            },
          ],
        },
      });

      await runPlugin(h.plugin, TARGET, h.ports);

      // writeFile was still called exactly once for 'a.txt' (its own path
      // space in the fake), unaffected by overwriteFile targeting the same
      // string key under its own, separate method.
      expect(h.calls.filter((c) => c.step === 'writeFile')).toHaveLength(1);
      expect(await h.ports.fileWriter.readFile('a.txt')).toBe('overwritten via the new method');
    });
  });
});

// ---------------------------------------------------------------------------
// ARCH-004 / SK-ADR-006 — rollback of files written by a failed run
// ---------------------------------------------------------------------------

type RemoverCall =
  | { op: 'removeFile'; path: string; root: string }
  | { op: 'removeDirIfEmpty'; path: string; root: string };

/**
 * A fake `FileRemover`: records every call (op + path + root) and can be
 * told to fail specific absolute paths, so tests can assert both "what got
 * removed, in what order" and "a rollback failure never masks the original
 * error".
 */
function fakeFileRemover(opts: { failRemoveFileOn?: string[] } = {}): {
  fileRemover: FileRemover;
  calls: RemoverCall[];
} {
  const calls: RemoverCall[] = [];
  const fileRemover: FileRemover = {
    async removeFile(path, root) {
      calls.push({ op: 'removeFile', path, root });
      if (opts.failRemoveFileOn?.includes(path)) {
        throw new Error(`EBUSY: resource busy removing ${path}`);
      }
    },
    async removeDirIfEmpty(path, root) {
      calls.push({ op: 'removeDirIfEmpty', path, root });
    },
  };
  return { fileRemover, calls };
}

describe('runPlugin — ARCH-004/SK-ADR-006 rollback on a D1 failure class', () => {
  it('on ScaffoldWriteError, removes exactly the files written so far, in reverse order', async () => {
    const { fileRemover, calls } = fakeFileRemover();
    const h = harness({
      blueprint: {
        files: [
          { path: 'a.txt', content: 'A' },
          { path: 'src/nested/b.ts', content: 'B' },
          { path: 'c.txt', content: 'C' },
        ],
        postActions: [],
      },
      failWriteOn: 'c.txt',
    });

    const err = await runPlugin(h.plugin, TARGET, { ...h.ports, fileRemover }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ScaffoldWriteError);
    const writeErr = err as ScaffoldWriteError;
    expect(writeErr.writtenFiles).toEqual(['a.txt', 'src/nested/b.ts']);
    expect(writeErr.rolledBack).toEqual(['src/nested/b.ts', 'a.txt']);
    expect(writeErr.rollbackFailures).toEqual([]);

    expect(calls.filter((c) => c.op === 'removeFile')).toEqual([
      { op: 'removeFile', path: `${TARGET}/src/nested/b.ts`, root: TARGET },
      { op: 'removeFile', path: `${TARGET}/a.txt`, root: TARGET },
    ]);
    // Deepest directory pruned first.
    const dirPrunes = calls.filter((c) => c.op === 'removeDirIfEmpty').map((c) => c.path);
    expect(dirPrunes).toEqual([`${TARGET}/src/nested`, `${TARGET}/src`]);
  });

  it('on a HookError raised in postWrite, rolls back everything written by this run', async () => {
    const { fileRemover, calls } = fakeFileRemover();
    const boom = new Error('postWrite guard failed');
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }, { path: 'b.txt', content: 'B' }], postActions: [] },
      hooks: {
        postWrite: [
          () => {
            throw boom;
          },
        ],
      },
    });

    const err = await runPlugin(h.plugin, TARGET, { ...h.ports, fileRemover }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HookError);
    const hookErr = err as HookError;
    expect(hookErr.hookName).toBe('postWrite');
    expect(hookErr.filesWritten).toEqual(['a.txt', 'b.txt']);
    expect(hookErr.rolledBack).toEqual(['b.txt', 'a.txt']);
    expect(hookErr.rollbackFailures).toEqual([]);
    expect(calls.filter((c) => c.op === 'removeFile')).toHaveLength(2);
  });

  it.each<[string, Partial<Record<HookName, (() => void)[]>>, string]>([
    ['preInit', { preInit: [() => { throw new Error('boom'); }] }, 'preInit'],
    ['postInit', { postInit: [() => { throw new Error('boom'); }] }, 'postInit'],
  ])('does NOT roll back a HookError raised in %s', async (_label, hooks) => {
    const { fileRemover, calls } = fakeFileRemover();
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }], postActions: [] },
      hooks,
    });

    const err = await runPlugin(h.plugin, TARGET, { ...h.ports, fileRemover }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HookError);
    expect((err as HookError).rolledBack).toEqual([]);
    expect(calls.filter((c) => c.op === 'removeFile')).toHaveLength(0);
  });

  it('does NOT roll back a PostActionError — the project is complete, files stay', async () => {
    const { fileRemover, calls } = fakeFileRemover();
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }], postActions: [{ kind: 'npm-install' }] },
      failRunOn: 'npm',
    });

    const err = await runPlugin(h.plugin, TARGET, { ...h.ports, fileRemover }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PostActionError);
    expect(calls.filter((c) => c.op === 'removeFile')).toHaveLength(0);
  });

  it('keepOnFailure:true preserves the legacy behavior exactly — nothing removed, empty rollback fields', async () => {
    const { fileRemover, calls } = fakeFileRemover();
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }, { path: 'b.txt', content: 'B' }], postActions: [] },
      failWriteOn: 'b.txt',
    });

    const err = await runPlugin(h.plugin, TARGET, { ...h.ports, fileRemover }, { keepOnFailure: true }).catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(ScaffoldWriteError);
    const writeErr = err as ScaffoldWriteError;
    expect(writeErr.writtenFiles).toEqual(['a.txt']);
    expect(writeErr.rolledBack).toEqual([]);
    expect(writeErr.rollbackFailures).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('a missing fileRemover preserves the legacy behavior exactly — no port, nothing removed', async () => {
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }, { path: 'b.txt', content: 'B' }], postActions: [] },
      failWriteOn: 'b.txt',
    });

    // h.ports carries no fileRemover at all — the pre-ARCH-004 shape.
    const err = await runPlugin(h.plugin, TARGET, h.ports).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ScaffoldWriteError);
    const writeErr = err as ScaffoldWriteError;
    expect(writeErr.rolledBack).toEqual([]);
    expect(writeErr.rollbackFailures).toEqual([]);
  });

  it('a rollback failure never masks the original error, and is reported alongside it', async () => {
    const { fileRemover } = fakeFileRemover({ failRemoveFileOn: [`${TARGET}/a.txt`] });
    const h = harness({
      blueprint: { files: [{ path: 'a.txt', content: 'A' }, { path: 'b.txt', content: 'B' }], postActions: [] },
      failWriteOn: 'b.txt',
    });

    const err = await runPlugin(h.plugin, TARGET, { ...h.ports, fileRemover }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ScaffoldWriteError);
    const writeErr = err as ScaffoldWriteError;
    // The original write failure is still what's reported...
    expect(writeErr.failedFile).toBe('b.txt');
    expect(writeErr.message).toContain('b.txt');
    // ...and the partial rollback outcome is attached, not swallowed.
    expect(writeErr.rolledBack).toEqual([]);
    expect(writeErr.rollbackFailures).toEqual([
      { path: 'a.txt', reason: expect.stringContaining('EBUSY') },
    ]);
  });

  it('a hook never receives the fileRemover port, even when one is configured', async () => {
    const { fileRemover } = fakeFileRemover();
    let seenPorts: HookPorts | undefined;
    const h = harness({
      hooks: {
        postInit: [
          (ports) => {
            seenPorts = ports;
          },
        ],
      },
    });

    await runPlugin(h.plugin, TARGET, { ...h.ports, fileRemover });

    expect(seenPorts).toBeDefined();
    expect('fileRemover' in (seenPorts as object)).toBe(false);
    expect(Object.keys(seenPorts as object).sort()).toEqual(['fileWriter', 'processRunner', 'prompter']);
  });
});
