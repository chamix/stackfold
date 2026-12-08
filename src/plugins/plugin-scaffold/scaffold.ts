/**
 * `plugin-scaffold` — external-plugin-authoring meta-plugin (ARCH-003
 * Decision 3, `.agents/specs/arch-003-external-plugin-authoring.md`).
 * `stackfold init plugin-scaffold <pluginId>` scaffolds a brand-new,
 * standalone stackfold plugin that needs no `stackfold` repo checkout at
 * all — unlike its sibling `plugin-builder`
 * (`src/plugins/plugin-builder/scaffold.ts`), which is a deliberate
 * self-extension tool scoped to the `stackfold` monorepo itself (it shells
 * out to `npx tsx src/cli/index.ts` and `patchFile`s `stackfold`'s own
 * `src/cli/index.ts`), this plugin's generated output imports the
 * TS-authoring DSL from the installed `stackfold` package's public
 * `"stackfold/authoring"` subpath (ARCH-003 Decision 2), never a relative
 * monorepo path, and patches nothing — there is no `stackfold`-internal
 * file to patch for an external plugin. Its final `postInit` step prints
 * the exact `stackfold plugin register` command the author runs next.
 *
 * Convention (same one `plugin-builder` already establishes for its own
 * use case — "Intended to be run from the root of a stackfold checkout" —
 * generalized here for an arbitrary author, with no repo-root assumption):
 * run `stackfold init plugin-scaffold <pluginId>` from whatever directory
 * the new plugin's own folder should be created in, using `<pluginId>`
 * itself as the target directory argument. The orchestrator's `targetDir`
 * (`resolve(cwd, directory)`, `cli/commands/init.ts`) then becomes exactly
 * the new plugin's own root. This is required, not optional:
 * `postInit`/`preInit`/`postWrite` hooks (`core/orchestrator.ts`'s
 * `runHooks()`) never receive `targetDir` at all — only `ports`/`answers`
 * — so the only way this plugin's `postInit` hook can run `stackfold
 * scaffold synth` against the right directory is by using `{{pluginId}}`
 * itself as a path relative to the real invoking process's cwd
 * (`runHookCommand`'s own documented "never `targetDir`, always the real
 * invoking process's cwd" semantics — `core/authoring.ts`'s
 * `runHookCommand` header comment), the exact mechanism `plugin-builder`
 * already relies on for its own `src/plugins/<pluginId>` convention, here
 * without the `src/plugins/` prefix since an external author has no such
 * tree.
 *
 * `postWrite` hook (review_report.md Blocking finding, ARCH-003 follow-up):
 * a fail-fast guard for the directory-argument/pluginId coupling above.
 * `HookPorts`/`HookHandler` (`core/types.ts`) never hand a hook `targetDir`
 * at all — confirmed empirically, not assumed — so no hook stage can see
 * the real directory argument directly; `preInit` runs before any file
 * exists either way, so it cannot distinguish a match from a mismatch.
 * `postWrite` is the earliest stage at which the mismatch *is* observable:
 * once files are written, the just-written `scaffold.ts` really is at
 * `<real cwd>/<directory argument>/scaffold.ts`, so checking for it at
 * `<real cwd>/<pluginId>/scaffold.ts` — the exact path the synth
 * step that follows it is about to assume — tells the two cases apart. Implemented
 * as a tiny `node -e` check via the same `runHookCommand` vocabulary
 * `postInit` already uses (never a new `core/authoring.ts` action — out of
 * this task's scope), so a mismatch fails with a clear, actionable message
 * instead of the synth step's confusing "Cannot find module" error.
 *
 * `postWrite` hook order: (1) the guard above; (2) `runHookCommand` →
 * `stackfold scaffold synth <pluginId>` against the real invoking process's
 * cwd — safe to resolve correctly from anywhere now that ARCH-003
 * Decision 1 anchors `synth()`'s output path to the compiled `scaffold.ts`'s
 * own directory, never `process.cwd()`. The synth step lives in `postWrite`
 * (not `postInit`) because a plugin without its `scaffold.json` is not a
 * usable result: `postWrite` is the stage the orchestrator rolls back, so a
 * failing synth leaves no half-made plugin (the target directory itself is
 * kept; `--keep-on-failure` keeps the files). `postInit` has no rollback and
 * keeps only a `runHookCommand` that prints the exact `stackfold plugin
 * register <pluginId>/scaffold.json` command for the author to run next.
 *
 * The generated `package.json` declares `stackfold` (a caret range at the
 * version of the running package, read once from its own `package.json`
 * relative to this module, never `process.cwd()`) and `vitest`, because the
 * generated `scaffold.ts` and `scaffold.test.ts` import both.
 *
 * The 4 questions and their constraints are identical to `plugin-builder`'s
 * own (same reused, hoisted `QuestionConstraints` constants — SYNTH-002 D5,
 * `.agents/specs/synth-002-declarative-validation.md` — rather than a
 * second, parallel definition). Declarative `constraints` (not a `validate`
 * closure) survive `scaffold synth` into this plugin's own `scaffold.json`
 * (which this file — unlike `plugin-builder` — has none committed of its
 * own; its generated end-user plugin's `scaffold.json` is a different file
 * entirely, written per-registration).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineScaffold, step } from '../../authoring/builder.js';
import { loadTemplate } from '../../authoring/templateLoader.js';
import {
  authorConstraints,
  descriptionConstraints,
  pluginIdConstraints,
  pluginIdSchema,
} from '../../core/validation.js';

export { pluginIdSchema };

export const DEFAULT_PLUGIN_ID = 'my-plugin';
export const DEFAULT_DISPLAY_NAME = 'My Plugin';
export const DEFAULT_PLUGIN_DESCRIPTION = 'A stackfold plugin.';
export const DEFAULT_AUTHOR = '';

/**
 * The 4 sibling `.hbs` templates loaded here, once, at module-evaluation
 * time (same convention every other `scaffold.ts`'s own `loadTemplate()`
 * calls already use): the generated plugin's own
 * `templates/readme.md.hbs`, `scaffold.ts`, `scaffold.test.ts`, and
 * `package.json`. Each is Handlebars-rendered against plugin-scaffold's
 * *own* answers (`writeFile`'s existing `content` mechanism,
 * `core/authoring.ts`) when `buildBlueprint()` runs below — the
 * `{{pluginId}}`/`{{displayName}}`/`{{description}}` placeholders inside
 * each one are substituted at that point, so the generated plugin's own
 * files land on disk with those values already literal.
 */
