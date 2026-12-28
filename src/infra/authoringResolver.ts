/**
 * HALL-017 — resolves the bare specifiers `stackfold/authoring` and
 * `stackfold/fragments` against the running CLI when the plugin's own
 * directory cannot resolve them.
 *
 * Why: a scaffold author's `scaffold.ts` (loaded by `scaffold synth`) and the
 * `scaffold.js` that `synth` emits (loaded by `plugin register` and by every
 * later CLI start) both import `stackfold/authoring`, and `stackfold/fragments`
 * if they use the official fragments, by their package specifiers. Node
 * resolves those from the importing file's own directory, so
 * with a global (or `npx`) install, where no `node_modules/stackfold` is
 * reachable from the plugin, it fails with `Cannot find package 'stackfold'`.
 *
 * Contract:
 *   - Normal resolution always goes first: a plugin that can reach its own
 *     copy of `stackfold` (local dependency, ancestor `node_modules`) keeps
 *     using it, and may pin another version.
 *   - The fallback acts only for those two exact specifiers
 *     and only when normal resolution fails with `ERR_MODULE_NOT_FOUND` or
 *     `ERR_PACKAGE_PATH_NOT_EXPORTED`. Any other missing package fails with
 *     Node's own error. Each specifier is resolved on its own, so a local copy
 *     too old to export `./fragments` still provides `./authoring`.
 *   - The target is the `authoring/index` (or `authoring/fragments/index`)
 *     module of the running package (`dist/authoring/index.js`, or `index.ts`
 *     when running from `src/` under tsx), derived from `import.meta.url`, never
 *     from `process.cwd()`. If it does not exist the error says so.
 *   - Nothing is written anywhere; the fallback is silent (no stderr line).
 *
 * Scope: `withAuthoringFallback(fn)` installs the hook only for the duration
 * of `fn` (`module.registerHooks`, Node >= 22.15, deregistered afterwards),
 * so `list`/`info`/`init` never load or pay for it. `engines` is `>=22`, so
 * on older 22.x, where `registerHooks` does not exist, it falls back to
 * `module.register` with an inline hooks module: that registration cannot be
 * removed, so it is made once per process and stays inert for every
 * specifier except those two.
 *
 * The hooks compose with `tsx`'s own (`tsImport` in `scaffold synth`): ours
 * delegate to `nextResolve` first and only handle its failure.
 *
 * Security (`.claude/knowledge/nodejs/security.md`): this does not widen what
 * `synth`/`register` already execute. The code that runs is the stackfold
 * package already running; the plugin code is the same trusted author code
 * those commands already import.
 */
import { existsSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';

export const AUTHORING_SPECIFIER = 'stackfold/authoring';
export const FRAGMENTS_SPECIFIER = 'stackfold/fragments';

const FALLBACK_ERROR_CODES: readonly string[] = ['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'];

/** What one specifier falls back to: `module` names it in the error, `candidates` are the file URLs to try, in order. */
interface FallbackTarget {
  specifier: string;
  module: string;
  candidates: readonly string[];
}

/** A module of this package, relative to this file: `.js` in `dist/` when built, `.ts` in `src/` when run through tsx. */
function ownModule(relativePath: string): readonly string[] {
  return ['js', 'ts'].map((extension) => new URL(`${relativePath}.${extension}`, import.meta.url).href);
}

const DEFAULT_CANDIDATES = ownModule('../authoring/index');
const DEFAULT_FRAGMENTS_CANDIDATES = ownModule('../authoring/fragments/index');

export interface AuthoringFallbackOptions {
  /** File URLs to try, in order, for `stackfold/authoring`. Defaults to the running package's own `authoring/index`. */
  candidates?: readonly string[];
  /** Same, for `stackfold/fragments`. Defaults to the running package's own `authoring/fragments/index`. */
  fragmentsCandidates?: readonly string[];
}

function authoringTarget(candidates: readonly string[]): FallbackTarget {
  return { specifier: AUTHORING_SPECIFIER, module: 'authoring', candidates };
}

function fallbackTargets(options: AuthoringFallbackOptions): readonly FallbackTarget[] {
  return [
    authoringTarget(options.candidates ?? DEFAULT_CANDIDATES),
    { specifier: FRAGMENTS_SPECIFIER, module: 'fragments', candidates: options.fragmentsCandidates ?? DEFAULT_FRAGMENTS_CANDIDATES },
  ];
}

function pickTarget({ specifier, module, candidates }: FallbackTarget): string {
  const found = candidates.find((url) => existsSync(fileURLToPath(url)));
  if (found === undefined) {
    throw new Error(
      `cannot resolve "${specifier}" from the plugin directory, and the running stackfold has no ` +
        `${module} module to fall back to (looked for: ${candidates.join(', ')}). Reinstall stackfold.`
    );
  }
  return found;
}

/** Returns the first existing candidate URL for `stackfold/authoring`, or throws a clear error naming what was looked for. */
export function pickAuthoringTarget(candidates: readonly string[] = DEFAULT_CANDIDATES): string {
  return pickTarget(authoringTarget(candidates));
}

function isFallbackError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && FALLBACK_ERROR_CODES.includes(code);
}

