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
const options = candidates ? { candidates } : {};
const describeModule = (m) => ({ defineScaffold: typeof m.default?.defineScaffold === 'function' ? 'function' : m.default?.defineScaffold });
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

async function loadInChild(insideUrl: string, options: { candidates?: string[]; outsideUrl?: string } = {}): Promise<ChildReport> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', CHILD_SCRIPT, insideUrl, JSON.stringify(options.candidates ?? null), ...(options.outsideUrl ? [options.outsideUrl] : [])],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  );
  const line = stdout.split('\n').find((l) => l.startsWith('REPORT:'));
  if (line === undefined) throw new Error(`child produced no report:\n${stdout}`);
  return JSON.parse(line.slice('REPORT:'.length)) as ChildReport;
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

describe('withAuthoringFallback (real node child process)', () => {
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
