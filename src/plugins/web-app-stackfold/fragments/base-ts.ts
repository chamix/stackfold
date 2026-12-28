/**
 * `base-ts` fragment, ported to the Task 041 `FragmentFactory` shape
 * (SK-ADR-003) from the old `BlueprintFragment`-shaped
 * `src/plugins/web-app/fragments/base-ts.ts` (SK-ADR-001) — same per-file
 * strategy (`json-merge` for package.json, default `exclusive` for
 * tsconfig.json). The `.gitignore` and `LICENSE` it used to write come from
 * the official fragment catalog, mounted next to it in `../scaffold.ts`.
 *
 * No local questions (confirmed during Task 043 grounding — see
 * .agents/specs/043-electron-stackfold-web-app-reauthor.md §1 Decision B):
 * every value this fragment's templates need (`packageName`, `author`)
 * is a root-level answer — `packageName` derived via
 * `hooks.preInit`'s `deriveAnswer` steps, `author` asked directly — all
 * declared in `../scaffold.ts`. `mountFragment()`'s namespace rewrite is
 * therefore a structural no-op here (an empty `questions[]` means an empty
 * idMap), exercised anyway for consistency with the other 6 fragments this
 * plugin ports (Decision B).
 *
 * `props.when` (always `WHEN_SPA` — see `../scaffold.ts`) gates every step
 * here: `web-app-standalone-html`'s old flavor never composed this
 * fragment at all (SK-ADR-001's degenerate, zero-fragment-collision path)
 * — the new single-question `appType` design (Decision A option (c))
 * reproduces that exact exclusion via `ActionStep.when` instead of two
 * separate plugins.
 */
import { file, gitInit } from '../../../authoring/builder.js';
import { loadTemplate } from '../../../authoring/templateLoader.js';
import type { Fragment, FragmentFactory } from '../../../authoring/fragment.js';

const dir = import.meta.dirname;

const PACKAGE_JSON_TEMPLATE = loadTemplate(dir, '../templates/base-ts/package.json.hbs');
const TSCONFIG_TEMPLATE = loadTemplate(dir, '../templates/base-ts/tsconfig.json.hbs');

export interface BaseTsFragmentProps {
  /** `WHEN_SPA` from `../scaffold.ts` — true for every `appType` except `standalone-html`. */
  when: unknown;
}

export const baseTsFragment: FragmentFactory<BaseTsFragmentProps> = ({ when }): Fragment => ({
  questions: [],
  steps: [
    file('package.json', PACKAGE_JSON_TEMPLATE, {
      strategy: 'json-merge',
      when,
      // `description` and `author` are free text interpolated into a JSON string literal.
      jsonEscapeKeys: ['description', 'author'],
    }),
    file('tsconfig.json', TSCONFIG_TEMPLATE, { when }),
    gitInit({ when }),
  ],
});
