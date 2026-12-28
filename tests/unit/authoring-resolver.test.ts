import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pickAuthoringTarget, withAuthoringFallback } from '../../src/infra/authoringResolver.js';

// Real adapter, no doubles (`.claude/project/testing.md`). The module hooks
// under test are Node's own resolver hooks, and a literal `import()` inside a
// vitest worker is resolved by vite's runner, never by Node, so the loading
// cases run in a real child `node` process (through `tsx`, as `npm run dev`
// does) against a real directory tree under the OS temp dir (no
// `node_modules` in any ancestor).

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const RESOLVER_URL = pathToFileURL(join(REPO_ROOT, 'src/infra/authoringResolver.ts')).href;
const hasRegisterHooks = typeof (nodeModule as { registerHooks?: unknown }).registerHooks === 'function';

/** Runs in the child: loads `argv[1]` inside the fallback (candidates from `argv[2]`), then `argv[3]` outside it if given. */
const CHILD_SCRIPT = `
import { withAuthoringFallback } from ${JSON.stringify(RESOLVER_URL)};
const [insideUrl, candidatesJson, outsideUrl] = process.argv.slice(1);
const candidates = JSON.parse(candidatesJson);
const options = Array.isArray(candidates) ? { candidates } : candidates ?? {};
const typeOrValue = (v) => (typeof v === 'function' ? 'function' : v);
const describeModule = (m) => ({ defineScaffold: typeOrValue(m.default?.defineScaffold), licenseFragment: typeOrValue(m.default?.licenseFragment) });
const report = { };
try {
  report.inside = describeModule(await withAuthoringFallback(() => import(insideUrl), options));
} catch (err) {
  report.insideError = String(err && err.message);
}
if (outsideUrl) {
  try { await import(outsideUrl); report.outside = 'loaded'; } catch (err) { report.outsideError = String(err && err.message); }
}
console.log('REPORT:' + JSON.stringify(report));
`;

interface ChildReport {
  inside?: { defineScaffold: unknown };
  insideError?: string;
  outside?: string;
  outsideError?: string;
}

/** The child reads an array as `candidates` and an object as the whole options argument. */
function candidatesArgument({ candidates, fragmentsCandidates }: { candidates?: string[]; fragmentsCandidates?: string[] }): string {
  return JSON.stringify(fragmentsCandidates ? { fragmentsCandidates } : (candidates ?? null));
}

async function loadInChild(insideUrl: string, options: { candidates?: string[]; fragmentsCandidates?: string[]; outsideUrl?: string } = {}): Promise<ChildReport> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', CHILD_SCRIPT, insideUrl, candidatesArgument(options), ...(options.outsideUrl ? [options.outsideUrl] : [])],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  );
  const line = stdout.split('\n').find((l) => l.startsWith('REPORT:'));
  if (line === undefined) throw new Error(`child produced no report:\n${stdout}`);
  return JSON.parse(line.slice('REPORT:'.length)) as ChildReport;
}

/**
 * Same as CHILD_SCRIPT, but first neutralizes `module.registerHooks` (so `withAuthoringFallback` takes its
 * `module.register` branch, the only one Node 22.0-22.14 has) and only then imports the resolver. The resolver is
 * imported dynamically because a static import would be hoisted above the neutralization. `report.registerHooks`
 * is what the resolver's own namespace import sees: if it is not 'undefined', the case proves nothing.
 */
const CHILD_SCRIPT_NO_REGISTER_HOOKS = `
import { createRequire } from 'node:module';
import * as nodeModule from 'node:module';
import { syncBuiltinESMExports } from 'node:module';
const cjsModule = createRequire(import.meta.url)('node:module');
cjsModule.registerHooks = undefined;
syncBuiltinESMExports();
const { withAuthoringFallback } = await import(${JSON.stringify(RESOLVER_URL)});
const [insideUrl, candidatesJson] = process.argv.slice(1);
const candidates = JSON.parse(candidatesJson);
const options = Array.isArray(candidates) ? { candidates } : candidates ?? {};
const typeOrValue = (v) => (typeof v === 'function' ? 'function' : v);
const describeModule = (m) => ({ defineScaffold: typeOrValue(m.default?.defineScaffold), licenseFragment: typeOrValue(m.default?.licenseFragment) });
const report = { registerHooks: typeof nodeModule.registerHooks };
try {
  report.inside = describeModule(await withAuthoringFallback(() => import(insideUrl), options));
} catch (err) {
  report.insideError = String(err && err.message);
}
console.log('REPORT:' + JSON.stringify(report));
`;

