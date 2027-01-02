import type { Command } from 'commander';
import type { PluginRegistry } from '../../core/ports.js';
import { formatPluginInfo, toPluginDetails } from '../pluginHelp.js';
import { removedStackMessage } from '../removedStacks.js';

export interface InfoCommandDependencies {
  registry: PluginRegistry;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/**
 * `stackfold info <stack>` — a single plugin's detailed help: display
 * name, description, its optional `help.details` prose (omitted when the
 * plugin doesn't provide one), and the questions it will ask. With
 * `--json`, stdout is a single JSON document.
 */
export function registerInfoCommand(program: Command, deps: InfoCommandDependencies): void {
  program
    .command('info')
    .description("Show a stackfold plugin's detailed help")
    .argument('<stack>', 'Plugin/stack id, e.g. "electron-stackfold"')
    .option('--json', 'print the help as a single JSON document, for programs', false)
    .action(async (stack: string, options: { json: boolean }) => {
      process.exitCode = await runInfo(stack, deps, options);
    });
}

/** Returns the process exit code; never throws. */
export async function runInfo(
  stack: string,
  deps: InfoCommandDependencies,
  options: { json?: boolean } = {}
): Promise<number> {
  const { registry, stdout, stderr } = deps;

  const plugin = await registry.resolve(stack);
  if (!plugin) {
    stderr(
      removedStackMessage('info', stack) ??
        `stackfold info: unknown stack "${stack}". Run \`stackfold list\` to see the available stacks. ` +
          'A plugin registered with --project is only found from its own project, up to the nearest folder with a package.json.'
    );
    return 1;
  }

  if (options.json) {
    stdout(JSON.stringify(toPluginDetails(plugin), null, 2));
    return 0;
  }

  for (const line of formatPluginInfo(plugin)) stdout(line);
  return 0;
}
