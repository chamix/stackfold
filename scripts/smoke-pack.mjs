#!/usr/bin/env node
/**
 * FIX-006 — packaging guard (G2-c). The one check that walks the exact
 * path a real `npm install stackfold` user takes: pack a real tarball,
 * install it into a brand-new sandbox (no repo `node_modules` involved),
 * then run the *installed* binary. `pack-manifest.test.ts` (vitest,
 * `tests/integration/`) checks the manifest without installing anything;
 * this script is the thing that actually proves the installed CLI
 * starts — the exact failure mode from the 2.6.0 incident
 * (`loadTemplate: template file not found` on every command, including
 * `--version`, because `plugin-builder` loads its templates eagerly).
 *
 * It also proves `stackfold scaffold synth` works from the installed
 * package (PKG-002): the tarball is packed once and installed into two
 * separate local sandboxes, `default` and `scripts-blocked`
 * (`--ignore-scripts`, so the "dependency install scripts did not run"
 * state is forced here and does not depend on this machine's npm
 * version). Each one runs `--version`, `list`, then synthesizes a fixture
 * `scaffold.ts` with a `validate` closure, registers the emitted
 * `scaffold.js` in the sandbox project and checks that `list` shows it.
 *
 * A third scenario, `global` (HALL-017), installs the same tarball with
 * `npm install -g <tarball> --prefix <tmp>` and drives the installed bin
 * from a work directory with no `node_modules` in any ancestor, which is
 * what a global or `npx` user has: `init plugin-scaffold <directory>` (whose
 * `postWrite` runs `stackfold scaffold synth` via PATH) must exit 0 and
 * leave `scaffold.json` in a directory whose name has a space and is not the
 * plugin id, then a fixture with a `validate` closure is
 * synthesized, its `scaffold.js` registered and `list` must show it. The generated
 * `package.json` is also read and must declare `devDependencies.stackfold` as
 * `^<packed version>`, `devDependencies.vitest` and `scripts.test` (declaration
 * only, nothing is installed). This
 * is the case where `stackfold/authoring` cannot resolve from the plugin's
 * own directory and must resolve against the running CLI. The prefix is set
 * explicitly.
 *
 * A fourth scenario, `npx`, runs `npx --yes --cache <tmp> --package=<tarball> --
 * stackfold init plugin-scaffold <id> ...` from its own work directory (no
 * `node_modules` above it) and requires exit 0 plus `scaffold.json`. It covers
 * the one thing `npx` adds over `global`: its temporary `.bin` on PATH, which
 * the `postInit` needs to find `stackfold`. It does not repeat `checkSynth`.
 *
 * Run via `npm run smoke:pack`. Called from `ci.yml` on every push/PR and
 * from `release.yml` after `npm test` and before `Publish`.
 *
 * Isolation rules (`.claude/project/testing.md`): a fresh per-run temp
 * root, `HOME`/`USERPROFILE` and npm's user and global config files pointed
 * at it, a `package.json` in it so npm does not take an ancestor's `.npmrc`
 * as project config, inherited `npm_config_*` dropped except the network
 * and cache settings (a registry that needs a token from the operator's
 * `.npmrc` therefore does not work here). Before packing, the real npm must
 * report those user and global config files and `ignore-scripts=false`.
 * Also: paths normalized with
 * `fs.realpathSync.native`, no symlinks/junctions, cleanup via
 * `fs.rm(..., { recursive: true, force: true, maxRetries: 10, retryDelay:
 * 100 })`.
 */
import { execa } from 'execa';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, parse, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST_DIR = join(REPO_ROOT, 'dist');

const SANDBOXES = [
  { label: 'default', installFlags: [], expectScriptsSkipped: false },
  { label: 'scripts-blocked', installFlags: ['--ignore-scripts'], expectScriptsSkipped: true },
];

const GLOBAL_LABEL = 'global';
const NPX_LABEL = 'npx';
const FIXTURE_ID = 'smoke-synth-fixture';