interface ResolveResult {
  url: string;
  shortCircuit?: boolean;
}

type SyncResolveHook = (specifier: string, context: unknown, nextResolve: (s: string, c?: unknown) => ResolveResult) => ResolveResult;

interface SyncHooksApi {
  registerHooks(hooks: { resolve: SyncResolveHook }): { deregister(): void };
}

function hasRegisterHooks(api: unknown): api is SyncHooksApi {
  return typeof (api as { registerHooks?: unknown }).registerHooks === 'function';
}

function createSyncResolveHook(targets: readonly FallbackTarget[]): SyncResolveHook {
  return (specifier, context, nextResolve) => {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const target = targets.find((candidate) => candidate.specifier === specifier);
      if (target === undefined || !isFallbackError(err)) throw err;
      return { url: pickTarget(target), shortCircuit: true };
    }
  };
}

/**
 * Hooks module for the `module.register` path (older 22.x), as an inline
 * `data:` module so no extra file ships. Mirrors `createSyncResolveHook` and
 * `pickTarget`; `data` carries the targets because a hooks module runs
 * off-thread.
 */
const ASYNC_HOOKS_SOURCE = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
let targets = [];
export function initialize(data) { targets = data.targets; }
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    const code = err && err.code;
    const target = targets.find((candidate) => candidate.specifier === specifier);
    if (target === undefined || !${JSON.stringify(FALLBACK_ERROR_CODES)}.includes(code)) throw err;
    const found = target.candidates.find((url) => existsSync(fileURLToPath(url)));
    if (found === undefined) {
      throw new Error('cannot resolve "' + specifier + '" from the plugin directory, and the running stackfold has no ' + target.module + ' module to fall back to (looked for: ' + target.candidates.join(', ') + '). Reinstall stackfold.');
    }
    return { url: found, shortCircuit: true };
  }
}
`;

let asyncHooksRegistered = false;

function registerAsyncHooksOnce(targets: readonly FallbackTarget[]): void {
  if (asyncHooksRegistered) return;
  asyncHooksRegistered = true;
  nodeModule.register(`data:text/javascript,${encodeURIComponent(ASYNC_HOOKS_SOURCE)}`, {
    parentURL: import.meta.url,
    data: { targets },
  });
}

/**
 * Runs `fn` (which must start its `import()`/`tsImport()` synchronously or
 * from within) with the `stackfold/authoring` and `stackfold/fragments`
 * fallback installed, and returns `fn`'s result. Errors from `fn` are
 * rethrown untouched.
 */
export async function withAuthoringFallback<T>(fn: () => Promise<T>, options: AuthoringFallbackOptions = {}): Promise<T> {
  const targets = fallbackTargets(options);

  if (!hasRegisterHooks(nodeModule)) {
    registerAsyncHooksOnce(targets);
    return fn();
  }

  const handle = nodeModule.registerHooks({ resolve: createSyncResolveHook(targets) });
  try {
    return await fn();
  } finally {
    handle.deregister();
  }
}
