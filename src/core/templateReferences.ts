/**
 * Finds the placeholders a scaffold's `writeFile` templates read that nothing
 * provides. Handlebars writes those as empty text without a word, so this is
 * the only place where a typo, or a `{{` meant literally, can be noticed.
 *
 * Pure, and never throws: `plugin register` calls it with definitions whose
 * shape nobody has checked, and that can even throw when read (a getter). It
 * gives no opinion where a name may not come from the answers (the body of
 * `#each`/`#with` and of a `{{#name}}` section, `../x`, `@data`, `this`, block
 * parameters, partials).
 */
import Handlebars from 'handlebars';
import type { ScaffoldDefinition } from './authoring.js';

/** One generated file with unknown placeholders, or with a template that does not compile. */
export type PlaceholderProblem = { path: string; names: string[] } | { path: string; reason: string };

export function findPlaceholderProblems(definition: ScaffoldDefinition): PlaceholderProblem[] {
  // Without all the known names, any other could be one of them.
  const known = attempt(() => knownNames(definition));
  const problems: PlaceholderProblem[] = [];
  const unknownByPath = new Map<string, string[]>();

  for (const { path, content } of readTemplates(definition)) {
    let references: string[];
    try {
      // `parse` alone accepts a few templates that the compiler then rejects.
      Handlebars.precompile(content);
      references = referencedNames(content);
    } catch (err) {
      problems.push({ path, reason: firstLine(err) });
      continue;
    }

    if (known === undefined) continue;
    for (const name of references) {
      if (known.has(name)) continue;
      let names = unknownByPath.get(path);
      if (names === undefined) {
        names = [];
        unknownByPath.set(path, names);
        problems.push({ path, names });
      }
      if (!names.includes(name)) names.push(name);
    }
  }

  return problems;
}

/** The `writeFile` steps. One that cannot be read is left out, without losing the others. */
function readTemplates(definition: ScaffoldDefinition): { path: string; content: string }[] {
  const templates = attempt(() => {
    const steps = asArray(asRecord(definition).steps);
    return Array.from({ length: steps.length }, (_, index) =>
      attempt(() => {
        const [params] = paramsOf([steps[index]], 'writeFile');
        const content = params?.content;
        return typeof content === 'string' ? { path: pathLabel(params?.path), content } : undefined;
      })
    );
  });
  return (templates ?? []).filter((template) => template !== undefined);
}

/** Question ids, plus what `preInit` derives. Later hooks run once the files are already rendered. */
function knownNames(definition: ScaffoldDefinition): Set<string> {
  const { questions, hooks } = asRecord(definition);
  const ids = asArray(questions).map((question) => asRecord(question).id);
  // The `deriveAnswer` schema trims `to` before using it.
  const derived = paramsOf(asRecord(hooks).preInit, 'deriveAnswer').map(({ to }) => (typeof to === 'string' ? to.trim() : to));
  return new Set([...ids, ...derived].filter((name) => typeof name === 'string'));
}

function paramsOf(steps: unknown, action: string): Record<string, unknown>[] {
  return asArray(steps)
    .map(asRecord)
    .filter((step) => step.action === action)
    .map((step) => asRecord(step.params));
}

// ---------------------------------------------------------------------------
// Template walk
// ---------------------------------------------------------------------------

/** Handlebars' own helpers. No other helper is ever registered. */
const BUILT_IN_HELPERS: ReadonlySet<string> = new Set(['if', 'unless', 'each', 'with', 'lookup', 'log']);

/** What a mustache, a block and a subexpression have in common. */
interface Call {
  path: hbs.AST.Expression;
  params: hbs.AST.Expression[];
  hash?: hbs.AST.Hash;
}

/** Every top-level name `template` reads from the answers, in order of appearance, repeated or not. */
function referencedNames(template: string): string[] {
  const names: string[] = [];

  function visitProgram(program: hbs.AST.Program | undefined, outerBlockParams: readonly string[]): void {
    if (program === undefined) return;
    const blockParams = [...outerBlockParams, ...(program.blockParams ?? [])];
    for (const statement of program.body) {
      if (statement.type === 'MustacheStatement') visitCall(statement as hbs.AST.MustacheStatement, blockParams);
      else if (statement.type === 'BlockStatement') visitBlock(statement as hbs.AST.BlockStatement, blockParams);
    }
  }

  function visitBlock(block: hbs.AST.BlockStatement, blockParams: readonly string[]): void {
    visitCall(block, blockParams);
    const helper = helperName(block);
    // Only these two render their body with the same context they were given.
    if (helper === 'if' || helper === 'unless') visitProgram(block.program, blockParams);
    // `{{else}}` keeps the outer context, except in a helper nobody knows.
    if (helper === undefined || BUILT_IN_HELPERS.has(helper)) visitProgram(block.inverse, blockParams);
  }

  function visitCall(call: Call, blockParams: readonly string[]): void {
    if (helperName(call) === undefined) visitExpression(literalAsPath(call.path), blockParams);
    for (const param of call.params) visitExpression(param, blockParams);
    for (const pair of call.hash?.pairs ?? []) visitExpression(pair.value, blockParams);
  }

  function visitExpression(expression: hbs.AST.Expression, blockParams: readonly string[]): void {
    if (expression.type === 'SubExpression') {
      visitCall(expression as hbs.AST.SubExpression, blockParams);
    } else if (expression.type === 'PathExpression') {
      const path = expression as hbs.AST.PathExpression;
      const name = path.parts[0];
      if (name === undefined || path.data || path.depth > 0 || isScoped(path) || blockParams.includes(name)) return;
      names.push(name);
    }
  }

  visitProgram(Handlebars.parse(template), []);
  return names;
}

/** The helper a call runs, or `undefined` when it only reads a value. With arguments, any name is a helper. */
function helperName({ path, params, hash }: Call): string | undefined {
  const { original } = path as hbs.AST.PathExpression;
  if (params.length > 0 || hash !== undefined) return String(original);
  return typeof original === 'string' && BUILT_IN_HELPERS.has(original) ? original : undefined;
}

/** `{{"name"}}` and `{{12}}` read the answer with that name, as Handlebars' compiler does. */
function literalAsPath(expression: hbs.AST.Expression): hbs.AST.Expression {
  if (!expression.type.endsWith('Literal')) return expression;
  const name = String((expression as hbs.AST.StringLiteral).original);
  return { ...expression, type: 'PathExpression', data: false, depth: 0, parts: [name], original: name } as hbs.AST.PathExpression;
}

/** `this.x` and `./x`: only their prefix is missing from `parts`, unlike in the plain names `this-x` and `[./x]`. */
function isScoped(path: hbs.AST.PathExpression): boolean {
  return path.original.length > path.parts.join('.').length;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** A path can be computed from the answers: `{ cat: ['src/', { var: 'name' }] }` reads as `src/<name>`. */
function pathLabel(path: unknown): string {
  if (typeof path === 'string') return path;
  try {
    const { var: name, cat } = asRecord(path);
    if (typeof name === 'string') return `<${name}>`;
    if (Array.isArray(cat)) return cat.map(pathLabel).join('');
    return JSON.stringify(path) ?? '(no path)';
  } catch {
    return '(no path)';
  }
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n', 1)[0] ?? '';
}

/** What `read` returns, or `undefined` when it throws. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}