/**
 * Mounts an official fragment whose template is read from the installed package's `dist/`, and keeps a `validate`
 * closure, so the emitted `scaffold.js` imports both `stackfold/authoring` and `stackfold/fragments` when loaded.
 * The plain `license` namespace is on purpose: it must not collide with the ones the built-in plugins use.
 * The `\\n` below must reach the fixture file as the two characters backslash + n.
 */
const FIXTURE_SOURCE = [
  "import { defineScaffold, file, mountFragment, toValidate, pluginIdSchema } from 'stackfold/authoring';",
  "import { licenseFragment } from 'stackfold/fragments';",
  "const license = mountFragment(licenseFragment, {}, { namespace: 'license', inputs: { author: 'name' } });",
  'export default defineScaffold({',
  `  id: '${FIXTURE_ID}',`,
  "  description: 'smoke:pack synth fixture',",
  "  questions: [{ id: 'name', message: 'Name', type: 'input', validate: toValidate(pluginIdSchema) }],",
  "  steps: [file('README.md', '{{name}}\\n'), ...license.steps],",
  '  hooks: license.hooks,',
  '});',
  '',
].join('\n');

function log(step, message) {
  console.log(`\n[${step}] ${message}`);
}

/** execa merges `process.env` under `env` by default, which would bring back every variable `isolatedEnv` drops. */
const EXACT_ENV = { extendEnv: false };

/** Streams the child's output live and throws loudly (with full context, raw output included) on a non-zero exit. */
async function run(label, command, args, options) {
  console.log(`\n$ ${command} ${args.join(' ')}\n  (cwd: ${options.cwd})\n`);
  try {
    return await execa(command, args, { stdio: 'inherit', ...EXACT_ENV, ...options });
  } catch (err) {
    throw new Error(`[${label}] "${command} ${args.join(' ')}" failed:\n${err instanceof Error ? err.message : err}`);
  }
}

/** Runs a command, captures stdout, and throws with the raw captured output (not just the error message) on failure. */
async function runCaptured(label, command, args, options) {
  console.log(`\n$ ${command} ${args.join(' ')}\n  (cwd: ${options.cwd})\n`);
  try {
    const result = await execa(command, args, { ...EXACT_ENV, ...options });
    console.log(result.stdout);
    return result;
  } catch (err) {
    const stdout = err && typeof err === 'object' && 'stdout' in err ? err.stdout : '';
    const stderr = err && typeof err === 'object' && 'stderr' in err ? err.stderr : '';
    throw new Error(
      `[${label}] "${command} ${args.join(' ')}" failed.\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`
    );
  }
}

/** The operator's npm settings the children keep: what is needed to reach the network, nothing that changes what npm installs or runs. */
const KEPT_NPM_CONFIG = new Set(['registry', 'proxy', 'https_proxy', 'noproxy', 'cafile', 'cache']);

/**
 * Environment for every child process. Changing HOME is not enough: `npm run` exports `npm_config_*` variables (the
 * config file paths and already-resolved values such as `ignore_scripts`), and those win over any file. They are all
 * dropped, whatever their case, except KEPT_NPM_CONFIG. The plain `HTTP_PROXY`/`HTTPS_PROXY` variables are untouched.
 */
function isolatedEnv({ homeDir, userconfig, globalconfig }) {
  const inherited = Object.entries(process.env).filter(([key]) => {
    const setting = /^npm_config_(.*)$/i.exec(key)?.[1];
    // npm accepts both spellings of a setting: `https_proxy` and `https-proxy`.
    return setting === undefined || KEPT_NPM_CONFIG.has(setting.toLowerCase().replaceAll('-', '_'));
  });
  return {
    ...Object.fromEntries(inherited),
    HOME: homeDir,
    USERPROFILE: homeDir,
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
  };
}

/**
 * Premise of the whole run: with `env`, npm reads the run's own (absent) user and global config files and does not
 * skip install scripts. Asks the real npm, so a leak through any inherited setting fails here instead of ending green.
 */
