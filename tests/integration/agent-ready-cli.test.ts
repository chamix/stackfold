import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * What a program gets when it drives the real, *built* CLI
 * (`dist/cli/index.js`) as a child process: `--json` on stdout, warnings on
 * stderr, and an error for answers that match no question. Nothing is
 * stubbed: the real registries, cosmiconfig, commander and picocolors run.
 *
 * Precondition: `npm run build` must have run at least once before this file
 * runs.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const STACKFOLD_CLI = join(REPO_ROOT, 'dist/cli/index.js');
const CLI_TIMEOUT = 30_000;
const ESC = '\u001b';

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface StackDetails {
  id: string;
  name: string;
  description: string;
  questions: { id: string; type: string; choices?: string[]; constraints?: object }[];
}

let root: string;
let fakeHome: string;

/** NO_COLOR wins over FORCE_COLOR, so exactly one of the two is ever set. */
function childEnv(color: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  delete env.NO_COLOR;
  delete env.FORCE_COLOR;
  return color ? { ...env, FORCE_COLOR: '1' } : { ...env, NO_COLOR: '1' };
}

function runBuiltCli(args: string[], { color = false } = {}): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [STACKFOLD_CLI, ...args],
      { cwd: root, timeout: CLI_TIMEOUT, env: childEnv(color) },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolvePromise({ code, stdout, stderr });
      }
    );
  });
}