interface NoRegisterHooksReport extends ChildReport {
  registerHooks?: string;
}

/** Fresh child per call: the `module.register` registration is once per process and cannot be undone. */
async function loadInChildWithoutRegisterHooks(insideUrl: string, options: { candidates?: string[]; fragmentsCandidates?: string[] } = {}): Promise<NoRegisterHooksReport> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', CHILD_SCRIPT_NO_REGISTER_HOOKS, insideUrl, candidatesArgument(options)],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  );
  const line = stdout.split('\n').find((l) => l.startsWith('REPORT:'));
  if (line === undefined) throw new Error(`child produced no report:\n${stdout}`);
  return JSON.parse(line.slice('REPORT:'.length)) as NoRegisterHooksReport;
}

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'stackfold-authoring-resolver-')));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Writes `<root>/<name>/plugin.mjs` with `source` and returns its file URL. */
async function writePluginModule(name: string, source: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}\n', 'utf8');
  await writeFile(join(dir, 'plugin.mjs'), source, 'utf8');
  return pathToFileURL(join(dir, 'plugin.mjs')).href;
}

const AUTHORING_IMPORT = "import * as authoring from 'stackfold/authoring';\nexport default authoring;\n";

describe('withAuthoringFallback (real node child process)', { timeout: 30_000 }, () => {
  it('resolves "stackfold/authoring" to the running package when the plugin directory cannot', async () => {
    const url = await writePluginModule('no-deps', AUTHORING_IMPORT);

    const report = await loadInChild(url);

    expect(report.insideError).toBeUndefined();
    expect(report.inside).toEqual({ defineScaffold: 'function' });
  });

  it('lets a local copy of stackfold win over the fallback (the fallback only acts when normal resolution fails)', async () => {
    const url = await writePluginModule('local-copy', AUTHORING_IMPORT);
    const localPackage = join(root, 'local-copy', 'node_modules', 'stackfold');
    await mkdir(localPackage, { recursive: true });
    await writeFile(
      join(localPackage, 'package.json'),
      JSON.stringify({ name: 'stackfold', version: '0.0.0', type: 'module', exports: { './authoring': './authoring.js' } }),
      'utf8'
    );
    await writeFile(join(localPackage, 'authoring.js'), "export const defineScaffold = 'local-copy';\n", 'utf8');

    const report = await loadInChild(url);

    expect(report.insideError).toBeUndefined();
    expect(report.inside).toEqual({ defineScaffold: 'local-copy' });
  });

  it('does not rescue any other missing package', async () => {
    const url = await writePluginModule('other-missing', "import 'stackfold-nonexistent-package-xyz';\n");

    const report = await loadInChild(url);

    expect(report.inside).toBeUndefined();
    expect(report.insideError).toMatch(/stackfold-nonexistent-package-xyz/);
  });

  it('fails with a clear error when the running package has no authoring module to fall back to', async () => {
    const url = await writePluginModule('broken-install', AUTHORING_IMPORT);
    const missing = pathToFileURL(join(root, 'does-not-exist', 'index.js')).href;

    const report = await loadInChild(url, { candidates: [missing] });

    expect(report.inside).toBeUndefined();
    expect(report.insideError).toMatch(/running stackfold has no authoring module/);
    expect(report.insideError).toContain('does-not-exist');
  });

  it.runIf(hasRegisterHooks)('is scoped to the load: an import made after it returns fails as before', async () => {
    const inside = await writePluginModule('scoped-inside', AUTHORING_IMPORT);
    const outside = await writePluginModule('scoped-outside', AUTHORING_IMPORT);

    const report = await loadInChild(inside, { outsideUrl: outside });

    expect(report.inside).toEqual({ defineScaffold: 'function' });
    expect(report.outside).toBeUndefined();
    expect(report.outsideError).toMatch(/Cannot find package 'stackfold'/);
  });
});

