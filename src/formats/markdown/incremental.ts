import type { Nodes, Root } from 'mdast';
import { validBoundary } from '../../core';
import { parseMarkdown, sourceRange, descendants } from './markdown';
import type { ParsedMarkdown } from './markdown';
import { mapText } from './source-map';
const shape = (node: unknown) =>
  JSON.stringify(node, (key, value: unknown) => (key === 'position' ? undefined : value));
/** Prove a one-leaf edit locally; return null for any syntactic/global ambiguity. */
export function incrementalMarkdown(
  previous: ParsedMarkdown,
  text: string,
  sourceRevision: number,
): ParsedMarkdown | null {
  if (previous.text === text)
    return previous.sourceRevision === sourceRevision ? previous : { ...previous, sourceRevision };
  let from = 0,
    oldTo = previous.text.length,
    newTo = text.length;
  while (from < oldTo && from < newTo && previous.text[from] === text[from]) from++;
  while (from > 0 && (!validBoundary(text, from) || !validBoundary(previous.text, from))) from--;
  while (oldTo > from && newTo > from && previous.text[oldTo - 1] === text[newTo - 1]) {
    oldTo--;
    newTo--;
  }
  while (
    (!validBoundary(previous.text, oldTo) || !validBoundary(text, newTo)) &&
    oldTo < previous.text.length &&
    newTo < text.length
  ) {
    oldTo++;
    newTo++;
  }
  const insert = text.slice(from, newTo),
    removed = previous.text.slice(from, oldTo);
  if (/[\r\n]/.test(insert + removed)) return null;
  const block = previous.tree.children.find(
    (n) =>
      (n.type === 'paragraph' || n.type === 'heading') &&
      sourceRange(n).from <= from &&
      sourceRange(n).to >= oldTo,
  );
  if (
    !block ||
    descendants(block).some((n) =>
      ['linkReference', 'imageReference', 'html', 'footnoteReference'].includes(n.type),
    )
  )
    return null;
  const leaf = descendants(block).find(
    (n) => n.type === 'text' && sourceRange(n).from <= from && sourceRange(n).to >= oldTo,
  );
  if (!leaf || leaf.type !== 'text') return null;
  const range = sourceRange(leaf),
    map = mapText(previous.text.slice(range.from, range.to), true);
  const a = map.boundaries.indexOf(from - range.from),
    b = map.boundaries.indexOf(oldTo - range.from);
  if (a < 0 || b < 0 || map.text !== leaf.value.replace(/\r\n|\r/g, '\n')) return null;
  const valueMap = mapText(leaf.value);
  const value =
    leaf.value.slice(0, valueMap.boundaries[a]!) +
    mapText(insert, true).text +
    leaf.value.slice(valueMap.boundaries[b]!);
  if (!value) return null;
  const delta = insert.length - removed.length;
  const line =
    leaf.position!.start.line +
    (previous.text.slice(range.from, from).match(/\r\n|\r|\n/g)?.length ?? 0);
  function clone(node: Nodes): { node: Nodes; touched: boolean } {
    const children = 'children' in node ? node.children.map((child) => clone(child)) : null;
    const touched = node === leaf || !!children?.some((child) => child.touched);
    const shift = (point: NonNullable<Nodes['position']>['start'], move: boolean) =>
      move
        ? {
            ...point,
            offset: point.offset! + delta,
            column: point.line === line ? point.column + delta : point.column,
          }
        : point;
    const position = node.position
      ? {
          start: shift(node.position.start, !touched && node.position.start.offset! >= oldTo),
          end: shift(
            node.position.end,
            node.position.end.offset! >= oldTo && (touched || node.position.end.offset! > from),
          ),
        }
      : undefined;
    return {
      touched,
      node: {
        ...node,
        ...(position ? { position } : {}),
        ...(children ? { children: children.map((child) => child.node) } : {}),
        ...(node === leaf ? { value } : {}),
      } as Nodes,
    };
  }
  const expectedBlock = clone(block).node;
  const localSource = text.slice(sourceRange(block).from, sourceRange(block).to + delta);
  const parsedBlock = parseMarkdown(localSource).tree.children;
  if (parsedBlock.length !== 1 || shape(parsedBlock[0]) !== shape(expectedBlock)) return null;
  // Definitions in untouched blocks do not change; references inside the edited block were excluded.
  return {
    text,
    sourceRevision,
    tree: clone(previous.tree).node as Root,
    incremental: { baseRevision: previous.sourceRevision, change: { from, to: oldTo, insert } },
  };
}
