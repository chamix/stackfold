/**
 * Public entry point of the official fragment catalog, published as the
 * `stackfold/fragments` subpath. Mount these with `mountFragment()` from
 * `stackfold/authoring`.
 *
 * SemVer contract: the export names, their props, the ids of their questions
 * and derived answers, the files they write and each file's merge strategy.
 * The generated content is not part of it.
 *
 * Every fragment does one thing, never assumes an id of the plugin that
 * mounts it, applies `when` to all its steps and runs no command. Templates
 * are read when a fragment is used, not when this module is imported.
 */
export { gitignoreFragment, type GitignoreFragmentProps } from './gitignore.js';
export { licenseFragment, type LicenseFragmentProps } from './license.js';
export { tsconfigNodeFragment, type TsconfigNodeFragmentProps } from './tsconfig-node.js';
export { vitestNodeFragment, type VitestNodeFragmentProps } from './vitest-node.js';
