/**
 * `plugin-scaffold`: creates a standalone stackfold plugin that needs no
 * checkout of this repository. The generated files import the authoring API
 * from the installed `stackfold` package. Its sibling `plugin-builder` is the
 * one that adds a plugin to this repository itself.
 *
 * The target directory is the new plugin's root, and it can have any name: it
 * does not have to match `pluginId`. Both hooks run in it (`cwd: 'target'`):
 *   - `postWrite` compiles the new `scaffold.ts` with `stackfold scaffold
 *     synth .`. A plugin without its `scaffold.json` is not a usable result,
 *     and this is the stage whose failure rolls the written files back.
 *   - `postInit` prints the `stackfold plugin register` command to run next.
 *
 * The generated `package.json` declares `stackfold` (a caret range at the
 * version of the running package) and `vitest`, because the generated
 * `scaffold.ts` and `scaffold.test.ts` import them.
 *
 * The questions use declarative `constraints`, shared with `plugin-builder`.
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
      'then prints the exact `stackfold plugin register` command to run next. Run ' +
      '`stackfold init plugin-scaffold <directory>`: the plugin is created in that directory, which can have any name.',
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

  // Literal paths, unlike plugin-builder's pluginId-prefixed ones: the target
  // directory is the new plugin's root.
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
    postWrite: [step('runHookCommand', { command: 'stackfold', args: ['scaffold', 'synth', '.'], cwd: 'target' })],
    postInit: [
      // The path is read inside the script, which is a constant: nothing the user typed may become code.
      step('runHookCommand', {
        command: 'node',
        args: [
          '-e',
          `console.log('\\nNext: stackfold plugin register "' + require('path').join(process.cwd(), 'scaffold.json') + '"\\n')`,
        ],
        cwd: 'target',
      }),
    ],
  },
});
