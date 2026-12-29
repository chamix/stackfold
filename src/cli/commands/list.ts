import type { Command } from 'commander';
import type { PluginRegistry } from '../../core/ports.js';
import { formatPluginListEntry, toPluginSummary } from '../pluginHelp.js';

export interface ListCommandDependencies {
  registry: PluginRegistry;
  stdout: (line: string) => void;
}

/**
 * `stackfold list` — every registered plugin, one block each: display
 * name (falls back to `id`) plus its word-wrapped description. Shares
 * its entry format with `init`'s own "Available stacks" error listing,
 * via `pluginHelp.ts`. With `--json`, stdout is a single JSON document.
 */
export function registerListCommand(program: Command, deps: ListCommandDependencies): void {
  program
    .command('list')
    .description('List available stackfold plugins')
    .option('--json', 'print the list as a single JSON document, for programs', false)
    .action(async (options: { json: boolean }) => {
      await runList(deps, options);
    });
}

export async function runList(deps: ListCommandDependencies, options: { json?: boolean } = {}): Promise<void> {
  const { registry, stdout } = deps;
  const plugins = await registry.list();

  if (options.json) {
    stdout(JSON.stringify({ stacks: plugins.map(toPluginSummary) }, null, 2));
    return;
  }

  if (plugins.length === 0) {
    stdout('No plugins registered.');
    return;
  }

  stdout('Available stacks:');
  plugins.forEach((plugin, index) => {
    if (index > 0) stdout('');
    for (const line of formatPluginListEntry(plugin)) stdout(`  ${line}`);
  });
}
