import type { Nodes, PhrasingContent } from 'mdast';
import type { SourceSelection, Result } from '../../core';
import { descendants, parseMarkdown, sourceRange } from './markdown';
import type { ParsedMarkdown } from './markdown';
import { mapText } from './source-map';
import type { InlineStyle, MarkdownPlan, MarkdownCommandError } from './basic-formatting';

interface Wrapper {
  readonly kind: string;
  readonly open: string;
  readonly close: string;
  readonly key: string;
}
interface Token {
  readonly raw: string;
  readonly text: string;
  readonly marks: readonly Wrapper[];
  readonly selected: boolean;
}
const styleWrapper = (kind: string): Wrapper => {
  const marker = kind === 'strong' ? '**' : kind === 'emphasis' ? '*' : '~~';
  return { kind, open: marker, close: marker, key: kind };
};
const shape = (node: unknown) =>
  JSON.stringify(node, (key, value: unknown) => (key === 'position' ? undefined : value));
const fail = (): Result<never, MarkdownCommandError> => ({
  ok: false,
  error: {
    code: 'unsupported',
    message: 'Неоднозначное сочетание inline-маркеров; уточните диапазон в исходном режиме',
  },
});
function semantics(
  nodes: readonly Nodes[],
  marks: readonly string[] = [],
): readonly { text: string; marks: readonly string[] }[] {
  const result: { text: string; marks: readonly string[] }[] = [];
  const push = (text: string, marks: readonly string[]) => {
    const sorted = [...marks].sort();
    if (result.at(-1) && shape(result.at(-1)!.marks) === shape(sorted)) result.at(-1)!.text += text;
    else result.push({ text, marks: sorted });
  };
  for (const node of nodes) {
    if (node.type === 'text') push(node.value.replace(/\r\n|\r/g, '\n'), marks);
    else if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') {
      for (const part of semantics(node.children, [...marks, node.type]))
        push(part.text, part.marks);
    } else if (node.type === 'link' || node.type === 'linkReference') {
      const key =
        node.type === 'link'
          ? 'link:' + shape([node.url, node.title ?? null])
          : 'reference:' + node.identifier;
      for (const part of semantics(node.children, [...marks, key])) push(part.text, part.marks);
    } else push(shape(node), marks);
  }
  return result;
}
export function planMixedInline(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  style: Exclude<InlineStyle, 'code'>,
  enabled: boolean,
): Result<MarkdownPlan, MarkdownCommandError> {
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  if (from === to) return fail();
  const block = descendants(parsed.tree).find(
    (n) =>
      ['paragraph', 'heading', 'tableCell'].includes(n.type) &&
      sourceRange(n).from <= from &&
      sourceRange(n).to >= to,
  );
  if (!block || !('children' in block)) return fail();
  const nodes = block.children.filter((n) => sourceRange(n).from < to && sourceRange(n).to > from);
  if (!nodes.length) return fail();
  const left = sourceRange(nodes[0]!).from,
    right = sourceRange(nodes.at(-1)!).to;
  const tokens: Token[] = [];
  let valid = true;
  function collect(node: Nodes, marks: readonly Wrapper[]): void {
    const range = sourceRange(node),
      raw = parsed.text.slice(range.from, range.to);
    if (node.type === 'text') {
      const map = mapText(raw, true),
        a = Math.max(range.from, Math.min(range.to, from)),
        b = Math.max(range.from, Math.min(range.to, to));
      const points = [range.from, a, b, range.to].filter(
        (n, i, all) => i === 0 || n !== all[i - 1],
      );
      for (let i = 1; i < points.length; i++) {
        const start = points[i - 1]!,
          end = points[i]!;
        const vStart = map.boundaries.indexOf(start - range.from),
          vEnd = map.boundaries.indexOf(end - range.from);
        if (vStart < 0 || vEnd < 0) {
          valid = false;
          return;
        }
        tokens.push({
          raw: parsed.text.slice(start, end),
          text: map.text.slice(vStart, vEnd),
          marks,
          selected: start >= from && end <= to,
        });
      }
    } else if (
      ['strong', 'emphasis', 'delete', 'link', 'linkReference'].includes(node.type) &&
      'children' in node &&
      node.children.length
    ) {
      let wrapper: Wrapper;
      if (node.type === 'link' || node.type === 'linkReference') {
        const first = sourceRange(node.children[0]!).from,
          last = sourceRange(node.children.at(-1)!).to;
        if (raw[0] !== '[') {
          valid = false;
          return;
        }
        wrapper = {
          kind: 'link',
          open: parsed.text.slice(range.from, first),
          close: parsed.text.slice(last, range.to),
          key:
            node.type === 'link'
              ? 'link:' + shape([node.url, node.title ?? null])
              : 'reference:' + node.identifier,
        };
      } else wrapper = styleWrapper(node.type);
      node.children.forEach((child) => collect(child, [...marks, wrapper]));
    } else {
      valid = false;
    }
  }
  nodes.forEach((node) => collect(node, []));
  const boundary = (at: number) =>
    nodes.some((n) =>
      descendants(n).some(
        (leaf) =>
          leaf.type === 'text' &&
          sourceRange(leaf).from <= at &&
          sourceRange(leaf).to >= at &&
          mapText(
            parsed.text.slice(sourceRange(leaf).from, sourceRange(leaf).to),
            true,
          ).boundaries.includes(at - sourceRange(leaf).from),
      ),
    );
  if (!valid || !boundary(from) || !boundary(to)) return fail();
  const target = style === 'strike' ? 'delete' : style;
  const changed = tokens.map((token) => {
    if (!token.selected) return token;
    const marks = token.marks.filter((mark) => mark.kind !== target);
    if (enabled) marks.push(styleWrapper(target));
    // Keep links outside visual styles; order nested styles deterministically.
    marks.sort(
      (a, b) =>
        ['link', 'strong', 'emphasis', 'delete'].indexOf(a.kind) -
        ['link', 'strong', 'emphasis', 'delete'].indexOf(b.kind),
    );
    return { ...token, marks };
  });
  let insert = '',
    stack: readonly Wrapper[] = [];
  for (const token of changed) {
    let common = 0;
    while (
      common < stack.length &&
      common < token.marks.length &&
      stack[common]!.key === token.marks[common]!.key
    )
      common++;
    insert +=
      stack
        .slice(common)
        .reverse()
        .map((mark) => mark.close)
        .join('') +
      token.marks
        .slice(common)
        .map((mark) => mark.open)
        .join('') +
      token.raw;
    stack = token.marks;
  }
  insert += [...stack]
    .reverse()
    .map((mark) => mark.close)
    .join('');
  const text = parsed.text.slice(0, left) + insert + parsed.text.slice(right),
    preview = parseMarkdown(text);
  const newBlock = descendants(preview.tree).find(
    (n) => n.type === block.type && sourceRange(n).from === sourceRange(block).from,
  );
  if (!newBlock || !('children' in newBlock)) return fail();
  const expectedTokens = changed.map((t) => ({
    text: t.text,
    marks: t.marks.map((m) => (m.kind === 'link' ? m.key : m.kind)).sort(),
  }));
  const merged: { text: string; marks: readonly string[] }[] = [];
  for (const token of expectedTokens) {
    if (merged.at(-1) && shape(merged.at(-1)!.marks) === shape(token.marks))
      merged.at(-1)!.text += token.text;
    else merged.push({ ...token });
  }
  const untouchedBefore = (block.children as PhrasingContent[]).filter(
      (n) => sourceRange(n).to <= left,
    ),
    untouchedAfter = (block.children as PhrasingContent[]).filter(
      (n) => sourceRange(n).from >= right,
    );
  const expectedFull = [...semantics(untouchedBefore), ...merged, ...semantics(untouchedAfter)];
  const normalized: { text: string; marks: readonly string[] }[] = [];
  for (const token of expectedFull) {
    if (normalized.at(-1) && shape(normalized.at(-1)!.marks) === shape(token.marks))
      normalized.at(-1)!.text += token.text;
    else normalized.push({ ...token });
  }
  const actual = newBlock.children;
  if (shape(semantics(actual)) !== shape(normalized)) return fail();
  const first = tokens.findIndex((t) => t.selected),
    before = tokens.slice(0, first).reduce((n, t) => n + t.text.length, 0),
    length = tokens.filter((t) => t.selected).reduce((n, t) => n + t.text.length, 0);
  const leaves = actual.flatMap((n) => descendants(n)).filter((n) => n.type === 'text');
  const sourceAt = (offset: number) => {
    for (const leaf of leaves) {
      const range = sourceRange(leaf),
        map = mapText(text.slice(range.from, range.to), true);
      if (offset <= map.text.length) return range.from + (map.boundaries[offset] ?? 0);
      offset -= map.text.length;
    }
    return left + insert.length;
  };
  const prefix = untouchedBefore
    .flatMap((n) => descendants(n))
    .filter((n) => n.type === 'text')
    .reduce((n, leaf) => n + (leaf.type === 'text' ? leaf.value.length : 0), 0);
  const a = sourceAt(prefix + before),
    b = sourceAt(prefix + before + length);
  return {
    ok: true,
    value: {
      body: {
        changes:
          parsed.text.slice(left, right) === insert ? [] : [{ from: left, to: right, insert }],
      },
      selection:
        selection.anchor <= selection.head ? { anchor: a, head: b } : { anchor: b, head: a },
    },
  };
}