async function assertNpmConfigIsolated({ cwd, env, userconfig, globalconfig }) {
  const { stdout } = await runCaptured('npm config', 'npm', ['config', 'get', 'userconfig', 'globalconfig', 'ignore-scripts'], { cwd, env });
  // One `key=value` line per requested key.
  const actual = Object.fromEntries(
    stdout.split(/\r?\n/).filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  );
  // `relative` compares case-insensitively and ignores the separator style on Windows.
  const isSamePath = (value, expected) => Boolean(value) && relative(expected, value) === '';
  const problems = [];
  if (!isSamePath(actual.userconfig, userconfig)) problems.push(`userconfig is "${actual.userconfig}", expected "${userconfig}"`);
  if (!isSamePath(actual.globalconfig, globalconfig)) problems.push(`globalconfig is "${actual.globalconfig}", expected "${globalconfig}"`);
  if (actual['ignore-scripts'] !== 'false') problems.push(`ignore-scripts is "${actual['ignore-scripts']}", expected "false"`);
  if (problems.length > 0) {
    throw new Error(`premise broken: npm is not isolated from the operator's configuration:\n  - ${problems.join('\n  - ')}`);
  }
  console.log("\n[npm config] premise holds: npm uses this run's own user and global config files and does not skip install scripts.");
}

/**
 * Premise of the `scripts-blocked` sandbox: esbuild's postinstall did not
 * run, so `bin/esbuild` is still the JS shim shipped in its tarball (the
 * postinstall swaps it for the native binary). It never does that swap on
 * Windows, so the file proves nothing there.
 */
async function assertEsbuildPostinstallDidNotRun(label, sandboxDir) {
  if (process.platform === 'win32') {
    console.log(`\n[${label}] premise check skipped on Windows: esbuild does not replace bin/esbuild there.`);
    return;
  }
  const binPath = join(sandboxDir, 'node_modules', 'esbuild', 'bin', 'esbuild');
  const head = (await readFile(binPath)).subarray(0, 2).toString('latin1');
  if (head !== '#!') {
    throw new Error(
      `[${label}] premise broken: "${binPath}" does not start with "#!", so esbuild's postinstall appears to have run`
    );
  }
  console.log(`\n[${label}] premise holds: esbuild's postinstall did not run (bin/esbuild is still the JS shim).`);
}

/**
 * Synthesizes the fixture with the installed CLI, registers the emitted module and checks that `list` shows it.
 * `cli(...args)` runs the installed CLI (with `cwd` as its working directory) and returns the captured result.
 */
async function checkSynth({ label, cwd, cli }) {
  const fixtureDir = join(cwd, 'fixture');
  await mkdir(fixtureDir);
  await writeFile(join(fixtureDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  await writeFile(join(fixtureDir, 'scaffold.ts'), FIXTURE_SOURCE, 'utf8');

  const synthResult = await cli('scaffold', 'synth', fixtureDir);
  const modulePath = join(fixtureDir, 'scaffold.js');
  const missingFiles = [join(fixtureDir, 'scaffold.json'), modulePath].filter((path) => !existsSync(path));
  if (missingFiles.length > 0) {
    throw new Error(
      `[${label}] "scaffold synth" exited 0 but did not write ${JSON.stringify(missingFiles)}.\n` +
        `--- stdout ---\n${synthResult.stdout}\n--- stderr ---\n${synthResult.stderr}`
    );
  }

  await cli('plugin', 'register', modulePath, '--project');

  const listResult = await cli('list');
  if (!listResult.stdout.includes(FIXTURE_ID)) {
    throw new Error(
      `[${label}] "stackfold list" does not show the registered "${FIXTURE_ID}".\n` +
        `--- stdout ---\n${listResult.stdout}\n--- stderr ---\n${listResult.stderr}`
    );
  }
}

/**
 * Throws if `dir` or any ancestor holds a `node_modules/stackfold`: the global scenario must not be able to
 * resolve `stackfold` upwards. (An unrelated `node_modules` in a shared temp dir is harmless and not checked.)
 */
function assertNoStackfoldAbove(label, dir) {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, 'node_modules', 'stackfold'))) {
      throw new Error(`[${label}] premise broken: "${join(current, 'node_modules', 'stackfold')}" exists above the work directory "${dir}"`);
    }
    if (current === parse(current).root) return;
  }
}

