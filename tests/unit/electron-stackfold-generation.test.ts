import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runPlugin } from '../../src/core/orchestrator.js';
import { StaticPluginRegistry } from '../../src/infra/pluginLoader.js';
import { NodeFileWriter } from '../../src/infra/fs.js';
import type { Answers, QuestionDefinition } from '../../src/core/types.js';
import { ANSWERS, electronStackfold as plugin, execNpm, fileContent, generate, runTsc } from '../helpers/electronStackfold.js';

const FIXED_NOW = new Date(2031, 5, 15);

// The LICENSE year comes from the real clock: fake only Date, so timers and I/O stay real.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: FIXED_NOW });
});
afterAll(() => {
  vi.useRealTimers();
});

const NO_AUTHOR: Answers = { appName: 'My Cool App!', description: 'A demo app' };

const TIER1_PATHS = [
  'package.json',
  'README.md',
  '.gitignore',
  'LICENSE',
  'tsconfig.json',
  'tsconfig.typecheck.json',
  'vitest.config.ts',
  'src/main/windowConfig.ts',
  'src/main/linkPolicy.ts',
  'src/main/ipc.ts',
  'src/main/menu.ts',
  'src/main/index.ts',
  'src/preload/api.ts',
  'src/preload/index.ts',
  'src/renderer/index.html',
  'src/renderer/app.css',
  'scripts/build.mjs',
  'electron-builder.yml',
  'playwright.config.ts',
  'tests/e2e/support/fixtures.ts',
  'tests/e2e/support/pollUntilStable.ts',
  'tests/unit/pollUntilStable.test.ts',
  'tests/e2e/smoke.spec.ts',
  '.github/workflows/ci.yml',
  '.github/workflows/release.yml',
];

function question(id: string): QuestionDefinition {
  const q = plugin.questions().find((x) => x.id === id);
  if (!q) throw new Error(`question ${id} not declared`);
  return q;
}

describe('electron-stackfold plugin — identity', () => {
  it('has the stable id "electron-stackfold" and a description', () => {
    expect(plugin.id).toBe('electron-stackfold');
    expect(plugin.description.length).toBeGreaterThan(0);
  });

  it('is resolvable through a registry by its id', async () => {
    const registry = new StaticPluginRegistry([plugin]);
    await expect(registry.resolve('electron-stackfold')).resolves.toBe(plugin);
  });
});

describe('electron-stackfold plugin — questions()', () => {
  it('declares appName, description, author and the three Tier-2 feature flags, in that order', () => {
    expect(plugin.questions().map((q) => q.id)).toEqual([
      'appName',
      'description',
      'author',
      'includeSettings',
      'includeSkins',
      'includeAboutHelp',
    ]);
  });

  it('asks each question with its exact type, text and default', () => {
    expect(plugin.questions().map(({ id, type, message, default: value }) => ({ id, type, message, default: value }))).toEqual([
      { id: 'appName', type: 'input', message: 'Application name', default: 'my-electron-app' },
      { id: 'description', type: 'input', message: 'Short description', default: 'An Electron + TypeScript desktop app.' },
      { id: 'author', type: 'input', message: 'Author (optional, used for package.json and an MIT LICENSE)', default: '' },
      { id: 'includeSettings', type: 'confirm', message: 'Include Settings (Dark Mode)?', default: false },
      { id: 'includeSkins', type: 'confirm', message: 'Include Skins (user-editable visual presets)?', default: false },
      { id: 'includeAboutHelp', type: 'confirm', message: 'Include About + Help windows?', default: false },
    ]);
  });

  it.each(['appName', 'description'])('declares %s as a text question with a string default', (id) => {
    const q = question(id);
    expect(q.type).toBe('input');
    expect(typeof q.default).toBe('string');
  });

  it('declares author as an optional text question whose default is empty', () => {
    const q = question('author');
    expect(q.type).toBe('input');
    expect(q.default).toBe('');
    expect(q.validate?.('') ?? true).toBe(true);
  });

  it.each(['', '   ', '!!!'])('appName validation rejects %j', (value) => {
    expect(question('appName').validate?.(value)).toEqual(expect.any(String));
  });

  it.each(['my-app', 'My Cool App', 'app2', '3D Viewer'])('appName validation accepts %j', (value) => {
    expect(question('appName').validate?.(value)).toBe(true);
  });

  it('appName default itself passes validation', () => {
    const q = question('appName');
    expect(q.validate?.(q.default as string)).toBe(true);
  });

  it('no question can weaken the security posture', () => {
    const ids = plugin.questions().map((q) => q.id.toLowerCase());
    for (const forbidden of ['sandbox', 'contextisolation', 'nodeintegration', 'websecurity', 'navigation']) {
      expect(ids.some((id) => id.includes(forbidden))).toBe(false);
    }
  });
});

