import { localImagePath } from './image-path';
import { descendants } from './markdown';
import type { ParsedMarkdown } from './markdown';

/**
 * Inventory only: does not read files, rewrite the source, or authorize a save.
 * The parser resolves undefined references as text, not imageReference nodes.
 */
export function markdownImageInventory(parsed: ParsedMarkdown): {
  readonly local: readonly string[];
  readonly other: readonly string[];
} {
  const nodes = descendants(parsed.tree);
  const definitions = new Map<string, string>();
  for (const node of nodes) {
    if (node.type !== 'definition') continue;
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
  }
  const local = new Set<string>();
  const other = new Set<string>();
  for (const node of nodes) {
    const url =
      node.type === 'image'
        ? node.url
        : node.type === 'imageReference'
          ? definitions.get(node.identifier)
          : undefined;
    if (url === undefined) continue;
    (localImagePath(url) ? local : other).add(url);
  }
  return { local: [...local], other: [...other] };
}
