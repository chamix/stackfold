import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { NodeFileWriter } from '../../src/infra/fs.js';
import type { Answers } from '../../src/core/types.js';
import { ANSWERS as BASE_ANSWERS, execNpm, fileContent, generate, runTsc } from '../helpers/electronStackfold.js';

/**
 * The e2e harness and CI workflows that every generated project includes, and
 * an opt-in launch of the real app. The rest of the generated project is
 * covered by the two electron-stackfold-generation unit test files.
 */

function answersFor(flags: { includeSettings?: boolean; includeSkins?: boolean; includeAboutHelp?: boolean }): Answers {
  return { ...BASE_ANSWERS, ...flags };
}

async function filePaths(answers: Answers): Promise<string[]> {
  return (await generate(answers)).files.map((f) => f.path);
}

const ALL_COMBINATIONS = [false, true].flatMap((includeSettings) =>
  [false, true].flatMap((includeSkins) =>
    [false, true].map((includeAboutHelp) => ({ includeSettings, includeSkins, includeAboutHelp }))
  )
);

/** The 7 e2e and CI files, in their declared emission order. */
const E2E_AND_CI_PATHS = [
  'playwright.config.ts',
  'tests/e2e/support/fixtures.ts',
  'tests/e2e/support/pollUntilStable.ts',
  'tests/unit/pollUntilStable.test.ts',
  'tests/e2e/smoke.spec.ts',
  '.github/workflows/ci.yml',
  '.github/workflows/release.yml',
];

describe('electron-stackfold plugin — e2e and CI file set', () => {
  it.each(ALL_COMBINATIONS)('all 7 e2e and CI files are unconditional, for %j', async (flags) => {
    const paths = await filePaths(answersFor(flags));
    for (const p of E2E_AND_CI_PATHS) expect(paths).toContain(p);
  });

  it('the e2e and CI files are emitted at the end of the file set, in their declared order', async () => {
    const paths = await filePaths(BASE_ANSWERS);
    const tail = paths.slice(paths.length - E2E_AND_CI_PATHS.length);
    expect(tail).toEqual(E2E_AND_CI_PATHS);
  });
});

describe('electron-stackfold plugin — playwright.config.ts', () => {
  it('sets testDir, testMatch and the Windows worker-count mitigation', async () => {
    const src = await fileContent(BASE_ANSWERS, 'playwright.config.ts');
    expect(src).toContain("import { defineConfig } from '@playwright/test';");
    expect(src).toContain("testDir: './tests/e2e'");
    expect(src).toContain("testMatch: '**/*.spec.ts'");
    expect(src).toContain('workers: 2');
  });
});

describe('electron-stackfold plugin — tests/e2e/support/fixtures.ts', () => {
  it('passes --user-data-dir explicitly (electron.launch never forwards a userDataDir option)', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/support/fixtures.ts');
    expect(src).toContain('--user-data-dir=${userDataDir}');
    expect(src).toContain('args: [');
    expect(src).toContain("'.'");
  });

  it('strips ELECTRON_RUN_AS_NODE from the launched env', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/support/fixtures.ts');
    expect(src).toContain("key !== 'ELECTRON_RUN_AS_NODE'");
  });

  it('fails early with a clear message when dist/main/index.js is missing', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/support/fixtures.ts');
    expect(src).toContain('dist/main/index.js');
    expect(src).toMatch(/run `npm run build` first/);
  });

  it('always closes the Electron app and removes the temp user-data dir', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/support/fixtures.ts');
    expect(src).toContain('app.close()');
    expect(src).toContain('rmSync(');
  });

  it('waits for domcontentloaded rather than a fixed sleep', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/support/fixtures.ts');
    expect(src).toContain("waitForLoadState('domcontentloaded')");
    expect(src).not.toMatch(/setTimeout|sleep\(/);
  });

  it('REPO_ROOT is derived via __dirname, not the generated package.json\'s "type" field (CJS transform)', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/support/fixtures.ts');
    expect(src).toContain("join(__dirname, '../../..')");
  });
});

describe('electron-stackfold plugin — tests/e2e/support/pollUntilStable.ts (pure leaf, not dead code)', () => {
  it('polls by consecutive-match count against a deadline, not a fixed sleep count', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/support/pollUntilStable.ts');
    expect(src).toContain('export async function pollUntilStable');
    expect(src).toContain('stableCount');
    expect(src).toContain('timeoutMs');
    expect(src).toContain('Object.is(');
  });
});

