import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The agent skill is prose, so nothing else notices when it drifts from the
 * CLI it describes or from the marketplace file that points at it. These tests
 * cover only that drift, never the wording. The commands and options are
 * checked against the real, *built* CLI, run as a child process.
 *
 * Precondition: `npm run build` must have run at least once before this file
 * runs (same precondition as `agent-ready-cli.test.ts`).
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const STACKFOLD_CLI = join(REPO_ROOT, 'dist/cli/index.js');
const MARKETPLACE = join(REPO_ROOT, '.claude-plugin/marketplace.json');
const SKILL = join(REPO_ROOT, 'plugins/stackfold/skills/stackfold/SKILL.md');
const CLI_TIMEOUT = 30_000;

interface Skill {
  frontmatter: Map<string, string>;
  body: string;
}

/** Reads flat `key: value` frontmatter only; anything nested or multi-line is an error. */
function readSkill(path: string): Skill {
  const [, header, body] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(readFileSync(path, 'utf8')) ?? [];
  if (header === undefined || body === undefined) throw new Error(`${path}: no frontmatter`);

  const frontmatter = new Map<string, string>();
  for (const line of header.split(/\r?\n/)) {
    const [, key, value] = /^([\w-]+): (.+)$/.exec(line) ?? [];
    if (key === undefined || value === undefined) throw new Error(`${path}: not a flat "key: value" line: ${line}`);
    // In plain YAML, ": " makes the value invalid and " #" cuts it short.
    if (!/^["']/.test(value) && /: | #/.test(value)) throw new Error(`${path}: "${key}" needs quotes: ${value}`);
    frontmatter.set(key, value);
  }
  return { frontmatter, body };
}

/** The skill files of every plugin whose `source` is a path inside this repository. */
function marketplaceSkills(): string[] {
  const { plugins } = JSON.parse(readFileSync(MARKETPLACE, 'utf8')) as { plugins: { source: unknown }[] };
  const sources = plugins.map((plugin) => plugin.source).filter((source) => typeof source === 'string');
  expect(sources.length).toBeGreaterThan(0);

  return sources.flatMap((source) => {
    const skillsDir = join(REPO_ROOT, source, 'skills');
    expect(existsSync(skillsDir), `plugin source "${source}" has no skills directory`).toBe(true);
    const names = readdirSync(skillsDir);
    expect(names.length, skillsDir).toBeGreaterThan(0);
    return names.map((name) => join(skillsDir, name, 'SKILL.md'));
  });
}

/** Every `--option` in `text`, whole, so `--js` is never taken for `--json`. */
function optionsIn(text: string): string[] {
  return [...text.matchAll(/(?<![\w-])--[a-z][\w-]*/g)].map(([option]) => option);
}

/** The options a command's real `--help` declares. */
function help(command: string[]): Promise<Set<string>> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      process.execPath,
      [STACKFOLD_CLI, ...command, '--help'],
      { timeout: CLI_TIMEOUT, env: { ...process.env, NO_COLOR: '1' } },
      (error, stdout) => {
        if (error) return reject(error);
        // An unknown command prints the root help and exits 0, so the usage line is what proves it exists.
        const usage = ['Usage: stackfold', ...command, '['].join(' ');
        if (!stdout.startsWith(usage)) return reject(new Error(`the CLI has no command "${command.join(' ')}"`));
        // Only the option column counts: descriptions may mention other options.
        const declared = stdout.split(/\r?\n/).flatMap((line) => /^ {2}(?:-\w, )?(--[\w-]+)/.exec(line)?.[1] ?? []);
        resolvePromise(new Set(declared));
      }
    );
  });
}

describe('agent skill packaging', () => {
  it('every marketplace plugin contains valid skills', () => {
    for (const path of marketplaceSkills()) {
      const { frontmatter } = readSkill(path);
      expect(frontmatter.get('name')).toBe(basename(dirname(path)));
      expect(frontmatter.get('description')?.length).toBeGreaterThan(0);
      expect(frontmatter.get('description')?.length).toBeLessThanOrEqual(1024);
      expect((frontmatter.get('compatibility') ?? '').length).toBeLessThanOrEqual(500);
      expect([...frontmatter.keys()]).not.toContain('allowed-tools');
    }
  });

  it('the marketplace offers the stackfold skill and pins no version', () => {
    const keys: string[] = [];
    JSON.parse(readFileSync(MARKETPLACE, 'utf8'), (key, value: unknown) => {
      keys.push(key);
      return value;
    });
    expect(keys).not.toContain('version');
    expect(marketplaceSkills()).toContain(SKILL);
  });
});

describe('agent skill against the real built CLI', () => {
  it(
    'every subcommand and option it mentions exists',
    async () => {
      const { body } = readSkill(SKILL);
      // Code only: fenced blocks and inline spans. Prose such as "the stackfold CLI" is not a command.
      const snippets = [...body.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g)].map(
        ([, block, span]) => block ?? span ?? ''
      );
      const lines = snippets.flatMap((snippet) => snippet.split(/\r?\n/));

      const known = await help([]);
      const mentioned: { where: string; option: string; declared: Set<string> }[] = [];
      let commands = 0;
      for (const line of lines) {
        const [, command, rest] = /\bstackfold(?:@[\w.-]+)? ([a-z][\w-]*)(.*)$/.exec(line) ?? [];
        if (command === undefined || rest === undefined) continue;
        commands += 1;
        const declared = await help([command]);
        for (const option of declared) known.add(option);
        for (const option of optionsIn(rest)) mentioned.push({ where: line, option, declared });
      }
      // An option named away from a full command line has to belong to some command the skill uses.
      for (const option of optionsIn(body)) mentioned.push({ where: 'the skill body', option, declared: known });

      expect(commands).toBeGreaterThan(0);
      expect(mentioned.length).toBeGreaterThan(0);
      const missing = mentioned.filter(({ option, declared }) => !declared.has(option));
      expect(missing.map(({ where, option }) => `${option} in: ${where}`)).toEqual([]);
    },
    120_000
  );
});
