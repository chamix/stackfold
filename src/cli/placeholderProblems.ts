import type { PlaceholderProblem } from '../core/templateReferences.js';

/** One stderr line for a generated file whose template has a problem. `command` is the one that found it. */
export function formatPlaceholderWarning(command: string, problem: PlaceholderProblem): string {
  const path = quote(problem.path);
  const cause = 'names' in problem ? unknownNames(path, problem.names) : doesNotCompile(path, problem.reason);
  return (
    `stackfold ${command}: warning: ${cause} To write a literal "{{", put a backslash before it: "\\{{". ` +
    'This will be an error in 3.0.0.'
  );
}

function unknownNames(path: string, names: string[]): string {
  const placeholders = names.map((name) => `{{${printableKey(name)}}}`).join(', ');
  return names.length === 1
    ? `${path} uses ${placeholders}, which is not a question id or a value derived in preInit, so it renders as empty text.`
    : `${path} uses ${placeholders}, which are not question ids or values derived in preInit, so they render as empty text.`;
}

function doesNotCompile(path: string, reason: string): string {
  return `the template of ${path} does not compile (${escapeControls(reason.replace(/:\s*$/, ''))}), so generating that file fails.`;
}

/**
 * Keys come from the command line or a file, so they can hold anything. A plain
 * name (letters, digits, `_`, `$`, `.`, `-`) is printed as is; any other is
 * written as a JSON string, with the Unicode "Other" characters (control,
 * format, surrogate, private use, unassigned) and the line and paragraph
 * separators escaped. That keeps the warning on one line and free of terminal
 * and bidirectional controls. It does not reveal every blank-looking
 * character: U+3164, for one, counts as a letter and is printed as is.
 */
export function printableKey(key: string): string {
  return /^[\p{L}\p{N}_$][\p{L}\p{N}_$.-]*$/u.test(key) ? key : quote(key);
}

function quote(text: string): string {
  return escapeControls(JSON.stringify(text));
}

function escapeControls(text: string): string {
  return text.replace(/[\p{C}\u2028\u2029]/gu, (char) =>
    char
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join('')
  );
}