describe('electron-stackfold plugin — tests/e2e/smoke.spec.ts (launch check)', () => {
  it.each(ALL_COMBINATIONS)('expected bridge key list matches the selected flags, for %j', async (flags) => {
    const src = await fileContent(answersFor(flags), 'tests/e2e/smoke.spec.ts');
    const expectedKeys = [...(flags.includeSettings ? ['settings'] : []), ...(flags.includeSkins ? ['skins'] : [])].sort();
    expect(src).toContain(`const EXPECTED_BRIDGE_KEYS: string[] = ${JSON.stringify(expectedKeys)};`);
  });

  it('derives BRIDGE_GLOBAL from the resolved context, never a free-text answer', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/smoke.spec.ts');
    expect(src).toContain('const BRIDGE_GLOBAL = "myCoolAppApi";');
  });

  it('has exactly 4 tests: launch+render, isolation, bridge surface, menu installed', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/smoke.spec.ts');
    expect(src.match(/\btest\(/g)).toHaveLength(4);
    expect(src).toContain('renders the placeholder');
    expect(src).toContain('isolated from Node');
    expect(src).toContain('only the declared surface');
    expect(src).toContain('menu is installed');
  });

  it('checks typeof require/process/module are undefined, not merely absent-looking', async () => {
    const src = await fileContent(BASE_ANSWERS, 'tests/e2e/smoke.spec.ts');
    expect(src).toContain("hasRequire: typeof");
    expect(src).toContain("hasProcess: typeof");
    expect(src).toContain("hasModule: typeof");
    expect(src).toContain("toBe('undefined')");
  });
});

describe('electron-stackfold plugin — .github/workflows (least privilege, no secrets)', () => {
  it.each(['.github/workflows/ci.yml', '.github/workflows/release.yml'])(
    '%s declares contents:read permissions and never references a secret',
    async (path) => {
      const yml = await fileContent(BASE_ANSWERS, path);
      expect(yml).toContain('permissions:');
      expect(yml).toContain('contents: read');
      expect(yml).not.toContain('secrets.');
      expect(yml).not.toContain('GH_TOKEN');
    }
  );

  it.each(['.github/workflows/ci.yml', '.github/workflows/release.yml'])(
    '%s pins first-party actions to a major tag, not the stale v4',
    async (path) => {
      const yml = await fileContent(BASE_ANSWERS, path);
      for (const action of ['actions/checkout@v7', 'actions/setup-node@v7', 'actions/upload-artifact@v7']) {
        expect(yml).toContain(action);
      }
      expect(yml).not.toMatch(/actions\/(checkout|setup-node|upload-artifact)@v4\b/);
    }
  );

  it('ci.yml verifies every PR against main, on windows-latest, through typecheck/build/test/test:e2e', async () => {
    const yml = await fileContent(BASE_ANSWERS, '.github/workflows/ci.yml');
    expect(yml).toContain('pull_request:');
    expect(yml).toContain('branches: [main]');
    expect(yml).toContain('windows-latest');
    expect(yml).toContain('npm ci');
    expect(yml).toContain('cache: npm');
    expect(yml).toContain("node-version: 24");
    expect(yml).toContain('npm run typecheck');
    expect(yml).toContain('npm run build');
    expect(yml).toContain('npm test');
    expect(yml).toContain('npm run test:e2e');
    expect(yml).toContain('if: failure()');
    expect(yml).toContain('path: test-results/');
    expect(yml).toContain('if-no-files-found: ignore');
  });

  it('release.yml runs on a v*.*.* tag, packages without publishing, and uploads the installer as an artifact', async () => {
    const yml = await fileContent(BASE_ANSWERS, '.github/workflows/release.yml');
    expect(yml).toContain("tags: ['v*.*.*']");
    expect(yml).toContain('electron-builder --win --publish never');
    expect(yml).toContain('path: release/*.exe');
    expect(yml).toContain('if-no-files-found: error');
  });
});

describe('electron-stackfold plugin — package.json / .gitignore / README (e2e and CI additions)', () => {
  it('adds the @playwright/test devDependency and the test:e2e script', async () => {
    const pkg = JSON.parse(await fileContent(BASE_ANSWERS, 'package.json'));
    expect(pkg.devDependencies['@playwright/test']).toBe('^1.64.0');
    expect(pkg.scripts['test:e2e']).toBe('playwright test');
    expect(pkg.scripts.test).toBe('vitest run');
  });

  it('.gitignore adds release/, test-results/ and playwright-report/', async () => {
    const lines = (await fileContent(BASE_ANSWERS, '.gitignore')).split('\n');
    for (const entry of ['release/', 'test-results/', 'playwright-report/']) {
      expect(lines).toContain(entry);
    }
  });

  it('README documents test:e2e, package, the lockfile note and the publish-switch edits', async () => {
    const readme = await fileContent(BASE_ANSWERS, 'README.md');
    expect(readme).toContain('test:e2e');
    expect(readme).toContain('npm run package');
    expect(readme).toMatch(/package-lock\.json/);
    expect(readme).toContain('publish: null');
    expect(readme).toContain('--publish always');
    expect(readme).toContain('contents: write');
  });
});

