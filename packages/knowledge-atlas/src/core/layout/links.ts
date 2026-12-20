/**
 * Keep force links whose endpoints are both in the laid-out node set.
 * Order follows the input list so Classic/D3 seeding stays stable.
 */

export type LayoutLink = { source: string; target: string };

export function resolvableLinks<T extends LayoutLink>(
  nodeIds: ReadonlySet<string>,
  edges: readonly T[],
): T[] {
  const kept: T[] = [];
  for (const edge of edges) {
    if (nodeIds.has(edge.source) && nodeIds.has(edge.target)) kept.push(edge);
  }
  return kept;
}