/**
 * HALL-017: installs the tarball globally (`--prefix`) and runs the authoring
 * loop from a work directory that cannot resolve `stackfold` by itself.
 */
async function checkGlobalInstall({ label, tmpRoot, tarballPath, env, expectedVersion }) {
  const prefixDir = join(tmpRoot, 'global-prefix');
  const workDir = join(tmpRoot, 'global-work');
  await mkdir(prefixDir);
  await mkdir(workDir);
  assertNoStackfoldAbove(label, workDir);

  log(label, 'Installing the packed tarball globally (npm install -g --prefix <tmp>)...');
  await run(`${label}: npm install -g`, 'npm', ['install', '-g', tarballPath, '--prefix', prefixDir, '--no-audit', '--no-fund'], {
    cwd: workDir,
    env,
  });

  // npm puts the global bin shim in <prefix>/bin on POSIX and directly in <prefix> (as stackfold.cmd) on Windows.
  const binDir = process.platform === 'win32' ? prefixDir : join(prefixDir, 'bin');
  const binPath = join(binDir, process.platform === 'win32' ? 'stackfold.cmd' : 'stackfold');
  if (!existsSync(binPath)) {
    throw new Error(`[${label}] expected the globally installed bin at "${binPath}", but it does not exist`);
  }
  // `plugin-scaffold`'s postInit runs the bare `stackfold` through PATH, so the global bin dir has to be on it.
  // Windows spells the variable `Path`, and a spread copy of `process.env` keeps that key: reading `env.PATH` would be
  // undefined, and writing a second `PATH` key would shadow the real one and drop node from the child's PATH. Reuse the
  // spelling the environment already has.
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const globalEnv = { ...env, [pathKey]: `${binDir}${delimiter}${env[pathKey] ?? ''}` };
  const cli = (...args) => runCaptured(`${label}: stackfold ${args.join(' ')}`, binPath, args, { cwd: workDir, env: globalEnv });

  log(label, 'Running the globally installed binary: "init plugin-scaffold" from a directory with no node_modules above it...');
  const pluginId = 'smoke-global-plugin';
  // Not the plugin id, and with a space: the directory can have any name.
  const pluginDirName = 'smoke global folder';
  const answers = {
    pluginId,
    displayName: 'Smoke Global Plugin',
    description: 'smoke:pack global install scenario',
    author: 'smoke:pack',
  };
  const initResult = await cli(
    'init',
    'plugin-scaffold',
    pluginDirName,
    '--no-open',
    ...Object.entries(answers).flatMap(([key, value]) => ['--answer', `${key}=${value}`])
  );
  const scaffoldJsonPath = join(workDir, pluginDirName, 'scaffold.json');
  if (!existsSync(scaffoldJsonPath)) {
    throw new Error(
      `[${label}] "init plugin-scaffold" exited 0 but did not write "${scaffoldJsonPath}".\n` +
        `--- stdout ---\n${initResult.stdout}\n--- stderr ---\n${initResult.stderr}`
    );
  }

  // The generated package.json must declare what the generated files import: `stackfold` at a caret range of the
  // packed version (declaration only: nothing is installed, the new version may not be in the registry yet),
  // `vitest`, and a `test` script.
  const generatedPackageJson = JSON.parse(await readFile(join(workDir, pluginDirName, 'package.json'), 'utf8'));
  const declaredStackfold = generatedPackageJson.devDependencies?.stackfold;
  if (
    declaredStackfold !== `^${expectedVersion}` ||
    typeof generatedPackageJson.devDependencies?.vitest !== 'string' ||
    typeof generatedPackageJson.scripts?.test !== 'string'
  ) {
    throw new Error(
      `[${label}] the generated package.json must declare devDependencies.stackfold === "^${expectedVersion}", ` +
        `devDependencies.vitest and scripts.test, got:
${JSON.stringify(generatedPackageJson, null, 2)}`
    );
  }

  log(label, 'Running the globally installed binary: "scaffold synth", "plugin register" and "list" for a plugin with a validate closure...');
  await checkSynth({ label, cwd: workDir, cli });
}