describe('electron-stackfold plugin — branding leakage + hostile input (e2e and CI files)', () => {
  it('no stackfold/md-view string in any of the 7 e2e and CI files', async () => {
    for (const p of E2E_AND_CI_PATHS) {
      const text = (await fileContent(BASE_ANSWERS, p)).toLowerCase();
      expect(text).not.toContain('stackfold');
      expect(text).not.toContain('md-view');
    }
  });

  it('no free-text answer is ever interpolated into an e2e .ts file', async () => {
    const answers = {
      appName: "Evil'); require('child_process",
      description: 'DESC_MARKER',
      author: 'AUTHOR_MARKER',
    };
    for (const p of E2E_AND_CI_PATHS.filter((path) => path.endsWith('.ts'))) {
      const text = await fileContent(answers, p);
      expect(text).not.toContain('DESC_MARKER');
      expect(text).not.toContain('AUTHOR_MARKER');
      expect(text).not.toContain('child_process');
    }
  });
});

const requireFromHere = createRequire(import.meta.url);

async function typecheckCombination(flags: {
  includeSettings: boolean;
  includeSkins: boolean;
  includeAboutHelp: boolean;
}): Promise<{ code: number; output: string }> {
  const root = await mkdtemp(join(tmpdir(), 'stackfold-electron-stackfold-e2e-types-'));
  try {
    const projectDir = join(root, 'generated');
    const writer = new NodeFileWriter();
    await writer.ensureEmptyDir(projectDir);
    for (const file of (await generate(answersFor(flags))).files) {
      await writer.writeFile(join(projectDir, file.path), file.content);
    }

    const electronPkg = requireFromHere.resolve('electron/package.json');
    const nodeTypesPkg = createRequire(electronPkg).resolve('@types/node/package.json');
    const playwrightTestPkg = requireFromHere.resolve('@playwright/test/package.json');
    const vitestConfigTypes = join(dirname(requireFromHere.resolve('vitest/package.json')), 'config.d.ts');
    const needsZod = flags.includeSettings || flags.includeSkins;
    const zodPkg = needsZod ? requireFromHere.resolve('zod/package.json') : undefined;

    const posix = (p: string): string => p.split(sep).join('/');
    const config = join(root, 'tsconfig.typecheck.json');
    await writeFile(
      config,
      JSON.stringify({
        extends: posix(join(projectDir, 'tsconfig.typecheck.json')),
        compilerOptions: {
          typeRoots: [posix(dirname(dirname(nodeTypesPkg))), posix(dirname(dirname(electronPkg)))],
          paths: {
            'vitest/config': [posix(vitestConfigTypes)],
            '@playwright/test': [posix(dirname(playwrightTestPkg))],
            ...(zodPkg ? { zod: [posix(dirname(zodPkg))] } : {}),
          },
        },
        include: [
          posix(join(projectDir, 'src/**/*.ts')),
          posix(join(projectDir, 'tests/**/*.ts')),
          posix(join(projectDir, 'playwright.config.ts')),
        ],
      })
    );

    const tscBin = join(dirname(requireFromHere.resolve('typescript/package.json')), 'bin', 'tsc');
    return await runTsc(tscBin, config);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe('electron-stackfold plugin — generation integrity (tsc --noEmit over tests/e2e/** too)', () => {
  it.each([
    { includeSettings: false, includeSkins: false, includeAboutHelp: false },
    { includeSettings: true, includeSkins: true, includeAboutHelp: true },
  ])('type-checks cleanly, including tests/e2e/** and playwright.config.ts, for %j', async (flags) => {
    const result = await typecheckCombination(flags);
    expect(result.output).toBe('');
    expect(result.code).toBe(0);
  }, 60_000);
});

/**
 * The real pipeline, through the CLI rather than the plugin API in-process:
 * `node dist/cli/index.js init electron-stackfold <dir> --answer ...` (the actual
 * published entry point, exactly as a user would invoke it from a terminal)
 * -> `npm install` (WITHOUT --ignore-scripts: the Electron binary must
 * actually download) -> `npm run build` -> `npm run test:e2e` -> assert exit
 * 0 — for both the all-flags-false and all-flags-true combinations. Needs a
 * real display and real network access, so it is opt-in only.
 */
const RUN_E2E_TESTS = process.env['STACKFOLD_RUN_E2E_TESTS'] === '1';
if (!RUN_E2E_TESTS) {
  // eslint-disable-next-line no-console
  console.info(
    'electron-stackfold plugin — launch test (tier 5): skipped — set STACKFOLD_RUN_E2E_TESTS=1 to run the real install+build+test:e2e check (needs a display, ~15 min).'
  );
}

/** stackfold's own repo root, derived from this file's location (ESM-safe — no bare __dirname). */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const STACKFOLD_CLI = join(REPO_ROOT, 'dist/cli/index.js');

/**
 * Spawns the real, built `stackfold` CLI — not `plugin.buildBlueprint()` —
 * so this tier actually exercises `cli/index.ts`/Commander/the non-interactive
 * `--answer` path, the same binary a console user runs. No shell, so no
 * quoting/injection concerns even though `BASE_ANSWERS.appName` contains a
 * space: argv array elements are never word-split.
 */
function runStackfoldInit(
  flags: { includeSettings: boolean; includeSkins: boolean; includeAboutHelp: boolean },
  targetDir: string,
  timeout: number
): Promise<{ code: number; output: string }> {
  const args = [
    STACKFOLD_CLI,
    'init',
    'electron-stackfold',
    targetDir,
    '--answer',
    `appName=${BASE_ANSWERS.appName}`,
    '--answer',
    `description=${BASE_ANSWERS.description}`,
    '--answer',
    `author=${BASE_ANSWERS.author}`,
    '--answer',
    `includeSettings=${flags.includeSettings}`,
    '--answer',
    `includeSkins=${flags.includeSkins}`,
    '--answer',
    `includeAboutHelp=${flags.includeAboutHelp}`,
  ];
  return new Promise((resolvePromise) => {
    execFile(process.execPath, args, { cwd: REPO_ROOT, timeout }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolvePromise({ code, output: `${stdout}${stderr}`.trim() });
    });
  });
}

describe.skipIf(!RUN_E2E_TESTS)(
  'electron-stackfold plugin — launch test (tier 5: real CLI console + install + build + test:e2e)',
  () => {
    beforeAll(async () => {
      // dist/cli/index.js must be fresh — this is the exact file runStackfoldInit() spawns.
      // Hook timeout is given headroom over execNpm's own timeout:
      // identical clocks race, and vitest's generic "Hook timed
      // out" can pre-empt the informative `expect` message below.
      const build = await execNpm(['run', 'build'], REPO_ROOT, 2 * 60_000);
      expect(build.code, `stackfold build failed (needed for dist/cli/index.js):\n${build.output}`).toBe(0);
    }, 2 * 60_000 + 20_000);

    it.each([
      ['all-flags-false', { includeSettings: false, includeSkins: false, includeAboutHelp: false }],
      ['all-flags-true', { includeSettings: true, includeSkins: true, includeAboutHelp: true }],
    ] as const)(
      '%s: `stackfold init` via the real CLI console + npm install + npm run build + npm run test:e2e all succeed',
      async (_label, flags) => {
        const root = await mkdtemp(join(tmpdir(), 'stackfold-electron-stackfold-e2e-'));
        try {
          const projectDir = join(root, 'generated');

          const init = await runStackfoldInit(flags, projectDir, 30_000);
          expect(init.code, `stackfold init failed:\n${init.output}`).toBe(0);

          // No --ignore-scripts: the Electron (and Playwright browser/driver)
          // postinstall must actually run so the launch below has a real binary.
          const install = await execNpm(['install', '--no-audit', '--no-fund'], projectDir, 10 * 60_000);
          expect(install.code, `npm install failed:\n${install.output}`).toBe(0);

          const build = await execNpm(['run', 'build'], projectDir, 2 * 60_000);
          expect(build.code, `npm run build failed:\n${build.output}`).toBe(0);

          const unitTests = await execNpm(['test'], projectDir, 2 * 60_000);
          expect(unitTests.code, `npm test failed:\n${unitTests.output}`).toBe(0);

          const e2e = await execNpm(['run', 'test:e2e'], projectDir, 5 * 60_000);
          expect(e2e.code, `npm run test:e2e failed:\n${e2e.output}`).toBe(0);
        } finally {
          await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      },
      // Worst-case sum of this test's own per-stage timeouts is ~19.5 min
      // (30s init + 10min install + 2min build + 2min unit tests + 5min
      // e2e); 22 min gives real headroom instead of the outer `it` timeout
      // racing — and potentially pre-empting — an inner stage's own
      // informative failure.
      22 * 60_000
    );
  }
);
