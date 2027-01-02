import { execFile } from 'node:child_process';
import { compileScaffold, type ScaffoldDefinition } from '../../src/core/authoring.js';
import { runPlugin } from '../../src/core/orchestrator.js';
import type { Answers, FileEntry, PostActionDefinition, StackfoldPlugin } from '../../src/core/types.js';
import { JsonLogicExpressionEvaluator } from '../../src/infra/expressionEvaluator.js';
import scaffoldJson from '../../src/plugins/electron-stackfold/scaffold.json' with { type: 'json' };

/** The plugin as the CLI registers it: compiled from the committed scaffold.json. */
export const electronStackfold: StackfoldPlugin = compileScaffold(
  scaffoldJson as ScaffoldDefinition,
  new JsonLogicExpressionEvaluator()
);

export const ANSWERS: Answers = { appName: 'My Cool App!', description: 'A demo app', author: 'Ada Lovelace' };

export interface GeneratedProject {
  /** In the order they were written. */
  files: FileEntry[];
  postActions: PostActionDefinition[];
  /** What the templates render from: the resolved answers plus the values the preInit hooks derive. */
  context: Answers;
}

/**
 * Generates the project through runPlugin() with in-memory ports. Calling
 * buildBlueprint() directly would skip the preInit hooks, and with them
 * packageName, bridgeGlobal and the LICENSE year.
 */
export async function generate(answers: Answers): Promise<GeneratedProject> {
  const written = new Map<string, string | Buffer>();
  let context: Answers = {};
  const observed: StackfoldPlugin = {
    ...electronStackfold,
    buildBlueprint: (resolved) => {
      context = { ...resolved };
      return electronStackfold.buildBlueprint(resolved);
    },
  };

  const result = await runPlugin(observed, '/work/app', {
    prompter: { ask: async () => answers },
    fileWriter: {
      ensureEmptyDir: async () => {},
      writeFile: async (path, content) => {
        written.set(path, content);
      },
      readFile: async () => undefined,
      overwriteFile: async () => {},
    },
    processRunner: { run: async () => {} },
  });

  return {
    files: result.filesWritten.map((path) => {
      const content = written.get(`/work/app/${path}`);
      if (content === undefined) throw new Error(`${path} was reported as written, but it never was`);
      return { path, content };
    }),
    postActions: result.postActionsRun,
    context,
  };
}

export async function fileContent(answers: Answers, path: string): Promise<string> {
  const entry = (await generate(answers)).files.find((f) => f.path === path);
  if (!entry) throw new Error(`${path} not in blueprint`);
  return entry.content.toString();
}

export function runTsc(tscBin: string, config: string): Promise<{ code: number; output: string }> {
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [tscBin, '-p', config, '--pretty', 'false'], (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, output: `${stdout}${stderr}`.trim() });
    });
  });
}

export function execNpm(args: string[], cwd: string, timeout: number): Promise<{ code: number; output: string }> {
  // On Windows `npm` resolves to a `.cmd` shim, which execFile cannot spawn
  // directly (EINVAL). Route through `cmd.exe /c` explicitly (fixed args,
  // no untrusted input) rather than the `shell: true` option, which would
  // concatenate args into an unescaped string.
  const [cmd, cmdArgs]: [string, string[]] =
    process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'npm', ...args]] : ['npm', args];
  return new Promise((resolvePromise) => {
    execFile(cmd, cmdArgs, { cwd, timeout, windowsHide: true }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, output: `${stdout}${stderr}`.trim() });
    });
  });
}
