import { resolve, join } from 'node:path';
import { cosmiconfig } from 'cosmiconfig';
import type { Command } from 'commander';
import {
  HookError,
  PostActionError,
  ScaffoldWriteError,
  formatPostAction,
  runPlugin,
  type OrchestratorPorts,
  type ScaffoldResult,
} from '../../core/orchestrator.js';
import type { PluginRegistry } from '../../core/ports.js';
import type { Answers, AnswerValue, QuestionDefinition, StackfoldPlugin } from '../../core/types.js';
import type { ProjectOpener } from '../../infra/open.js';
import { StaticPrompter } from '../../infra/prompter.js';
import { formatPluginListEntry } from '../pluginHelp.js';

/**
 * The `claude-blueprints` governance workflow drops these into a target
 * directory before `stackfold init` ever runs (see testing finding #1 in
 * initial_scaffold.md). This allowlist is a composition-root concern: core/
 * (`ports.ts`, `fs.ts`, `orchestrator.ts`) stays generic and never learns
 * what "governance" means — it only ever sees `ignoreEntries`. Not
 * user-configurable; no second case exists yet (regla de tres).
 */
const GOVERNANCE_ENTRIES = ['.git', '.agents', '.claude', 'CLAUDE.md'] as const;

export interface InitCommandDependencies {
  registry: PluginRegistry;
  ports: OrchestratorPorts;
  /** Base for resolving a relative target directory. */
  cwd: () => string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /**
   * Task 044 (UX-001 RF-3): opens the scaffolded folder/main file with the
   * OS default application, at the end of a successful, interactive
   * `init`. A CLI-layer-only dependency — never part of
   * `OrchestratorPorts`/the plugin contract (see `infra/open.ts`'s own
   * header comment).
   */
  opener: ProjectOpener;
  /**
   * Whether the terminal can show interactive prompts (a TTY on stdin). Optional:
   * absent means "assume yes", which is what the unit tests with a fake prompter
   * want. The composition root injects the real check.
   */
  canPrompt?: () => boolean;
}

/**
 * `stackfold init <stack> <directory>` — scaffold a new project from a
 * plugin. All concrete dependencies are injected by the composition root
 * (cli/index.ts).
 */
export function registerInitCommand(program: Command, deps: InitCommandDependencies): void {
  program
    .command('init')
    .description('Scaffold a new project from a stackfold plugin')
    .argument('[stack]', 'Plugin/stack to use, e.g. "electron-stackfold"')
    .argument('[directory]', 'Target directory (must be empty or not exist yet)')
    .option('--force', 'scaffold into a non-empty directory anyway (existing files are still never overwritten)', false)
    .option('--config <path>', 'load non-interactive answers from a config file (json/yaml/js via cosmiconfig)')
    .option(
      '--answer <keyValue>',
      'set one answer directly, repeatable: key=value ("true"/"false" become booleans, everything else stays a string)',
      (value: string, prev: string[]) => [...prev, value],
      [] as string[]
    )
    .option('--no-open', "don't prompt to open the project after a successful init")
    .option(
      '--keep-on-failure',
      'on a failed write or postWrite hook, leave the partial files in place instead of rolling them back',
      false
    )
    .action(
      async (
        stack?: string,
        directory?: string,
        options?: {
          force?: boolean;
          config?: string;
          answer?: string[];
          open?: boolean;
          keepOnFailure?: boolean;
        }
      ) => {
        process.exitCode = await runInit(stack, directory, deps, {
          force: options?.force ?? false,
          config: options?.config,
          answer: options?.answer ?? [],
          open: options?.open ?? true,
          keepOnFailure: options?.keepOnFailure ?? false,
        });
      }
    );
}

