// Group trees.
//
// `groups` stays a flat array and the tree is the `parent` pointers read over
// it, which means a document can state a cycle. The spec: "A cycle — a group
// reachable from itself through `parent` — makes the document invalid; clients
// MUST NOT follow one, and a client that finds one SHOULD treat the groups in
// it as top-level and report at map level rather than hang."
//
// So the one thing a client needs is the set of group ids caught in a cycle:
// the validator warns about them, the render plan reports them at map level
// and reads them as top-level.

import type { Group } from './types.ts';

const isString = (v: unknown): v is string => typeof v === 'string';

/** Group ids reachable from themselves through `parent`, in `groups` order. */
export function groupParentCycles(groups: unknown): string[] {
  if (!Array.isArray(groups)) return [];
  const parents = new Map<string, string>();
  for (const group of groups as Group[]) {
    if (group && typeof group === 'object' && isString(group.id) && isString(group.parent)) parents.set(group.id, group.parent);
  }
  const cyclic = new Set<string>();
  for (const start of parents.keys()) {
    const seen = new Set<string>();
    let at: string | undefined = start;
    while (at !== undefined && parents.has(at)) {
      if (seen.has(at)) {
        // Everything from the first repeat on is on the cycle itself.
        cyclic.add(at);
        break;
      }
      seen.add(at);
      at = parents.get(at);
    }
  }
  return [...parents.keys()].filter((id) => cyclic.has(id));
}