// Characterization of the `module.register` branch (Node 22.0-22.14 has no `registerHooks`; CI never runs it for
// real). Each case runs in its own child because that branch registers once per process and cannot be undone
// (it also pins the `candidates` of the first call for the rest of the process, harmless in production where they
// are constants). This simulates the missing API; it does not prove a real Node 22.0-22.14.
describe('withAuthoringFallback — module.register branch (child process, registerHooks neutralized)', { timeout: 30_000 }, () => {
  it('resolves "stackfold/authoring" to the running package when the plugin directory cannot', async () => {
    const url = await writePluginModule('reg-no-deps', AUTHORING_IMPORT);

    const report = await loadInChildWithoutRegisterHooks(url);

    expect(report.registerHooks).toBe('undefined');
    expect(report.insideError).toBeUndefined();
    expect(report.inside).toEqual({ defineScaffold: 'function' });
  });

  it('lets a local copy of stackfold win over the fallback', async () => {
    const url = await writePluginModule('reg-local-copy', AUTHORING_IMPORT);
    const localPackage = join(root, 'reg-local-copy', 'node_modules', 'stackfold');
    await mkdir(localPackage, { recursive: true });
    await writeFile(
      join(localPackage, 'package.json'),
      JSON.stringify({ name: 'stackfold', version: '0.0.0', type: 'module', exports: { './authoring': './authoring.js' } }),
      'utf8'
    );
    await writeFile(join(localPackage, 'authoring.js'), "export const defineScaffold = 'local-copy';\n", 'utf8');

    const report = await loadInChildWithoutRegisterHooks(url);

    expect(report.registerHooks).toBe('undefined');
    expect(report.insideError).toBeUndefined();
    expect(report.inside).toEqual({ defineScaffold: 'local-copy' });
  });

  it('does not rescue any other missing package, also after the hook is registered', async () => {
    const url = await writePluginModule('reg-other-missing', "import 'stackfold-nonexistent-package-xyz';\n");

    const report = await loadInChildWithoutRegisterHooks(url);

    expect(report.registerHooks).toBe('undefined');
    expect(report.inside).toBeUndefined();
    expect(report.insideError).toMatch(/stackfold-nonexistent-package-xyz/);
  });

  it('fails with a clear error when the running package has no authoring module to fall back to', async () => {
    const url = await writePluginModule('reg-broken-install', AUTHORING_IMPORT);
    const missing = pathToFileURL(join(root, 'does-not-exist', 'index.js')).href;

    const report = await loadInChildWithoutRegisterHooks(url, { candidates: [missing] });

    expect(report.registerHooks).toBe('undefined');
    expect(report.inside).toBeUndefined();
    expect(report.insideError).toMatch(/running stackfold has no authoring module/);
    expect(report.insideError).toContain('does-not-exist');
  });
});

const FRAGMENTS_IMPORT = "import * as fragments from 'stackfold/fragments';\nexport default fragments;\n";
const BOTH_IMPORTS =
  "import { defineScaffold } from 'stackfold/authoring';\nimport { licenseFragment } from 'stackfold/fragments';\nexport default { defineScaffold, licenseFragment };\n";

/** Installs a `stackfold` package beside the plugin `name`, exporting only `subpaths` (values are the module sources). */
async function writeLocalStackfold(name: string, subpaths: Record<string, string>): Promise<void> {
  const localPackage = join(root, name, 'node_modules', 'stackfold');
  await mkdir(localPackage, { recursive: true });
  const exports = Object.fromEntries(Object.keys(subpaths).map((subpath) => [`./${subpath}`, `./${subpath}.js`]));
  await writeFile(join(localPackage, 'package.json'), JSON.stringify({ name: 'stackfold', version: '0.0.0', type: 'module', exports }), 'utf8');
  for (const [subpath, source] of Object.entries(subpaths)) {
    await writeFile(join(localPackage, `${subpath}.js`), source, 'utf8');
  }
}

