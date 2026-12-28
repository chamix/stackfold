/**
 * Helpers for fragments that build a file's content from their props.
 *
 * The content a fragment returns is later compiled as a Handlebars template,
 * so a prop holding `{{` would be read as a placeholder instead of being
 * written as is.
 */

/** Throws, naming the fragment and the prop, if any of `values` contains `{{`. */
export function assertNoTemplateSyntax(fragment: string, prop: string, values: readonly string[]): void {
  const offending = values.find((value) => value.includes('{{'));
  if (offending !== undefined) {
    throw new Error(
      `${fragment}: "${prop}" must not contain "{{" (got ${JSON.stringify(offending)}), ` +
        'because the generated content is compiled as a Handlebars template'
    );
  }
}

/** Renders `value` as a single-quoted TypeScript string literal. */
export function toSingleQuoted(value: string): string {
  const escaped = JSON.stringify(value).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'");
  return `'${escaped}'`;
}
