import { file } from '../builder.js';
import type { FragmentFactory } from '../fragment.js';
import { assertNoTemplateSyntax, toSingleQuoted } from './literals.js';

export interface VitestNodeFragmentProps {
  /** JSON Logic gate for the `vitest.config.ts` file. */
  when?: unknown;
  /** Glob patterns of the test files. */
  include: string[];
  /** Let `vitest run` succeed when no test file matches. Default: false. */
  passWithNoTests?: boolean;
}

/** Writes a `vitest.config.ts` for tests that run in Node. The plugin declares the `vitest` dependency itself. */
export const vitestNodeFragment: FragmentFactory<VitestNodeFragmentProps> = ({ when, include, passWithNoTests = false }) => {
  assertNoTemplateSyntax('vitestNodeFragment', 'include', include);

  const content = [
    "import { defineConfig } from 'vitest/config';",
    '',
    'export default defineConfig({',
    '  test: {',
    "    environment: 'node',",
    `    include: [${include.map(toSingleQuoted).join(', ')}],`,
    ...(passWithNoTests ? ['    passWithNoTests: true,'] : []),
    '  },',
    '});',
    '',
  ].join('\n');

  return { questions: [], steps: [file('vitest.config.ts', content, { when })] };
};
