/**
 * HALL-017 — resolves the bare specifier `stackfold/authoring` against the
 * running CLI when the plugin's own directory cannot resolve it.
 *
 * Why: a scaffold author's `scaffold.ts` (loaded by `scaffold synth`) and the
 * `scaffold.js` that `synth` emits (loaded by `plugin register` and by every
 * later CLI start) both import `stackfold/authoring` by its package
 * specifier. Node resolves that from the importing file's own directory, so
 * with a global (or `npx`) install, where no `node_modules/stackfold` is
 * reachable from the plugin, it fails with `Cannot find package 'stackfold'`.
 *
 * Contract:
 *   - Normal resolution always goes first: a plugin that can reach its own
 *     copy of `stackfold` (local dependency, ancestor `node_modules`) keeps
 *     using it, and may pin another version.
 *   - The fallback acts only for the exact specifier `stackfold/authoring`
 *     and only when normal resolution fails with `ERR_MODULE_NOT_FOUND` or
 *     `ERR_PACKAGE_PATH_NOT_EXPORTED`. Any other missing package fails with
 *     Node's own error.
 *   - The target is the `authoring/index` module that sits beside this file
 *     in the running package (`dist/authoring/index.js`, or `index.ts` when
 *     running from `src/` under tsx), derived from `import.meta.url`, never
 *     from `process.cwd()`. If it does not exist the error says so.
 *   - Nothing is written anywhere; the fallback is silent (no stderr line).
 *
 * Scope: `withAuthoringFallback(fn)` installs the hook only for the duration
 * of `fn` (`module.registerHooks`, Node >= 22.15, deregistered afterwards),
 * so `list`/`info`/`init` never load or pay for it. `engines` is `>=22`, so
 * on older 22.x, where `registerHooks` does not exist, it falls back to
 * `module.register` with an inline hooks module: that registration cannot be
 * removed, so it is made once per process and stays inert for every
 * specifier except `stackfold/authoring`.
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

const FALLBACK_ERROR_CODES: readonly string[] = ['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'];

/** `authoring/index` beside this module: `dist/` when built, `src/` when run through tsx. */
const DEFAULT_CANDIDATES: readonly string[] = ['../authoring/index.js', '../authoring/index.ts'].map(
  (relative) => new URL(relative, import.meta.url).href
);

export interface AuthoringFallbackOptions {
  /** File URLs to try, in order. Defaults to the running package's own `authoring/index`. */
  candidates?: readonly string[];
}

/** Returns the first existing candidate URL, or throws a clear error naming what was looked for. */
export function pickAuthoringTarget(candidates: readonly string[] = DEFAULT_CANDIDATES): string {
  const found = candidates.find((url) => existsSync(fileURLToPath(url)));
  if (found === undefined) {
    throw new Error(
      `cannot resolve "${AUTHORING_SPECIFIER}" from the plugin directory, and the running stackfold has no ` +
        `authoring module to fall back to (looked for: ${candidates.join(', ')}). Reinstall stackfold.`
    );
  }
  return found;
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

function createSyncResolveHook(candidates: readonly string[]): SyncResolveHook {
  return (specifier, context, nextResolve) => {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier !== AUTHORING_SPECIFIER || !isFallbackError(err)) throw err;
      return { url: pickAuthoringTarget(candidates), shortCircuit: true };
    }
  };
}

/**
 * Hooks module for the `module.register` path (older 22.x), as an inline
 * `data:` module so no extra file ships. Mirrors `createSyncResolveHook`;
 * `data` carries the candidate list because a hooks module runs off-thread.
 */
const ASYNC_HOOKS_SOURCE = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
let candidates = [];
export function initialize(data) { candidates = data.candidates; }
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    const code = err && err.code;
    if (specifier !== ${JSON.stringify(AUTHORING_SPECIFIER)} || !${JSON.stringify(FALLBACK_ERROR_CODES)}.includes(code)) throw err;
    const found = candidates.find((url) => existsSync(fileURLToPath(url)));
    if (found === undefined) {
      throw new Error('cannot resolve "stackfold/authoring" from the plugin directory, and the running stackfold has no authoring module to fall back to (looked for: ' + candidates.join(', ') + '). Reinstall stackfold.');
    }
    return { url: found, shortCircuit: true };
  }
}
`;

let asyncHooksRegistered = false;

function registerAsyncHooksOnce(candidates: readonly string[]): void {
  if (asyncHooksRegistered) return;
  asyncHooksRegistered = true;
  nodeModule.register(`data:text/javascript,${encodeURIComponent(ASYNC_HOOKS_SOURCE)}`, {
    parentURL: import.meta.url,
    data: { candidates },
  });
}

/**
 * Runs `fn` (which must start its `import()`/`tsImport()` synchronously or
 * from within) with the `stackfold/authoring` fallback installed, and returns
 * `fn`'s result. Errors from `fn` are rethrown untouched.
 */
export async function withAuthoringFallback<T>(fn: () => Promise<T>, options: AuthoringFallbackOptions = {}): Promise<T> {
  const candidates = options.candidates ?? DEFAULT_CANDIDATES;

  if (!hasRegisterHooks(nodeModule)) {
    registerAsyncHooksOnce(candidates);
    return fn();
  }

  const handle = nodeModule.registerHooks({ resolve: createSyncResolveHook(candidates) });
  try {
    return await fn();
  } finally {
    handle.deregister();
  }
}