const README_TEMPLATE = loadTemplate(import.meta.dirname, 'templates/readme.md.hbs');
const SCAFFOLD_TS_TEMPLATE = loadTemplate(import.meta.dirname, 'templates/scaffold.ts.hbs');
const SCAFFOLD_TEST_TS_TEMPLATE = loadTemplate(import.meta.dirname, 'templates/scaffold.test.ts.hbs');

/**
 * Caret range at the version of the running `stackfold` package. This module
 * sits at `<root>/{src,dist}/plugins/plugin-scaffold`, so `<root>/package.json`
 * is three levels up in both layouts (repo checkout and installed tarball).
 */
const STACKFOLD_RANGE_TOKEN = '__STACKFOLD_RANGE__';
const STACKFOLD_RANGE = `^${
  (JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'package.json'), 'utf8')) as { version: string }).version
}`;
const PACKAGE_JSON_TEMPLATE = loadTemplate(import.meta.dirname, 'templates/package.json.hbs').replaceAll(
  STACKFOLD_RANGE_TOKEN,
  STACKFOLD_RANGE
);

export default defineScaffold({
  id: 'plugin-scaffold',
  description:
    'Scaffolds a standalone stackfold plugin that needs no repository checkout: a TypeScript scaffold.ts ' +
    'using the "stackfold/authoring" API, compiled with `stackfold scaffold synth`. Prints the ' +
    '`stackfold plugin register` command to run next.',
  help: {
    name: 'Plugin Scaffold',
    details:
      'Generates a standalone stackfold plugin: a TypeScript scaffold.ts plus sibling .hbs templates and its ' +
      'own package.json ("type": "module"), importing the authoring API from the installed "stackfold" ' +
      'package — no repository checkout needed. Compiles its scaffold.json with `stackfold scaffold synth`, ' +
      'then prints the exact `stackfold plugin register` command to run next. Run `stackfold init plugin-scaffold <pluginId>` from the directory the new plugin should be ' +
      'created in (its own root ends up being exactly that directory).',
  },

  questions: [
    {
      id: 'pluginId',
      message: 'Plugin id (kebab-case, e.g. "my-cool-plugin")',
      type: 'input',
      default: DEFAULT_PLUGIN_ID,
      constraints: pluginIdConstraints,
    },
    {
      id: 'displayName',
      message: 'Display name (shown in `stackfold list`/`info`)',
      type: 'input',
      default: DEFAULT_DISPLAY_NAME,
      constraints: descriptionConstraints,
    },
    {
      id: 'description',
      message: 'Short description (shown in listings)',
      type: 'input',
      default: DEFAULT_PLUGIN_DESCRIPTION,
      constraints: descriptionConstraints,
    },
    {
      id: 'author',
      message: 'Author',
      type: 'input',
      default: DEFAULT_AUTHOR,
      constraints: authorConstraints,
    },
  ],

  // Literal paths (unlike plugin-builder's pluginId-prefixed ones): this
  // plugin's own `targetDir` IS the new plugin's root (see this module's
  // header comment on the required directory-argument convention), so
  // every generated file lands directly at the top level, no pluginId
  // prefix needed.
  steps: [
    step('writeFile', { path: 'templates/readme.md.hbs', content: README_TEMPLATE }),
    step('writeFile', {
      path: 'scaffold.ts',
      content: SCAFFOLD_TS_TEMPLATE,
      // Same apostrophe-escaping fix as plugin-builder's own scaffold.ts
      // step (review_report.md Blocking #2, Task 042): displayName/
      // description are ordinary free text interpolated into single-quoted
      // TS string literals; an apostrophe would otherwise produce an
      // unterminated string literal. pluginId needs no escaping — its own
      // kebab-case schema already excludes apostrophes.
      jsEscapeKeys: ['displayName', 'description'],
    }),
    step('writeFile', { path: 'scaffold.test.ts', content: SCAFFOLD_TEST_TS_TEMPLATE }),
    step('writeFile', { path: 'package.json', content: PACKAGE_JSON_TEMPLATE }),
  ],

  hooks: {
    postWrite: [
      // Fail-fast guard — see this module's header comment ("postWrite
      // hook"). Checks for "<real cwd>/<pluginId>/scaffold.ts"; if absent,
      // the directory argument given to `stackfold init plugin-scaffold
      // <dir>` did not match the `pluginId` answer, and the process exits
      // non-zero with a clear, actionable message (surfaced as a
      // `HookError` by `core/orchestrator.ts`, same as any other failed
      // `postWrite` handler) instead of letting `postInit`'s synth step
      // fail with a confusing "Cannot find module" error.
      step('runHookCommand', {
        command: 'node',
        args: [
          '-e',
          {
            cat: [
              "const fs=require('fs');const path=require('path');const id='",
              { var: 'pluginId' },
              "';const p=path.join(process.cwd(), id, 'scaffold.ts');if(!fs.existsSync(p)){console.error('plugin-scaffold: expected to find \"'+p+'\" after writing files, but it is missing. This means the init directory argument did not match the pluginId answer (\"'+id+'\"). Re-run: stackfold init plugin-scaffold '+id);process.exit(1);}",
            ],
          },
        ],
      }),
      // (2) Synth the just-written scaffold.ts into its canonical
      // scaffold.json — against the real cwd of the invoking process
      // (never targetDir, see this module's header comment), via the
      // bare installed `stackfold` binary (PATH/npx resolution), never
      // `npx tsx src/cli/index.ts` (that invocation style is
      // plugin-builder's self-extension-only mechanism). Safe now that
      // ARCH-003 Decision 1 makes synth()'s output path correct for an
      // arbitrary outDir. Kept after the guard (index 0) and in `postWrite`
      // so a failure rolls the written files back.
      step('runHookCommand', {
        command: 'stackfold',
        args: ['scaffold', 'synth', { var: 'pluginId' }],
      }),
    ],
    postInit: [
      // No file to patch — print the exact next command instead.
      step('runHookCommand', {
        command: 'node',
        args: [
          '-e',
          {
            cat: ["console.log('\\nNext: stackfold plugin register ", { var: 'pluginId' }, "/scaffold.json\\n')"],
          },
        ],
      }),
    ],
  },
});