/** The whole stdout must be one plain JSON document followed by a single newline. */
function parseStdout(result: RunResult): unknown {
  expect(result.code, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
  expect(result.stdout).not.toContain(ESC);
  // JSON.stringify writes a color code inside a value as these six characters, never as a raw ESC.
  expect(result.stdout).not.toContain('\\u001b');
  expect(result.stdout).toMatch(/[^\n]\n$/);
  return JSON.parse(result.stdout);
}

async function registerInProject(plugins: Record<string, { source: string; kind: string }>): Promise<void> {
  await writeFile(join(root, '.stackfold-pluginsrc.json'), JSON.stringify({ plugins }), 'utf8');
}

beforeEach(async () => {
  root = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-agent-ready-cli-')));
  fakeHome = realpathSync.native(await mkdtemp(join(tmpdir(), 'stackfold-agent-ready-cli-home-')));
  await writeFile(join(root, 'package.json'), '{"name":"fixture","version":"0.0.0"}\n', 'utf8');
});

afterEach(async () => {
  for (const dir of [root, fakeHome]) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('real built CLI: --json', () => {
  it.each([
    { label: 'without color', color: false },
    { label: 'under FORCE_COLOR=1', color: true },
  ])(
    'list and info describe every included stack as JSON, $label',
    async ({ color }) => {
      // Proves the environment really turns color on or off for the text output.
      const text = await runBuiltCli(['list'], { color });
      expect(text.stdout.includes(ESC)).toBe(color);

      const listResult = await runBuiltCli(['list', '--json'], { color });
      const { stacks } = parseStdout(listResult) as { stacks: { id: string; name: string; description: string }[] };
      expect(listResult.stderr).toBe('');
      expect(stacks.map((stack) => stack.id)).toEqual(
        expect.arrayContaining(['web-app-stackfold', 'electron-stackfold', 'node-cli-stackfold'])
      );
      expect(stacks.map((stack) => stack.id)).not.toContain('electron-ts');

      const details: StackDetails[] = [];
      for (const stack of stacks) {
        const infoResult = await runBuiltCli(['info', stack.id, '--json'], { color });
        const info = parseStdout(infoResult) as StackDetails;
        expect(infoResult.stderr).toBe('');
        expect(info).toMatchObject(stack);
        expect(info.questions.length).toBeGreaterThan(0);
        details.push(info);
      }

      const questions = details.flatMap((info) => info.questions);
      const selects = questions.filter((question) => question.type === 'select');
      expect(selects.length).toBeGreaterThan(0);
      for (const question of selects) expect(question.choices?.length, question.id).toBeGreaterThan(0);
      expect(questions.some((question) => question.constraints !== undefined)).toBe(true);
      expect(questions.filter((question) => 'validate' in question)).toEqual([]);
    },
    300_000
  );

  it(
    'a broken external plugin leaves stdout parseable and its warning on stderr',
    async () => {
      await registerInProject({ 'broken-fixture': { source: './missing.json', kind: 'scaffold-json' } });

      const result = await runBuiltCli(['list', '--json']);
      const { stacks } = parseStdout(result) as { stacks: { id: string }[] };

      expect(stacks.map((stack) => stack.id)).toContain('web-app-stackfold');
      expect(stacks.map((stack) => stack.id)).not.toContain('broken-fixture');
      expect(result.stderr).toMatch(/external plugin "broken-fixture".*failed to load/);
    },
    60_000
  );

  it(
    'info <unknown> --json exits 1 with the usual message and an empty stdout',
    async () => {
      const result = await runBuiltCli(['info', 'rails', '--json']);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe(
        'stackfold info: unknown stack "rails". Run `stackfold list` to see the available stacks. A plugin registered with --project is only found from its own project, up to the nearest folder with a package.json.\n'
      );
    },
    60_000
  );
});

describe('real built CLI: answers that match no question', () => {
  beforeEach(async () => {
    await writeFile(
      join(root, 'my-plugin.json'),
      JSON.stringify({
        id: 'answers-fixture',
        description: 'A fixture plugin with two questions and no follow-up actions.',
        questions: [
          { id: 'appName', message: 'App name?', type: 'input', default: 'Fixture App' },
          { id: 'flavor', message: 'Flavor?', type: 'select', choices: ['a', 'b'], default: 'a' },
        ],
        steps: [{ action: 'writeFile', params: { path: 'README.md', content: '# {{appName}} {{flavor}}\n' } }],
      }),
      'utf8'
    );
    await registerInProject({ 'answers-fixture': { source: './my-plugin.json', kind: 'scaffold-json' } });
  });

  it(
    'one error names the unknown keys of --config and --answer, and nothing is written',
    async () => {
      await writeFile(join(root, 'clean.json'), JSON.stringify({ appName: 'My App' }), 'utf8');
      await writeFile(join(root, 'typo.json'), JSON.stringify({ appName: 'My App', typo: 'x' }), 'utf8');

      const clean = await runBuiltCli(['init', 'answers-fixture', 'clean', '--config', 'clean.json', '--answer', 'flavor=b']);
      expect(clean.code, clean.stderr).toBe(0);
      expect(clean.stderr).toBe('');

      const before = (await readdir(root, { recursive: true })).sort();
      expect(before).not.toContain('rejected');

      for (const target of [['rejected'], ['clean', '--force']]) {
        const rejected = await runBuiltCli([
          ...['init', 'answers-fixture', ...target, '--config', 'typo.json'],
          ...['--answer', 'flavor=a', '--answer', 'foo=1'],
        ]);
        expect(rejected).toEqual({
          code: 1,
          stdout: '',
          stderr: 'stackfold init: unknown answers: typo, foo. answers-fixture asks for: appName, flavor.\n',
        });
      }

      expect((await readdir(root, { recursive: true })).sort()).toEqual(before);
      expect(await readdir(join(root, 'clean'))).toEqual(['README.md']);
      expect(await readFile(join(root, 'clean', 'README.md'), 'utf8')).toBe('# My App b\n');
    },
    90_000
  );
});

describe('real built CLI: init without a terminal and without answers', () => {
  it(
    'generates a plugin that asks no questions, and still refuses one that asks some',
    async () => {
      const steps = [{ action: 'writeFile', params: { path: 'README.md', content: 'ok\n' } }];
      const questions = [{ id: 'appName', message: 'App name?', type: 'input', default: 'app' }];
      for (const definition of [
        { id: 'silent', description: 'Asks nothing.', questions: [], steps },
        { id: 'asking', description: 'Asks something.', questions, steps },
      ]) {
        await writeFile(join(root, `${definition.id}.json`), JSON.stringify(definition), 'utf8');
      }
      await registerInProject({
        silent: { source: './silent.json', kind: 'scaffold-json' },
        asking: { source: './asking.json', kind: 'scaffold-json' },
      });

      expect(await runBuiltCli(['init', 'silent', 'out'])).toEqual({
        code: 0,
        stdout: `Scaffolded silent project in ${join(root, 'out')} (1 files).\n`,
        stderr: '',
      });
      expect(await readFile(join(root, 'out', 'README.md'), 'utf8')).toBe('ok\n');

      const refused = await runBuiltCli(['init', 'asking', 'refused']);
      expect({ code: refused.code, stdout: refused.stdout }).toEqual({ code: 1, stdout: '' });
      expect(refused.stderr).toContain('no interactive terminal is available to ask the questions');
      expect(await readdir(root)).not.toContain('refused');
    },
    60_000
  );
});