describe('electron-stackfold plugin — resolved context (tier 1: pure derivation)', () => {
  it('derives packageName, appId, bridgeGlobal and ipcPrefix from the app name', async () => {
    expect((await generate(ANSWERS)).context).toEqual({
      appName: 'My Cool App!',
      description: 'A demo app',
      author: 'Ada Lovelace',
      packageName: 'my-cool-app',
      bridgeGlobal: 'myCoolAppApi',
      electronLicense__year: 2031,
      includeSettings: false,
      includeSkins: false,
      includeAboutHelp: false,
    });
    // appId and the IPC prefix are not answers: the templates build them from packageName.
    expect(await fileContent(ANSWERS, 'electron-builder.yml')).toContain('appId: "com.my-cool-app.app"');
    expect(await fileContent(ANSWERS, 'src/preload/api.ts')).toContain('my-cool-app:');
  });

  it.each([
    ['my-cool-app', 'myCoolAppApi'],
    ['Single', 'singleApi'],
    ['app 2x', 'app2xApi'],
    ['v2 Beta', 'v2BetaApi'],
    ['3D Viewer', 'app3dViewerApi'],
    ['Ünïcödé Äpp', 'unicodeAppApi'],
  ])('bridgeGlobal for %j is the valid JS identifier %j', async (appName, expected) => {
    const bridgeGlobal = String((await generate({ appName })).context['bridgeGlobal']);
    expect(bridgeGlobal).toBe(expected);
    expect(bridgeGlobal).toMatch(/^[A-Za-z_$][A-Za-z0-9_$]*$/);
  });

  it.each(['History', 'Crypto', 'Performance', 'Navigator', 'Origin', 'Screen', 'Name', 'Status', 'Document', 'Location'])(
    'bridgeGlobal for the plausible app name %j gets the Api suffix, so it never collides with window.%j',
    async (appName) => {
      const bridgeGlobal = String((await generate({ appName })).context['bridgeGlobal']);
      expect(bridgeGlobal).toMatch(/Api$/);
      expect(bridgeGlobal).not.toBe(appName.toLowerCase());
      expect(bridgeGlobal.toLowerCase()).not.toBe(appName.toLowerCase());
    }
  );

  it('trims answers and defaults description/author when absent', async () => {
    const { context: ctx } = await generate({ appName: '  Demo  ' });
    expect(ctx['appName']).toBe('Demo');
    expect(ctx['author']).toBe('');
    expect(String(ctx['description']).length).toBeGreaterThan(0);
  });

  it('throws a clear error if appName is invalid', async () => {
    await expect(generate({ appName: '!!!' })).rejects.toThrow(/appName/);
  });

  it('a missing appName generates the complete project under the default name', async () => {
    const appName = String(question('appName').default);
    const { appName: _omitted, ...withoutAppName } = ANSWERS;
    const project = await generate(withoutAppName);
    expect(project).toEqual(await generate({ ...ANSWERS, appName }));
    expect(project.files.map((f) => f.path)).toEqual(TIER1_PATHS);
    const pkg = JSON.parse(String(project.files.find((f) => f.path === 'package.json')?.content));
    expect(pkg).toMatchObject({ name: 'my-electron-app', productName: 'my-electron-app' });
  });
});

describe('electron-stackfold plugin — buildBlueprint() is pure and synchronous', () => {
  it('returns a blueprint directly, not a Promise', async () => {
    const result = plugin.buildBlueprint((await generate(ANSWERS)).context);
    expect(result).not.toBeInstanceOf(Promise);
    expect(Array.isArray(result.files)).toBe(true);
  });

  it('is deterministic: same answers, same blueprint', async () => {
    expect(await generate({ ...ANSWERS })).toEqual(await generate({ ...ANSWERS }));
  });

  it('does not mutate its input', async () => {
    const answers = Object.freeze((await generate(Object.freeze({ ...ANSWERS }))).context);
    expect(() => plugin.buildBlueprint(answers)).not.toThrow();
  });

  it('declares git-init as its only follow-up action', async () => {
    expect((await generate(ANSWERS)).postActions).toEqual([{ kind: 'git-init' }]);
  });
});

