interface RemovedStack {
  /** First version without the stack. */
  version: string;
  /** A stack that generates the same project. */
  successor: string;
}

// A Map, not an object: ids like "constructor" must not match prototype members.
const REMOVED_STACKS: ReadonlyMap<string, RemovedStack> = new Map([
  ['electron-ts', { version: '3.0.0', successor: 'electron-stackfold' }],
]);

/**
 * The error line for a stack that stackfold no longer includes, or `undefined`
 * for any other id. Ask only after the registry fails to resolve the id: an
 * external plugin may reuse it.
 */
export function removedStackMessage(command: string, id: string): string | undefined {
  const removed = REMOVED_STACKS.get(id);
  if (removed === undefined) return undefined;
  return (
    `stackfold ${command}: "${id}" was removed in ${removed.version}. ` +
    `Use "${removed.successor}", which generates the same project.`
  );
}
