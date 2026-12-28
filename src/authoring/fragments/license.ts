import { authorConstraints } from '../../core/validation.js';
import { file, step } from '../builder.js';
import type { FragmentFactory } from '../fragment.js';
import { loadTemplate } from '../templateLoader.js';

export interface LicenseFragmentProps {
  /**
   * JSON Logic gate for the LICENSE file. Inside it, `author` is this
   * fragment's own question (or whatever `inputs` wires it to), so
   * `{ '!!': { var: 'author' } }` skips a LICENSE without a holder.
   */
  when?: unknown;
}

/**
 * Writes an MIT `LICENSE`.
 *
 * Asks for `author`, unless the plugin wires its own question with
 * `inputs: { author: '<question id>' }`. The current year is derived in
 * `hooks.preInit`, so the plugin that mounts this fragment must also include
 * the mounted `hooks`. That derivation is not gated by `when`: `when` may
 * depend on an answer that a later hook derives, and an unused year is harmless.
 *
 * `author` is written as typed: a LICENSE is plain text, there is nothing to escape.
 */
export const licenseFragment: FragmentFactory<LicenseFragmentProps> = ({ when }) => ({
  questions: [
    {
      id: 'author',
      message: 'Author (copyright holder of the MIT LICENSE)',
      type: 'input',
      default: '',
      constraints: authorConstraints,
    },
  ],
  steps: [file('LICENSE', loadTemplate(import.meta.dirname, 'templates/license.hbs'), { when })],
  hooks: {
    // `current-year` ignores `from`, but the action requires one.
    preInit: [step('deriveAnswer', { from: 'author', to: 'year', transform: 'current-year' })],
  },
});
