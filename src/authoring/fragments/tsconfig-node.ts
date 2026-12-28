import { file } from '../builder.js';
import type { FragmentFactory } from '../fragment.js';
import { assertNoTemplateSyntax } from './literals.js';

export interface TsconfigNodeFragmentProps {
  /** JSON Logic gate for the `tsconfig.json` file. */
  when?: unknown;
  /** ECMAScript version, for example `ES2023`. Sets both `target` and `lib`. */
  target: string;
  /** Global type packages. Default: `['node']`. */
  types?: string[];
  /** Files to compile. Default: every `.ts` file under `src/`. */
  include?: string[];
  /** Default: true. */
  noUncheckedIndexedAccess?: boolean;
  /** Default: false. */
  sourceMap?: boolean;
}

/**
 * Writes a strict `tsconfig.json` for a Node project that compiles `src/` to
 * `dist/` as `NodeNext` modules. An option that is off is left out of the file.
 */
export const tsconfigNodeFragment: FragmentFactory<TsconfigNodeFragmentProps> = ({
  when,
  target,
  types = ['node'],
  include = ['src/**/*.ts'],
  noUncheckedIndexedAccess = true,
  sourceMap = false,
}) => {
  assertNoTemplateSyntax('tsconfigNodeFragment', 'target', [target]);
  assertNoTemplateSyntax('tsconfigNodeFragment', 'types', types);
  assertNoTemplateSyntax('tsconfigNodeFragment', 'include', include);

  const config = {
    compilerOptions: {
      target,
      lib: [target],
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      outDir: 'dist',
      rootDir: 'src',
      strict: true,
      ...(noUncheckedIndexedAccess ? { noUncheckedIndexedAccess } : {}),
      types,
      esModuleInterop: true,
      forceConsistentCasingInFileNames: true,
      skipLibCheck: true,
      ...(sourceMap ? { sourceMap } : {}),
    },
    include,
  };

  return { questions: [], steps: [file('tsconfig.json', `${JSON.stringify(config, null, 2)}\n`, { when })] };
};
