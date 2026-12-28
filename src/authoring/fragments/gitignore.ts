import { file } from '../builder.js';
import type { FragmentFactory } from '../fragment.js';
import { loadTemplate } from '../templateLoader.js';
import { assertNoTemplateSyntax } from './literals.js';

export interface GitignoreFragmentProps {
  /** JSON Logic gate for the `.gitignore` file. */
  when?: unknown;
  /** Lines added after `node_modules/` and `dist/`, in this order. */
  extra?: string[];
}

/** Writes a `.gitignore` with the `append` strategy, so other contributors can add lines to it. */
export const gitignoreFragment: FragmentFactory<GitignoreFragmentProps> = ({ when, extra = [] }) => {
  assertNoTemplateSyntax('gitignoreFragment', 'extra', extra);

  const base = loadTemplate(import.meta.dirname, 'templates/gitignore.hbs');
  const content = base + extra.map((line) => `${line}\n`).join('');

  return { questions: [], steps: [file('.gitignore', content, { strategy: 'append', when })] };
};