/**
 * The `npx` path: runs `init plugin-scaffold` through `npx --package=<tarball>` from a work
 * directory that cannot resolve `stackfold` by itself. What `npx` adds over `global` is that it puts its
 * temporary `.bin` on PATH, which is what lets the `postInit` find the bare `stackfold`. `npx <path.tgz>` alone
 * does not work (the `.tgz` is treated as an executable), so `--package` is required. The npm cache is explicit
 * and inside `tmpRoot`: on Windows it lives under LOCALAPPDATA, not HOME, so isolating HOME is not enough.
 */
async function checkNpx({ label, tmpRoot, tarballPath, env }) {
  const workDir = join(tmpRoot, 'npx-work');
  const cacheDir = join(tmpRoot, 'npx-cache');
  await mkdir(workDir);
  await mkdir(cacheDir);
  assertNoStackfoldAbove(label, workDir);

  log(label, 'Running "init plugin-scaffold" through npx --package=<tarball> from a directory with no node_modules above it...');
  const pluginId = 'smoke-npx-plugin';
  const answers = {
    pluginId,
    displayName: 'Smoke Npx Plugin',
    description: 'smoke:pack npx scenario',
    author: 'smoke:pack',
  };
  const initResult = await runCaptured(
    `${label}: npx stackfold init plugin-scaffold`,
    'npx',
    [
      '--yes',
      '--cache',
      cacheDir,
      `--package=${tarballPath}`,
      '--',
      'stackfold',
      'init',
      'plugin-scaffold',
      pluginId,
      '--no-open',
      ...Object.entries(answers).flatMap(([key, value]) => ['--answer', `${key}=${value}`]),
    ],
    { cwd: workDir, env }
  );
  const scaffoldJsonPath = join(workDir, pluginId, 'scaffold.json');
  if (!existsSync(scaffoldJsonPath)) {
    throw new Error(
      `[${label}] "npx stackfold init plugin-scaffold" exited 0 but did not write "${scaffoldJsonPath}".\n` +
        `--- stdout ---\n${initResult.stdout}\n--- stderr ---\n${initResult.stderr}`
    );
  }
}

/** Installs the tarball into a fresh sandbox under `tmpRoot` and runs every check against that installation. */
async function checkInstalled({ label, installFlags, expectScriptsSkipped, tmpRoot, tarballPath, env, expectedVersion, pluginIds }) {
  const sandboxDir = join(tmpRoot, `sandbox-${label}`);
  await mkdir(sandboxDir);

  log(label, 'Installing the packed tarball into a brand-new sandbox (no repo node_modules involved)...');
  await writeFile(
    join(sandboxDir, 'package.json'),
    JSON.stringify({ name: 'stackfold-smoke-pack-sandbox', private: true }),
    'utf8'
  );
  await run(`${label}: npm install`, 'npm', ['install', tarballPath, '--no-audit', '--no-fund', ...installFlags], {
    cwd: sandboxDir,
    env,
  });
  if (expectScriptsSkipped) {
    await assertEsbuildPostinstallDidNotRun(label, sandboxDir);
  }

  const cliEntry = join(sandboxDir, 'node_modules', 'stackfold', 'dist', 'cli', 'index.js');
  if (!existsSync(cliEntry)) {
    throw new Error(`[${label}] expected the installed CLI entry point at "${cliEntry}", but it does not exist`);
  }

  log(label, 'Running the installed binary: "--version" and "list"...');
  const versionResult = await runCaptured(`${label}: stackfold --version`, 'node', [cliEntry, '--version'], {
    cwd: sandboxDir,
    env,
  });
  const printedVersion = versionResult.stdout.trim();
  if (printedVersion !== expectedVersion) {
    throw new Error(`[${label}] expected "stackfold --version" to print "${expectedVersion}", got "${printedVersion}"`);
  }

  const listResult = await runCaptured(`${label}: stackfold list`, 'node', [cliEntry, 'list'], { cwd: sandboxDir, env });
  const missingFromList = pluginIds.filter((id) => !listResult.stdout.includes(id));
  if (missingFromList.length > 0) {
    throw new Error(
      `[${label}] "stackfold list" is missing built-in plugin id(s) ${JSON.stringify(missingFromList)}.\n--- stdout ---\n${listResult.stdout}`
    );
  }

  log(label, 'Running the installed binary: "scaffold synth", "plugin register" and "list"...');
  const cli = (...args) =>
    runCaptured(`${label}: stackfold ${args.join(' ')}`, 'node', [cliEntry, ...args], { cwd: sandboxDir, env });
  await checkSynth({ label, cwd: sandboxDir, cli });
}