/** Returns the process exit code; never throws. */
export async function runInit(
  stack: string | undefined,
  directory: string | undefined,
  deps: InitCommandDependencies,
  options?: { force?: boolean; config?: string; answer?: string[]; open?: boolean; keepOnFailure?: boolean }
): Promise<number> {
  const { registry, stdout, stderr } = deps;

  if (!stack) {
    stderr('stackfold init: no stack specified. Usage: stackfold init <stack> <directory>');
    await printAvailable(registry, stderr);
    return 1;
  }

  const plugin = await registry.resolve(stack);
  if (!plugin) {
    stderr(`stackfold init: unknown stack "${stack}". Run \`stackfold list\` to see the available stacks.`);
    return 1;
  }

  if (!directory) {
    stderr(`stackfold init: no target directory specified. Usage: stackfold init ${plugin.id} <directory>`);
    return 1;
  }

  const targetDir = resolve(deps.cwd(), directory);

  try {
    const nonInteractive = await resolveNonInteractiveAnswers(options?.config, options?.answer ?? [], deps.cwd());
    const nonInteractiveAnswers = nonInteractive?.answers;
    if (nonInteractive !== undefined) {
      const warning = unknownAnswersWarning(plugin, nonInteractive.givenKeys);
      if (warning !== undefined) stderr(warning);
    }
    if (nonInteractiveAnswers === undefined && deps.canPrompt?.() === false) {
      stderr(
        'stackfold init: no interactive terminal is available to ask the questions. ' +
          `Pass the answers with --config <file> or --answer key=value (run \`stackfold info ${plugin.id}\` to see the question ids).`
      );
      return 1;
    }
    const ports =
      nonInteractiveAnswers === undefined
        ? deps.ports
        : { ...deps.ports, prompter: new StaticPrompter(nonInteractiveAnswers) };

    const result = await runPlugin(plugin, targetDir, ports, {
      force: options?.force ?? false,
      ignoreEntries: GOVERNANCE_ENTRIES,
      keepOnFailure: options?.keepOnFailure ?? false,
    });
    stdout(`Scaffolded ${plugin.id} project in ${result.targetDir} (${result.filesWritten.length} files).`);

    await maybePromptToOpen(result, deps, options, nonInteractiveAnswers);
    printClosingLegend(stdout);

    return 0;
  } catch (err) {
    // ARCH-004/D5: rollback only ever actually ran when a `fileRemover` was
    // wired AND `--keep-on-failure` was not given — mirrors exactly the
    // condition `runPlugin()` itself used, so the message shown here never
    // drifts from what really happened (e.g. a caller with no `fileRemover`
    // at all must still see today's "remove or keep by hand" wording,
    // regardless of this flag's value).
    const rollbackEnabled = Boolean(deps.ports.fileRemover) && !(options?.keepOnFailure ?? false);
    reportFailure(err, stderr, rollbackEnabled);
    return isPromptAbort(err) ? 130 : 1;
  }
}

/**
 * Closing message of a successful `init`, last thing printed so it is what a
 * person at the terminal ends up reading. Same wording as the optional intro
 * block of `web-app-stackfold` (keep the two in sync by hand). Skipped when
 * stdout is not a TTY so scripts, CI and agents that capture the output are
 * not handed prose they never asked for — the same criterion as the
 * "open the project" prompt below.
 */
const CLOSING_LEGEND: readonly string[] = [
  '',
  "Built with Stackfold. Stackfold's job ends here — there's no watcher, no re-generation, nothing left to run.",
  "This is where Stackfold's help ends. It got you past the blank-page barrier — creating the folders, wiring everything up behind the scenes — and left you a solid skeleton to build your ideas on. :)",
  'Stackfold is a personal, open-source project, made for the community. Ideas, bug reports and contributions are welcome on GitHub: https://github.com/chamix/stackfold',
];

function printClosingLegend(write: (line: string) => void): void {
  if (!process.stdout.isTTY) return;
  for (const line of CLOSING_LEGEND) write(line);
}

const OPEN_FOLDER = 'Open folder';
const OPEN_MAIN_FILE = 'Open main file';
const DONT_OPEN = "Don't open";