describe('electron-stackfold plugin — Tier-1 file set (tier 2: content invariants)', () => {
  it('emits exactly the expected file set, in order, when an author is given', async () => {
    expect((await generate(ANSWERS)).files.map((f) => f.path)).toEqual(TIER1_PATHS);
  });

  it.each([NO_AUTHOR, { ...NO_AUTHOR, author: '' }, { ...NO_AUTHOR, author: '   ' }])(
    'omits LICENSE (no placeholder legal text) when author is empty: %j',
    async (answers) => {
      expect((await generate(answers)).files.map((f) => f.path)).toEqual(
        TIER1_PATHS.filter((p) => p !== 'LICENSE')
      );
    }
  );

  it('LICENSE is MIT with the author and the current year', async () => {
    const license = await fileContent(ANSWERS, 'LICENSE');
    expect(license).toMatch(/^MIT License/);
    expect(license).toContain('Copyright (c) 2031 Ada Lovelace');
    expect(license).toContain('THE SOFTWARE IS PROVIDED "AS IS"');

    // A second date proves the year follows the clock.
    vi.setSystemTime(new Date(2042, 5, 15));
    try {
      expect(await fileContent(ANSWERS, 'LICENSE')).toContain('Copyright (c) 2042 Ada Lovelace');
    } finally {
      vi.setSystemTime(FIXED_NOW);
    }
  });

  it('package.json carries identity, exact dependency pins and scripts', async () => {
    const pkg = JSON.parse(await fileContent(ANSWERS, 'package.json'));
    expect(pkg).toMatchObject({
      name: 'my-cool-app',
      productName: 'My Cool App!',
      version: '0.1.0',
      description: 'A demo app',
      private: true,
      author: 'Ada Lovelace',
      license: 'MIT',
      main: 'dist/main/index.js',
    });
    expect(pkg.devDependencies).toEqual({
      electron: '^44.4.5',
      typescript: '^6.0.3',
      vitest: '^5.0.2',
      '@types/node': '^24.19.0',
      esbuild: '^0.28.2',
      'electron-builder': '^26.15.3',
      '@playwright/test': '^1.64.0',
    });
    expect(pkg.scripts).toMatchObject({
      build: 'node scripts/build.mjs',
      package: 'electron-builder',
      typecheck: 'tsc --noEmit -p tsconfig.typecheck.json',
      test: 'vitest run',
      'test:e2e': 'playwright test',
    });
  });

  it('package.json overrides the electron-builder transitive dependencies that have audit findings', async () => {
    const pkg = JSON.parse(await fileContent(ANSWERS, 'package.json'));
    expect(pkg.overrides).toEqual({
      '@electron/get': '^5.1.0',
      glob: '^15.0.14',
      'minimatch@^9.0.0': '^11.0.26',
      'minimatch@^10.0.0': '^11.0.26',
      'node-gyp': '^13.2.0',
      rimraf: '^6.1.5',
      'semver@~7.7.3': '^7.8.6',
      tar: '^8.2.2',
    });
  });

  it('package.json omits author/license when no author is given', async () => {
    const pkg = JSON.parse(await fileContent(NO_AUTHOR, 'package.json'));
    expect(pkg).not.toHaveProperty('author');
    expect(pkg).not.toHaveProperty('license');
  });

  it('keeps package.json valid JSON even when answers contain quotes', async () => {
    const pkg = JSON.parse(
      await fileContent({ appName: 'Say "hi"', description: 'a "quoted" desc', author: 'O"Brien' }, 'package.json')
    );
    expect(pkg.productName).toBe('Say "hi"');
    expect(pkg.description).toBe('a "quoted" desc');
    expect(pkg.author).toBe('O"Brien');
  });

  it('README names the app, documents the security posture and is no longer a placeholder', async () => {
    const readme = await fileContent(ANSWERS, 'README.md');
    expect(readme).toContain('# My Cool App!');
    expect(readme).toContain('A demo app');
    expect(readme).toMatch(/security/i);
    expect(readme).toContain('window.myCoolAppApi');
    expect(readme.toLowerCase()).not.toContain('placeholder');
    expect(readme.toLowerCase()).not.toContain('pending');
  });

  it('README documents that the Electron binary download needs GitHub Releases network access, not just the npm registry', async () => {
    const readme = await fileContent(ANSWERS, 'README.md');
    expect(readme).toMatch(/github(\.com)?\s*releases/i);
    expect(readme.toLowerCase()).toContain('npm install');
    expect(readme).toMatch(/test:e2e/);
  });

  it('README documents that esbuild/electron-builder/electron-winstaller postinstall scripts are expected, not a compromise sign', async () => {
    const readme = await fileContent(ANSWERS, 'README.md');
    expect(readme).toMatch(/postinstall|install script/i);
    expect(readme.toLowerCase()).toContain('esbuild');
    expect(readme.toLowerCase()).toContain('electron-builder');
  });

  it('.gitignore covers dependencies, build output and caches', async () => {
    const lines = (await fileContent(ANSWERS, '.gitignore')).split('\n');
    for (const entry of ['node_modules/', 'dist/', 'out/', '.vite/']) expect(lines).toContain(entry);
  });

  it('tsconfig.json targets Electron 44 / Node 24 strictly', async () => {
    const tsconfig = JSON.parse(await fileContent(ANSWERS, 'tsconfig.json'));
    expect(tsconfig.compilerOptions).toMatchObject({
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      types: ['node', 'electron'],
    });
  });

  it("vitest.config.ts uses the node environment (no jsdom)", async () => {
    const config = await fileContent(ANSWERS, 'vitest.config.ts');
    expect(config).toContain("environment: 'node'");
    expect(config).not.toContain('jsdom');
  });

  it('windowConfig.ts sets all three isolation keys explicitly', async () => {
    const src = await fileContent(ANSWERS, 'src/main/windowConfig.ts');
    expect(src).toContain('contextIsolation: true');
    expect(src).toContain('nodeIntegration: false');
    expect(src).toContain('sandbox: true');
    expect(src).toContain('preload: preloadPath');
    expect(src).toContain("import type { BrowserWindowConstructorOptions } from 'electron'");
    expect(src).not.toMatch(/^import (?!type)/m);
  });

  it('no generated file weakens the security posture anywhere', async () => {
    for (const { content } of (await generate(ANSWERS)).files) {
      const text = content.toString();
      expect(text).not.toMatch(/contextIsolation:\s*false/);
      expect(text).not.toMatch(/nodeIntegration:\s*true/);
      expect(text).not.toMatch(/sandbox:\s*false/);
      expect(text).not.toMatch(/webSecurity:\s*false/);
      expect(text).not.toContain('allowRunningInsecureContent');
    }
  });

  it('linkPolicy.ts parses with URL rather than comparing strings', async () => {
    const src = await fileContent(ANSWERS, 'src/main/linkPolicy.ts');
    expect(src).toContain('export function isExternalHttpUrl(url: string, appOrigin: string): boolean');
    expect(src).toContain('new URL(url)');
    expect(src).not.toMatch(/startsWith|indexOf|includes\(/);
  });

  it('ipc.ts provides a sender-validated registration point for every future channel', async () => {
    const src = await fileContent(ANSWERS, 'src/main/ipc.ts');
    expect(src).toContain("import { ipcMain, type IpcMainInvokeEvent } from 'electron';");
    expect(src).toContain('export function registerHandler(');
    expect(src).toContain('isTrustedSender: (event: IpcMainInvokeEvent) => boolean,');
    expect(src).toContain('ipcMain.handle(channel, (event, ...args) => {');
    expect(src).toContain('if (!isTrustedSender(event)) {');
  });

  it('tsconfig.typecheck.json extends the build config without widening it, and covers tests/** and vitest.config.ts', async () => {
    const typecheckConfig = JSON.parse(await fileContent(ANSWERS, 'tsconfig.typecheck.json'));
    expect(typecheckConfig.extends).toBe('./tsconfig.json');
    expect(typecheckConfig.compilerOptions).toMatchObject({ noEmit: true, rootDir: '.' });
    expect(typecheckConfig.include).toEqual(['src/**/*.ts', 'tests/**/*.ts', 'vitest.config.ts']);

    const buildConfig = JSON.parse(await fileContent(ANSWERS, 'tsconfig.json'));
    expect(buildConfig.include).toEqual(['src/**/*.ts']);
    expect(buildConfig.compilerOptions.rootDir).toBe('src');
  });

  it('main/index.ts wires windowConfig and linkPolicy into navigation and window-open control', async () => {
    const src = await fileContent(ANSWERS, 'src/main/index.ts');
    expect(src).toContain("from './windowConfig.js'");
    expect(src).toContain("from './linkPolicy.js'");
    expect(src).toContain('secureWebPreferences(PRELOAD_PATH)');
    expect(src).toContain("app.on('web-contents-created'");
    expect(src).toContain("contents.on('will-navigate'");
    expect(src).toContain('event.preventDefault()');
    expect(src).toContain('contents.setWindowOpenHandler(');
    expect(src).toContain("return { action: 'deny' }");
    expect(src).toContain('isExternalHttpUrl(url, APP_ORIGIN)');
    expect(src).toContain('shell.openExternal(url)');
  });

  it('will-navigate blocks every navigation: preventDefault() is the unconditional first statement', async () => {
    // The shell has no in-app navigation, so file:, data: and custom-scheme
    // navigations must be blocked too, not only external http(s) ones.
    const src = await fileContent(ANSWERS, 'src/main/index.ts');
    const handler = src.match(/contents\.on\('will-navigate', \((\w+)\) => \{\n([\s\S]*?)\n {2}\}\);/);
    expect(handler, 'single-parameter will-navigate handler not found').not.toBeNull();
    const [, eventParam, body] = handler as RegExpMatchArray;
    const statements = (body ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('//'));
    expect(statements[0]).toBe(`${eventParam}.preventDefault();`);
    expect((body ?? '').match(/preventDefault/g)).toHaveLength(1);
    // Non-deprecated Electron 44 form: the URL comes from the event itself.
    expect(body).toContain(`isExternalHttpUrl(${eventParam}.url, APP_ORIGIN)`);
  });

  it('preload api.ts declares an empty but explicit channel map and bridge surface', async () => {
    const src = await fileContent(ANSWERS, 'src/preload/api.ts');
    expect(src).toContain('export const IPC_CHANNELS = {} as const satisfies Record<string, string>;');
    expect(src).toContain('export interface BridgeApi {}');
    expect(src).toContain('my-cool-app:');
  });

  it('preload index.ts exposes exactly one named bridge and never raw ipcRenderer', async () => {
    const src = await fileContent(ANSWERS, 'src/preload/index.ts');
    expect(src).toContain("contextBridge.exposeInMainWorld('myCoolAppApi', api);");
    expect(src).toContain('const api: BridgeApi = {};');
    expect(src.match(/exposeInMainWorld/g)).toHaveLength(1);
    expect(src).not.toContain('ipcRenderer');
  });

  it('renderer index.html is an inert placeholder: no inline <script>, names the app, no Tier-1 UI claim', async () => {
    const html = await fileContent(ANSWERS, 'src/renderer/index.html');
    expect(html).not.toContain('<script');
    expect(html).toContain('<title>My Cool App!</title>');
    expect(html).toContain('<h1>My Cool App!</h1>');
    expect(html).toContain('<p>A demo app</p>');
    expect(html).toContain('<link rel="stylesheet" href="./app.css" />');
  });

  it('renderer index.html escapes HTML-breaking appName/description instead of interpolating them raw', async () => {
    const html = await fileContent(
      {
        appName: '<script>alert(1)</script>',
        description: '"><img src=x onerror=alert(1)>',
      },
      'src/renderer/index.html'
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
  });

  it('renderer app.css centers the placeholder content', async () => {
    const css = await fileContent(ANSWERS, 'src/renderer/app.css');
    expect(css).toContain('align-items: center');
    expect(css).toContain('justify-content: center');
  });

  it('scripts/build.mjs compiles main with tsc, bundles preload as CJS with esbuild, and copies renderer assets via an explicit manifest', async () => {
    const script = await fileContent(ANSWERS, 'scripts/build.mjs');
    expect(script).toContain("execSync('tsc -p tsconfig.json'");
    expect(script).toContain("import { build as esbuildBuild } from 'esbuild';");
    expect(script).toContain("entryPoints: ['src/preload/index.ts']");
    expect(script).toContain("format: 'cjs'");
    expect(script).toContain("external: ['electron']");
    expect(script).toContain('const ASSETS = [');
    expect(script).toContain("['src/renderer/index.html', 'dist/renderer/index.html']");
    expect(script).toContain("['src/renderer/app.css', 'dist/renderer/app.css']");
    expect(script).not.toContain("execSync('cp");
  });

  it('electron-builder.yml targets Windows nsis+portable and never publishes (publish: null, not github)', async () => {
    const yml = await fileContent(ANSWERS, 'electron-builder.yml');
    expect(yml).toContain('appId: "com.my-cool-app.app"');
    expect(yml).toContain('productName: "My Cool App!"');
    expect(yml).toContain('- nsis');
    expect(yml).toContain('- portable');
    expect(yml).toContain('publish: null');
    expect(yml).not.toContain('github');
  });

  it('no free-text answer is ever interpolated into generated TypeScript', async () => {
    const answers = { appName: "Evil'); require('child_process", description: 'DESC_MARKER', author: 'AUTHOR_MARKER' };
    for (const { path, content } of (await generate(answers)).files) {
      if (!path.endsWith('.ts')) continue;
      const text = content.toString();
      expect(text).not.toContain('DESC_MARKER');
      expect(text).not.toContain('AUTHOR_MARKER');
      expect(text).not.toContain('child_process');
    }
  });

  it('no branding or governance leakage in any file', async () => {
    for (const { content } of (await generate(ANSWERS)).files) {
      const text = content.toString().toLowerCase();
      for (const leak of ['stackfold', 'md-view', '.agents', 'run_log', 'backlog.md', 'claude-blueprints']) {
        expect(text).not.toContain(leak);
      }
    }
  });

  it('emits no Tier-2 content', async () => {
    const paths = (await generate(ANSWERS)).files.map((f) => f.path.toLowerCase());
    for (const tier2 of ['settings', 'appstate', 'whatsnew', 'help']) {
      expect(paths.some((p) => p.includes(tier2))).toBe(false);
    }
  });
});

describe('electron-stackfold plugin — generation integrity (tier 3: real emitted code)', () => {
  let root: string;
  let projectDir: string;
  let isExternalHttpUrl: (url: string, appOrigin: string) => boolean;
  let registerHandler: (
    channel: string,
    isTrustedSender: (event: unknown) => boolean,
    handler: (event: unknown, ...args: unknown[]) => unknown
  ) => void;
  let ipcHandleCalls: Array<{ channel: string; cb: (...args: unknown[]) => unknown }>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'stackfold-electron-stackfold-'));
    projectDir = join(root, 'generated');
    const writer = new NodeFileWriter();
    await writer.ensureEmptyDir(projectDir);
    for (const file of (await generate(ANSWERS)).files) {
      await writer.writeFile(join(projectDir, file.path), file.content);
    }

    // Compile the linkPolicy.ts that was actually written to disk — not a
    // hand-copied duplicate — and import the emitted module.
    const source = await readFile(join(projectDir, 'src/main/linkPolicy.ts'), 'utf8');
    const { outputText, diagnostics } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
      reportDiagnostics: true,
      fileName: 'linkPolicy.ts',
    });
    expect(diagnostics ?? []).toEqual([]);
    const emitted = join(root, 'linkPolicy.mjs');
    await writeFile(emitted, outputText);
    ({ isExternalHttpUrl } = await import(pathToFileURL(emitted).href));

    // ipc.ts imports `ipcMain` from 'electron', which only exists as a real
    // API inside the Electron runtime. A minimal stub package, resolved by
    // Node's ordinary module resolution from the emitted file's own
    // directory, exercises the exact export ipc.ts actually uses
    // (`ipcMain.handle`) without needing the real Electron binary.
    const electronStubDir = join(root, 'node_modules', 'electron');
    await writer.ensureEmptyDir(electronStubDir);
    await writer.writeFile(
      join(electronStubDir, 'package.json'),
      JSON.stringify({ name: 'electron', version: '0.0.0-stub', type: 'module', main: 'index.mjs' })
    );
    await writer.writeFile(
      join(electronStubDir, 'index.mjs'),
      [
        'export const handleCalls = [];',
        'export const ipcMain = {',
        '  handle(channel, cb) {',
        '    handleCalls.push({ channel, cb });',
        '  },',
        '};',
        '',
      ].join('\n')
    );
    ({ handleCalls: ipcHandleCalls } = await import(pathToFileURL(join(electronStubDir, 'index.mjs')).href));

    const ipcSource = await readFile(join(projectDir, 'src/main/ipc.ts'), 'utf8');
    const { outputText: ipcOutput, diagnostics: ipcDiagnostics } = ts.transpileModule(ipcSource, {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
      reportDiagnostics: true,
      fileName: 'ipc.ts',
    });
    expect(ipcDiagnostics ?? []).toEqual([]);
    const emittedIpc = join(root, 'ipc.mjs');
    await writeFile(emittedIpc, ipcOutput);
    ({ registerHandler } = await import(pathToFileURL(emittedIpc).href));
  });

  afterAll(async () => {
    if (projectDir) await rm(join(projectDir, '..'), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('writes every blueprint file byte-for-byte through NodeFileWriter', async () => {
    for (const file of (await generate(ANSWERS)).files) {
      expect(await readFile(join(projectDir, file.path), 'utf8')).toBe(file.content.toString());
    }
  });

  it('emitted registerHandler rejects before calling handler when isTrustedSender returns false', () => {
    const handlerSpy = { called: false };
    registerHandler(
      'untrusted:channel',
      () => false,
      () => {
        handlerSpy.called = true;
        return 'should never run';
      }
    );
    const registration = ipcHandleCalls.find((call) => call.channel === 'untrusted:channel');
    expect(registration).toBeDefined();
    const fakeEvent = {};
    expect(() => registration?.cb(fakeEvent)).toThrow(
      'Rejected IPC call on "untrusted:channel" from an untrusted sender.'
    );
    expect(handlerSpy.called).toBe(false);
  });

  it('emitted registerHandler calls handler and returns its result when isTrustedSender returns true', () => {
    registerHandler(
      'trusted:channel',
      () => true,
      (_event, ...args) => ['handled', ...args]
    );
    const registration = ipcHandleCalls.find((call) => call.channel === 'trusted:channel');
    expect(registration).toBeDefined();
    const fakeEvent = {};
    expect(registration?.cb(fakeEvent, 'a', 'b')).toEqual(['handled', 'a', 'b']);
  });

  it.each([
    ['same origin', 'https://app.example/page', 'https://app.example', false],
    ['same origin, trailing path and query', 'https://app.example:443/a?b=c#d', 'https://app.example', false],
    ['cross origin (https)', 'https://evil.example/', 'https://app.example', true],
    ['cross origin (http)', 'http://evil.example/', 'https://app.example', true],
    ['cross origin (scheme downgrade)', 'http://app.example/', 'https://app.example', true],
    ['cross origin (port)', 'https://app.example:8443/', 'https://app.example', true],
    ['cross origin (lookalike prefix)', 'https://app.example.evil.test/', 'https://app.example', true],
    ['packaged file:// app, any http(s) link', 'https://docs.example/', 'null', true],
    ['non-http scheme (file)', 'file:///etc/passwd', 'https://app.example', false],
    ['non-http scheme (mailto)', 'mailto:someone@example.com', 'https://app.example', false],
    ['non-http scheme (javascript)', 'javascript:alert(1)', 'https://app.example', false],
    ['unparsable input', 'not a url', 'https://app.example', false],
    ['empty input', '', 'https://app.example', false],
  ])('emitted isExternalHttpUrl: %s', (_label, url, origin, expected) => {
    expect(isExternalHttpUrl(url, origin)).toBe(expected);
  });

  it('the generated project type-checks with `tsc --noEmit` against real Electron 44 types', async () => {
    // The tmp project has no node_modules of its own, so a test-only
    // tsconfig extends the generated one and resolves its `types` entries
    // from stackfold's node_modules:
    //  - `electron`: stackfold's devDependency (types only; no binary is
    //    downloaded), matching the generated project's `^44.4.5` pin.
    //  - `node`: the @types/node that electron itself resolves. Today that
    //    is electron's nested 24.x copy, matching the generated project's
    //    `^24.19.0` pin, not stackfold's own 26.x. The major is asserted
    //    below so a hoisting change can't silently swap in 26.x.
    const electronPkg = requireFromHere.resolve('electron/package.json');
    const nodeTypesPkg = createRequire(electronPkg).resolve('@types/node/package.json');
    const nodeTypesVersion: string = JSON.parse(await readFile(nodeTypesPkg, 'utf8')).version;
    expect(nodeTypesVersion).toMatch(/^24\./);

    const posix = (p: string): string => p.split(sep).join('/');
    const config = join(projectDir, '..', 'tsconfig.typecheck.json');
    await writeFile(
      config,
      JSON.stringify({
        extends: posix(join(projectDir, 'tsconfig.json')),
        compilerOptions: {
          noEmit: true,
          typeRoots: [posix(dirname(dirname(nodeTypesPkg))), posix(dirname(dirname(electronPkg)))],
        },
        include: [posix(join(projectDir, 'src/**/*.ts'))],
      })
    );

    const tscBin = join(dirname(requireFromHere.resolve('typescript/package.json')), 'bin', 'tsc');
    const result = await runTsc(tscBin, config);
    expect(result.output).toBe('');
    expect(result.code).toBe(0);
  }, 60_000);

  it('the generated typecheck script (tsconfig.typecheck.json) type-checks src/**, tests/** and vitest.config.ts together', async () => {
    // Exercises the config the generated `npm run typecheck` script actually
    // runs (`tsc --noEmit -p tsconfig.typecheck.json`), emitted at the
    // project root next to tsconfig.json. The fixture project has no
    // node_modules of its own, so this wrapper — like the src-only check
    // above — extends the *emitted* config and resolves `electron`/`node`
    // via stackfold's node_modules, plus a `paths` entry so the emitted
    // vitest.config.ts's `import ... from 'vitest/config'` resolves too.
    const electronPkg = requireFromHere.resolve('electron/package.json');
    const nodeTypesPkg = createRequire(electronPkg).resolve('@types/node/package.json');
    const vitestConfigTypes = join(dirname(requireFromHere.resolve('vitest/package.json')), 'config.d.ts');

    const posix = (p: string): string => p.split(sep).join('/');
    const config = join(root, 'tsconfig.typecheck-script.json');
    await writeFile(
      config,
      JSON.stringify({
        extends: posix(join(projectDir, 'tsconfig.typecheck.json')),
        compilerOptions: {
          typeRoots: [posix(dirname(dirname(nodeTypesPkg))), posix(dirname(dirname(electronPkg)))],
          paths: { 'vitest/config': [posix(vitestConfigTypes)] },
        },
      })
    );

    const tscBin = join(dirname(requireFromHere.resolve('typescript/package.json')), 'bin', 'tsc');
    const result = await runTsc(tscBin, config);
    expect(result.output).toBe('');
    expect(result.code).toBe(0);
  }, 60_000);
});

const requireFromHere = createRequire(import.meta.url);

/**
 * Opt-in only: this does real network I/O, so it must never silently run — and
 * never silently flake — in a network-restricted environment. Set `STACKFOLD_RUN_NETWORK_TESTS=1` to enable it.
 */
const RUN_NETWORK_TESTS = process.env['STACKFOLD_RUN_NETWORK_TESTS'] === '1';
if (!RUN_NETWORK_TESTS) {
  // eslint-disable-next-line no-console
  console.info(
    'electron-stackfold plugin — build integrity (tier 4): skipped — set STACKFOLD_RUN_NETWORK_TESTS=1 to run the real `npm install` + `npm run build` check.'
  );
}

describe.skipIf(!RUN_NETWORK_TESTS)('electron-stackfold plugin — build integrity (tier 4: real npm install + build)', () => {
  // Catches a project that type-checks but has nothing for
  // `main/index.ts`'s RENDERER_URL to load. `npm install` and `npm run build` run for real, against the
  // actual generated package.json/build.mjs — not a stand-in.
  it(
    'npm install + npm run build produces dist/main/index.js, dist/preload/index.js and dist/renderer/index.html',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'stackfold-electron-stackfold-build-'));
      try {
        const projectDir = join(root, 'generated');
        const writer = new NodeFileWriter();
        await writer.ensureEmptyDir(projectDir);
        for (const file of (await generate(ANSWERS)).files) {
          await writer.writeFile(join(projectDir, file.path), file.content);
        }

        // --ignore-scripts: this test proves the *build pipeline* (tsc +
        // esbuild + the explicit asset manifest) actually produces runnable
        // output via real registry resolution. It deliberately skips
        // `electron`'s own postinstall (which downloads the ~100s-of-MB
        // Electron binary) and electron-builder's signing-tool postinstall
        // — neither is exercised by `npm run build` (only by the separate
        // `npm run package`), so downloading them here would only make this test slower and more network-flake-prone
        // without strengthening what it proves.
        const install = await execNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], projectDir, 8 * 60_000);
        expect(install.code, `npm install failed:\n${install.output}`).toBe(0);

        const build = await execNpm(['run', 'build'], projectDir, 2 * 60_000);
        expect(build.code, `npm run build failed:\n${build.output}`).toBe(0);

        for (const relPath of ['dist/main/index.js', 'dist/preload/index.js', 'dist/renderer/index.html']) {
          const info = await stat(join(projectDir, relPath));
          expect(info.isFile(), `expected ${relPath} to exist after build`).toBe(true);
        }
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
    10 * 60_000
  );
});

describe('electron-stackfold plugin — end-to-end through the orchestrator (in-memory ports)', () => {
  it('scaffolds the Tier-1 file set through the full Template Method pipeline', async () => {
    const written = new Map<string, string>();
    const commands: string[] = [];

    const result = await runPlugin(plugin, '/work/app', {
      prompter: { ask: async () => ({ appName: 'Demo App', description: 'd', author: '' }) },
      fileWriter: {
        ensureEmptyDir: async () => {},
        writeFile: async (p, c) => {
          written.set(p, c.toString());
        },
        readFile: async (p) => written.get(p),
        overwriteFile: async (p, c) => {
          written.set(p, c);
        },
      },
      processRunner: {
        run: async (cmd, args, opts) => {
          commands.push(`${opts?.cwd}: ${[cmd, ...args].join(' ')}`);
        },
      },
    });

    expect(result.filesWritten).toEqual(TIER1_PATHS.filter((p) => p !== 'LICENSE'));
    expect(JSON.parse(written.get('/work/app/package.json') ?? '').name).toBe('demo-app');
    expect(commands).toEqual(['/work/app: git init']);
  });
});