async function main() {
  if (!existsSync(DIST_DIR)) {
    throw new Error(`smoke:pack requires a built dist/ — run "npm run build" first (expected to find: ${DIST_DIR})`);
  }

  const { version: expectedVersion } = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'));

  // Built-in plugin ids, derived from dist/plugins/* — never hardcoded, so
  // a future plugin is covered automatically (functional_domain.md
  // invariant 5).
  const pluginIds = (await readdir(join(DIST_DIR, 'plugins'), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (pluginIds.length === 0) {
    throw new Error(`expected at least one built-in plugin under ${join(DIST_DIR, 'plugins')}, found none`);
  }

  const tmpRootRaw = await mkdtemp(join(tmpdir(), 'stackfold-smoke-pack-'));
  const tmpRoot = realpathSync.native(tmpRootRaw);
  const homeDir = join(tmpRoot, 'home');
  const packDestination = join(tmpRoot, 'pack');
  await mkdir(homeDir, { recursive: true });
  await mkdir(packDestination, { recursive: true });

  // npm also reads the `.npmrc` of the nearest ancestor holding a `package.json` or `node_modules`, and on Windows the
  // temp dir is below the operator's home. This makes the temp root that ancestor for every directory of the run.
  await writeFile(join(tmpRoot, 'package.json'), '{"private":true}', 'utf8');

  // Neither file exists: npm treats a missing config file as empty.
  const userconfig = join(homeDir, '.npmrc');
  const globalconfig = join(tmpRoot, 'global-npmrc');
  const env = isolatedEnv({ homeDir, userconfig, globalconfig });

  try {
    log('npm config', "Checking that npm is isolated from the operator's configuration...");
    await assertNpmConfigIsolated({ cwd: tmpRoot, env, userconfig, globalconfig });

    log('pack', 'Packing this repo into a real tarball (no network, no doubles)...');
    await run('npm pack', 'npm', ['pack', '--pack-destination', packDestination], { cwd: REPO_ROOT, env });
    const tarballs = (await readdir(packDestination)).filter((name) => name.endsWith('.tgz'));
    if (tarballs.length !== 1) {
      throw new Error(`expected exactly one .tgz in ${packDestination}, found: ${JSON.stringify(tarballs)}`);
    }
    const tarballPath = join(packDestination, tarballs[0]);

    for (const sandbox of SANDBOXES) {
      await checkInstalled({ ...sandbox, tmpRoot, tarballPath, env, expectedVersion, pluginIds });
    }

    await checkGlobalInstall({ label: GLOBAL_LABEL, tmpRoot, tarballPath, env, expectedVersion });

    await checkNpx({ label: NPX_LABEL, tmpRoot, tarballPath, env });

    console.log(
      `\n✔ smoke:pack: the installed tarball starts, lists every built-in plugin and runs "scaffold synth" (sandboxes: ${SANDBOXES.map((s) => s.label).join(', ')}), ` +
        `a global install runs "init plugin-scaffold" and registers a plugin with validate closures (scenario: ${GLOBAL_LABEL}), ` +
        `and "npx --package=<tarball>" runs "init plugin-scaffold" (scenario: ${NPX_LABEL}). Four scenarios in total.`
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch((err) => {
  console.error('\nsmoke:pack failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