/**
 * Task 044 (UX-001 RF-1/RF-4): the post-init "open the project" prompt.
 * Three-way skip, in this exact order (spec's own acceptance criteria,
 * reusing `resolveNonInteractiveAnswers()`'s and UX-002's established
 * non-interactive criteria — no new mechanism):
 *   1. `--no-open` (`options.open === false`).
 *   2. `init` ran non-interactively (`nonInteractiveAnswers !== undefined`
 *      — `--config`/`--answer` were given, so `ports.prompter` is already
 *      a `StaticPrompter`, not a real interactive one).
 *   3. `!process.stdout.isTTY` (no interactive terminal to prompt into).
 *
 * A rejected/aborted prompt (Ctrl+C, `ExitPromptError`) is NOT caught
 * here — it propagates up into `runInit()`'s own `catch`, the same
 * `isPromptAbort(err)` handling every other prompt rejection in this file
 * already gets (exit code 130).
 */
async function maybePromptToOpen(
  result: ScaffoldResult,
  deps: InitCommandDependencies,
  options: { open?: boolean } | undefined,
  nonInteractiveAnswers: Answers | undefined
): Promise<void> {
  if (options?.open === false || nonInteractiveAnswers !== undefined || !process.stdout.isTTY) {
    return;
  }

  const choices = [OPEN_FOLDER, ...(result.mainFile !== undefined ? [OPEN_MAIN_FILE] : []), DONT_OPEN];
  const question: QuestionDefinition = {
    id: 'openChoice',
    message: 'Open the project now?',
    type: 'select',
    choices,
  };

  const answers = await deps.ports.prompter.ask([question]);
  const choice = answers[question.id];

  if (choice === OPEN_FOLDER) {
    await deps.opener.open(result.targetDir);
  } else if (choice === OPEN_MAIN_FILE && result.mainFile !== undefined) {
    await deps.opener.open(join(result.targetDir, result.mainFile));
  }
}

/**
 * Testing finding #2 — non-interactive `init` via config file + `--answer`
 * flags. Returns `undefined` when neither is given, meaning "stay
 * interactive" (today's `InquirerPrompter` behavior is unchanged); the
 * caller never even touches `cosmiconfig` in that case.
 *
 * Does no filtering/validation of its own — `resolveAnswers()` in the
 * orchestrator already drops undeclared keys, type-checks, and applies
 * each question's own `validate()`. This just produces `answers`, the raw,
 * possibly-partial map `StaticPrompter` will hand back verbatim, and
 * `givenKeys`, the key names the unknown-answers warning is built from.
 */
export async function resolveNonInteractiveAnswers(
  configPath: string | undefined,
  answerFlags: string[],
  cwd: string
): Promise<NonInteractiveAnswers | undefined> {
  if (configPath === undefined && answerFlags.length === 0) return undefined;

  let configAnswers: Answers = {};
  if (configPath !== undefined) {
    const result = await cosmiconfig('stackfold').load(resolve(cwd, configPath));
    const config = result?.config;
    if (result === null || typeof config !== 'object' || config === null || Array.isArray(config)) {
      throw new Error(`stackfold init: config file "${configPath}" must contain an object of answers.`);
    }
    configAnswers = config as Answers;
  }

  const givenKeys = Object.keys(configAnswers);
  const overrideAnswers: Answers = {};
  for (const entry of answerFlags) {
    const separatorIndex = entry.indexOf('=');
    if (separatorIndex === -1) {
      throw new Error(`stackfold init: --answer must be in the form key=value, got "${entry}".`);
    }
    const key = entry.slice(0, separatorIndex);
    const rawValue = entry.slice(separatorIndex + 1);
    overrideAnswers[key] = coerceAnswerValue(rawValue);
    givenKeys.push(key);
  }

  return { answers: { ...configAnswers, ...overrideAnswers }, givenKeys };
}

export interface NonInteractiveAnswers {
  answers: Answers;
  /**
   * Every key given, `--config` first and then `--answer`, possibly repeated.
   * The order is exact only for `--answer`: the parsed config object already
   * lists its integer-like keys first. Kept apart from `answers` because
   * merging into an object would reorder the `--answer` keys the same way and
   * drop an assigned `__proto__`.
   */
  givenKeys: string[];
}