describe.each([
  { variant: 'registerHooks', available: hasRegisterHooks, load: loadInChild, slug: 'sync' },
  { variant: 'module.register', available: true, load: loadInChildWithoutRegisterHooks, slug: 'async' },
])('withAuthoringFallback: "stackfold/fragments" ($variant branch, real node child process)', { timeout: 30_000 }, ({ available, load, slug, variant }) => {
  /** The `module.register` cases prove nothing unless `registerHooks` really is gone in the child. */
  function expectVariant(report: NoRegisterHooksReport): void {
    if (variant === 'module.register') expect(report.registerHooks).toBe('undefined');
  }

  it.runIf(available)('resolves to the running package when the plugin directory cannot', async () => {
    const report = await load(await writePluginModule(`${slug}-fragments`, FRAGMENTS_IMPORT));

    expectVariant(report);
    expect(report.insideError).toBeUndefined();
    expect(report.inside).toEqual({ licenseFragment: 'function' });
  });

  it.runIf(available)('resolves together with "stackfold/authoring", each to its own module', async () => {
    const report = await load(await writePluginModule(`${slug}-both`, BOTH_IMPORTS));

    expectVariant(report);
    expect(report.insideError).toBeUndefined();
    expect(report.inside).toEqual({ defineScaffold: 'function', licenseFragment: 'function' });
  });

  it.runIf(available)('lets a local copy of stackfold win over the fallback', async () => {
    const url = await writePluginModule(`${slug}-local`, FRAGMENTS_IMPORT);
    await writeLocalStackfold(`${slug}-local`, { fragments: "export const licenseFragment = 'local-copy';\n" });

    const report = await load(url);

    expectVariant(report);
    expect(report.inside).toEqual({ licenseFragment: 'local-copy' });
  });

  it.runIf(available)('covers a local copy too old to export "./fragments", without replacing its "./authoring"', async () => {
    const url = await writePluginModule(`${slug}-old-local`, BOTH_IMPORTS);
    await writeLocalStackfold(`${slug}-old-local`, { authoring: "export const defineScaffold = 'local-copy';\n" });

    const report = await load(url);

    expectVariant(report);
    expect(report.insideError).toBeUndefined();
    expect(report.inside).toEqual({ defineScaffold: 'local-copy', licenseFragment: 'function' });
  });

  it.runIf(available)('does not rescue any other subpath of stackfold', async () => {
    const report = await load(await writePluginModule(`${slug}-other-subpath`, "import 'stackfold/core';\n"));

    expectVariant(report);
    expect(report.inside).toBeUndefined();
    expect(report.insideError).toMatch(/Cannot find package 'stackfold'/);
  });

  it.runIf(available)('fails with a clear error when the running package has no fragments module', async () => {
    const url = await writePluginModule(`${slug}-broken`, FRAGMENTS_IMPORT);
    const missing = pathToFileURL(join(root, 'does-not-exist', 'index.js')).href;

    const report = await load(url, { fragmentsCandidates: [missing] });

    expectVariant(report);
    expect(report.inside).toBeUndefined();
    expect(report.insideError).toMatch(/cannot resolve "stackfold\/fragments".*running stackfold has no fragments module/);
    expect(report.insideError).toContain('does-not-exist');
  });
});

describe('withAuthoringFallback (in-process)', () => {
  it('returns the value of the wrapped function and rethrows its errors untouched', async () => {
    await expect(withAuthoringFallback(async () => 42)).resolves.toBe(42);
    await expect(
      withAuthoringFallback(async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
  });
});

describe('pickAuthoringTarget', () => {
  it('returns the file URL of an existing authoring entry point of the running package', () => {
    expect(pickAuthoringTarget()).toMatch(/^file:\/\/.*\/authoring\/index\.(js|ts)$/);
  });

  it('throws a clear error naming what it looked for when no candidate exists', () => {
    const missing = pathToFileURL(join(root, 'nope', 'index.js')).href;

    expect(() => pickAuthoringTarget([missing])).toThrow(/looked for.*nope/s);
  });
});