/** The one-line warning for answers that match no question, or `undefined` when every one matches. */
function unknownAnswersWarning(plugin: StackfoldPlugin, givenKeys: string[]): string | undefined {
  const questionIds = new Set(plugin.questions().map((question) => question.id));
  const unknownKeys = [...new Set(givenKeys)].filter((key) => !questionIds.has(key));
  if (unknownKeys.length === 0) return undefined;

  const asksFor =
    questionIds.size === 0 ? 'asks no questions' : `asks for: ${[...questionIds].map(printableKey).join(', ')}`;
  return `stackfold init: ignoring unknown answers: ${unknownKeys.map(printableKey).join(', ')}. ${plugin.id} ${asksFor}.`;
}

/**
 * Keys come from the command line or a file, so they can hold anything. A plain
 * name (letters, digits, `_`, `$`, `.`, `-`) is printed as is; any other is
 * written as a JSON string, with the Unicode "Other" characters (control,
 * format, surrogate, private use, unassigned) and the line and paragraph
 * separators escaped. That keeps the warning on one line and free of terminal
 * and bidirectional controls. It does not reveal every blank-looking
 * character: U+3164, for one, counts as a letter and is printed as is.
 */
function printableKey(key: string): string {
  if (/^[\p{L}\p{N}_$][\p{L}\p{N}_$.-]*$/u.test(key)) return key;
  return JSON.stringify(key).replace(/[\p{C}\u2028\u2029]/gu, (char) =>
    char
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join('')
  );
}

function coerceAnswerValue(raw: string): AnswerValue {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
}

async function printAvailable(registry: PluginRegistry, write: (line: string) => void): Promise<void> {
  write('Available stacks:');
  (await registry.list()).forEach((p, index) => {
    if (index > 0) write('');
    for (const line of formatPluginListEntry(p)) write(`  ${line}`);
  });
}

/**
 * Best-effort failure reporting (initial_scaffold.md §3.2 resolution),
 * amended by ARCH-004/D5: when `rollbackEnabled` (a `fileRemover` was wired
 * and `--keep-on-failure` was not given), a `ScaffoldWriteError` or a
 * `postWrite` `HookError` reports what was actually rolled back instead of
 * the legacy "remove or keep by hand" wording — which stays byte-for-byte
 * unchanged whenever rollback did not run (no port, or the flag was given).
 */
function reportFailure(err: unknown, write: (line: string) => void, rollbackEnabled: boolean): void {
  if (isPromptAbort(err)) {
    write('stackfold init: aborted. Nothing was written.');
    return;
  }

  write(`stackfold init: ${err instanceof Error ? err.message : String(err)}`);

  if (err instanceof ScaffoldWriteError) {
    reportWrittenFiles(write, err.writtenFiles, rollbackEnabled, err.rolledBack, err.rollbackFailures);
    listSection(write, 'Failed:', [err.failedFile]);
    listSection(write, 'Not written:', err.pendingFiles);
  } else if (err instanceof HookError && err.hookName === 'postWrite') {
    reportWrittenFiles(write, err.filesWritten, rollbackEnabled, err.rolledBack, err.rollbackFailures);
  } else if (err instanceof PostActionError) {
    listSection(write, 'Completed follow-up actions:', err.completedActions.map(formatPostAction));
    listSection(write, 'Not run (run these by hand in the project directory):', [
      formatPostAction(err.failedAction),
      ...err.pendingActions.map(formatPostAction),
    ]);
  }
}

function reportWrittenFiles(
  write: (line: string) => void,
  writtenFiles: string[],
  rollbackEnabled: boolean,
  rolledBack: string[],
  rollbackFailures: { path: string; reason: string }[]
): void {
  if (!rollbackEnabled) {
    listSection(write, 'Written before the failure (remove or keep by hand):', writtenFiles);
    return;
  }

  write(`Rolled back ${rolledBack.length} file(s).`);
  listSection(
    write,
    'Could not remove (remove by hand):',
    rollbackFailures.map((f) => `${f.path} (${f.reason})`)
  );
}

function listSection(write: (line: string) => void, title: string, items: string[]): void {
  if (items.length === 0) return;
  write(title);
  for (const item of items) write(`  ${item}`);
}

/** @inquirer/prompts rejects with ExitPromptError on Ctrl+C. */
function isPromptAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'ExitPromptError';
}
