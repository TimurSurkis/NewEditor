import { preferredLineEnding, validBoundary, validSelection } from '../../core';
import type { Result, SourceSelection, TextChange } from '../../core';
import type { Nodes, List, ListItem } from 'mdast';
import type { MarkdownCommandError, MarkdownPlan } from './basic-formatting';
import { descendants, markdownAction, parseMarkdown, sourceRange } from './markdown';
import type { ParsedMarkdown } from './markdown';
import { planParagraphEdit, visibleEdge } from './paragraph-editing';
import type { ParagraphAction } from './paragraph-editing';

export type ContainerAction =
  | { readonly kind: 'set-quote'; readonly enabled: boolean }
  | { readonly kind: 'set-list'; readonly style: 'bullet' | 'ordered' | 'task' }
  | { readonly kind: 'indent-list' | 'outdent-list' }
  | { readonly kind: 'set-task'; readonly checked: boolean };
export type StructuralAction = ContainerAction | ParagraphAction;
const reject = (
  message = 'Команда неприменима к текущей структуре Markdown',
): Result<never, MarkdownCommandError> => ({ ok: false, error: { code: 'unsupported', message } });
const children = (node: Nodes): readonly Nodes[] => ('children' in node ? node.children : []);
const startLine = (text: string, at: number) =>
  at === 0 ? 0 : Math.max(text.lastIndexOf('\n', at - 1), text.lastIndexOf('\r', at - 1)) + 1;
function blankLine(text: string, at: number) {
  const from = startLine(text, at);
  const space = /^[ \t]*(?=\r\n|\r|\n|$)/.exec(text.slice(from));
  return space ? { from, to: from + space[0].length } : null;
}
function pathAt(node: Nodes, at: number): Nodes[] {
  const child = children(node).find((n) => sourceRange(n).from <= at && sourceRange(n).to >= at);
  return [node, ...(child ? pathAt(child, at) : [])];
}
function visible(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  if (node.type === 'break') return '\n';
  return children(node).map(visible).join('');
}
// remark leaves a prefix-only GFM checkbox in a text paragraph. It is editing
// syntax, not user-visible content, just as the checkbox of a nonempty task is.
function semanticVisible(node: Nodes, text: string): string {
  if (
    node.type === 'listItem' &&
    /^(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\][ \t]*$/.test(
      text.slice(sourceRange(node).from, sourceRange(node).to),
    )
  )
    return '';
  return 'children' in node
    ? node.children.map((n) => semanticVisible(n, text)).join('')
    : visible(node);
}
function unsafe(node: Nodes): boolean {
  return descendants(node).some((n) =>
    ['html', 'definition', 'footnoteDefinition', 'footnoteReference', 'code', 'table'].includes(
      n.type,
    ),
  );
}
function lines(text: string, from: number, to: number): { at: number; raw: string }[] {
  const result = [];
  let at = from;
  for (const part of text
    .slice(from, to)
    .split(/(\r\n|\r|\n)/)
    .filter((_, i) => i % 2 === 0)) {
    result.push({ at, raw: part });
    at += part.length + (/^(?:\r\n|\r|\n)/.exec(text.slice(at + part.length))?.[0].length ?? 0);
  }
  return result;
}
function apply(text: string, changes: readonly TextChange[]): string {
  for (const c of [...changes].sort((a, b) => b.from - a.from))
    text = text.slice(0, c.from) + c.insert + text.slice(c.to);
  return text;
}
function fingerprint(node: Nodes): string {
  return JSON.stringify(node, (key, value: unknown) => (key === 'position' ? undefined : value));
}
function mapped(at: number, changes: readonly TextChange[]): number {
  let delta = 0;
  for (const c of [...changes].sort((a, b) => a.from - b.from)) {
    if (at < c.from) break;
    if (at <= c.to) return c.from + delta + c.insert.length;
    delta += c.insert.length - (c.to - c.from);
  }
  return at + delta;
}
function narrow(text: string, change: TextChange): TextChange {
  const raw = text.slice(change.from, change.to),
    insert = change.insert;
  let a = 0,
    b = 0;
  while (a < raw.length && a < insert.length && raw[a] === insert[a]) a++;
  while (a > 0 && (!validBoundary(text, change.from + a) || !validBoundary(insert, a))) a--;
  while (
    b < raw.length - a &&
    b < insert.length - a &&
    raw[raw.length - b - 1] === insert[insert.length - b - 1]
  )
    b++;
  while (
    b > 0 &&
    (!validBoundary(text, change.to - b) || !validBoundary(insert, insert.length - b))
  )
    b--;
  return { from: change.from + a, to: change.to - b, insert: insert.slice(a, insert.length - b) };
}
function finish(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  changes: readonly TextChange[],
  expected: (tree: Nodes, text: string) => boolean,
  caret?: number,
): Result<MarkdownPlan, MarkdownCommandError> {
  const effective = changes
    .filter((c) => parsed.text.slice(c.from, c.to) !== c.insert)
    .map((c) => narrow(parsed.text, c))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const preview = parseMarkdown(apply(parsed.text, effective));
  // A byte-identical neighbour must also remain the same Markdown block, not
  // become a lazy continuation of the changed list/quote.
  const lo = Math.min(...effective.map((c) => c.from)),
    hi = Math.max(...effective.map((c) => c.to));
  const neighbours = parsed.tree.children.filter(
    (n) => sourceRange(n).to < lo || sourceRange(n).from > hi,
  );
  const intact = neighbours.every((n) => {
    const range = sourceRange(n);
    return preview.tree.children.some(
      (candidate) =>
        sourceRange(candidate).from === mapped(range.from, effective) &&
        fingerprint(candidate) === fingerprint(n),
    );
  });
  if (!intact || !expected(preview.tree, preview.text))
    return reject('Проверка AST результата не прошла; исходник не изменён');
  const after =
    caret === undefined
      ? { anchor: mapped(selection.anchor, effective), head: mapped(selection.head, effective) }
      : { anchor: caret, head: caret };
  if (!validSelection(preview.text, after))
    return reject('Результат не имеет корректного исходного выделения');
  return {
    ok: true,
    value: {
      body: { changes: effective },
      selection: after,
    },
  };
}

function planQuotedContent(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  action: StructuralAction,
  quote: Nodes,
  lineEnding: ReturnType<typeof preferredLineEnding>,
): Result<MarkdownPlan, MarkdownCommandError> {
  if (unsafe(quote)) return reject();
  const base = sourceRange(quote);
  const r = {
    ...base,
    to: base.to + (/^[ \t]*/.exec(parsed.text.slice(base.to))?.[0].length ?? 0),
  };
  const removals = lines(parsed.text, r.from, r.to).map(({ at, raw }) => ({
    from: at,
    to: at + (/^>[ \t]?/.exec(raw)?.[0].length ?? 0),
    insert: '',
  }));
  if (removals.some((c) => c.from === c.to))
    return reject('Ленивое продолжение цитаты требует исходный режим');
  const stripped = apply(parsed.text, removals).slice(
    r.from,
    r.to - removals.reduce((n, c) => n + c.to - c.from, 0),
  );
  const local = parseMarkdown(stripped);
  const ls = {
    anchor: mapped(selection.anchor, removals) - r.from,
    head: mapped(selection.head, removals) - r.from,
  };
  if (!stripped.trim() && action.kind === 'split-block')
    return planContainerEdit(parsed, selection, { kind: 'set-quote', enabled: false }, lineEnding);
  const last = local.tree.children.at(-1);
  if (
    (action.kind === 'split-block' ||
      action.kind === 'outdent-list' ||
      action.kind === 'join-backward') &&
    ls.anchor === ls.head &&
    last &&
    ls.head > sourceRange(last).to &&
    !stripped.slice(sourceRange(last).to).trim()
  ) {
    const lastEnd = sourceRange(children(quote).at(-1)!).to;
    const emptyPrefixes = removals.filter(
      (c) =>
        c.from > lastEnd &&
        !parsed.text
          .slice(c.to)
          .split(/[\r\n]/, 1)[0]!
          .trim(),
    );
    return finish(
      parsed,
      selection,
      emptyPrefixes,
      (tree, text) => semanticVisible(tree, text) === semanticVisible(parsed.tree, parsed.text),
      mapped(selection.head, emptyPrefixes),
    );
  }
  const plan = planContainerEdit(local, ls, action, lineEnding);
  if (!plan.ok) return plan;
  const result = apply(stripped, plan.value.body.changes);
  const insert = result.replace(/(^|\r\n|\r|\n)/g, '$1> ');
  const expected = parseMarkdown(insert);
  const planned = finish(parsed, selection, [{ ...r, insert }], (tree) => {
    const changed = children(tree).filter(
      (n) => sourceRange(n).from >= r.from && sourceRange(n).to <= r.from + insert.length,
    );
    return (
      changed.length === expected.tree.children.length &&
      changed.every((n, i) => fingerprint(n) === fingerprint(expected.tree.children[i]!))
    );
  });
  if (!planned.ok) return planned;
  const map = (at: number) =>
    r.from + at + 2 * (1 + (result.slice(0, at).match(/\r\n|\r|\n/g)?.length ?? 0));
  return {
    ok: true,
    value: {
      ...planned.value,
      selection: { anchor: map(plan.value.selection.anchor), head: map(plan.value.selection.head) },
    },
  };
}

function quoteParagraph(node: Nodes): { paragraph: Nodes; depth: number } | null {
  let depth = 0;
  while (node.type === 'blockquote' && node.children.length === 1) {
    depth++;
    node = node.children[0]!;
  }
  return node.type === 'paragraph' ? { paragraph: node, depth } : null;
}
function joinQuotes(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  quote: Nodes,
  backward: boolean,
  lineEnding: ReturnType<typeof preferredLineEnding>,
): Result<MarkdownPlan, MarkdownCommandError> | null {
  const index = parsed.tree.children.indexOf(quote as (typeof parsed.tree.children)[number]);
  if (index < 0) return null;
  const other = parsed.tree.children[index + (backward ? -1 : 1)];
  if (other?.type !== 'blockquote') return null;
  const current = quoteParagraph(quote),
    adjacent = quoteParagraph(other);
  if (!current || !adjacent || current.depth !== adjacent.depth || unsafe(quote) || unsafe(other))
    return null;
  const left = backward ? other : quote,
    right = backward ? quote : other;
  const lp = quoteParagraph(left)!,
    rp = quoteParagraph(right)!;
  const lr = sourceRange(lp.paragraph),
    rr = sourceRange(rp.paragraph);
  const a = parsed.text.slice(lr.from, lr.to),
    b = parsed.text.slice(rr.from, rr.to);
  if (/[\r\n]/.test(a + b)) return null;
  const local = parseMarkdown(a + lineEnding + lineEnding + b);
  const localAt = backward
    ? a.length + lineEnding.length * 2 + selection.head - rr.from
    : selection.head - lr.from;
  const plan = planParagraphEdit(
    local,
    { anchor: localAt, head: localAt },
    { kind: backward ? 'join-backward' : 'join-forward' },
    lineEnding,
  );
  if (!plan.ok) return null;
  const prefix = parsed.text.slice(sourceRange(left).from, lr.from);
  const insert = prefix + apply(local.text, plan.value.body.changes);
  const expected = parseMarkdown(insert).tree.children[0]!;
  return finish(
    parsed,
    selection,
    [{ from: sourceRange(left).from, to: sourceRange(right).to, insert }],
    (tree) =>
      children(tree).length === parsed.tree.children.length - 1 &&
      children(tree).some(
        (n) =>
          sourceRange(n).from === sourceRange(left).from &&
          fingerprint(n) === fingerprint(expected),
      ),
    sourceRange(left).from + prefix.length + plan.value.selection.head,
  );
}
function marker(parsed: ParsedMarkdown, item: ListItem) {
  const at = sourceRange(item).from;
  const match = /^(?:([-+*])|(\d+)[.)])(?:[ \t]+|$)(?:\[([ xX])\](?:[ \t]+|$))?/.exec(
    parsed.text.slice(at, sourceRange(item).to),
  );
  if (!match) return null;
  // mdast excludes trailing whitespace of empty items; recover it from the line.
  const rest = parsed.text.slice(at).split(/[\r\n]/, 1)[0]!;
  const full = /^(?:([-+*])|(\d+)[.)])(?:[ \t]+|$)(?:\[([ xX])\](?:[ \t]+|$))?/.exec(rest)!;
  return {
    at,
    end: at + full[0].length,
    raw: full[0],
    width: /^(?:[-+*]|\d+[.)])(?:[ \t]+|$)/.exec(rest)![0].length,
    bullet: full[1],
    number: full[2],
    delimiter: full[2] ? rest[full[2].length] : null,
    task: full[3] !== undefined,
    checked: full[3]?.toLowerCase() === 'x',
  };
}
function nextMarker(m: NonNullable<ReturnType<typeof marker>>): string {
  return (
    (m.number ? `${Number(m.number) + 1}${m.delimiter} ` : `${m.bullet} `) + (m.task ? '[ ] ' : '')
  );
}
function listPrefix(style: 'bullet' | 'ordered' | 'task', index = 0, checked = false): string {
  if (style === 'ordered') return `${index + 1}. `;
  return style === 'task' ? `- [${checked ? 'x' : ' '}] ` : '- ';
}

function insertEmptyContainer(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  line: { from: number; to: number },
  marker: string,
  lineEnding: ReturnType<typeof preferredLineEnding>,
): Result<MarkdownPlan, MarkdownCommandError> {
  const blocks = parsed.tree.children;
  const next = blocks.findIndex((node) => sourceRange(node).from >= line.to);
  const index = next < 0 ? blocks.length : next;
  const before = blocks[index - 1];
  const after = blocks[index];
  const needsSeparator = (gap: string) => (gap.match(/\r\n|\r|\n/g)?.length ?? 0) < 2;
  const prefix =
    before && needsSeparator(parsed.text.slice(sourceRange(before).to, line.from))
      ? lineEnding
      : '';
  const suffix =
    after && needsSeparator(parsed.text.slice(line.to, sourceRange(after).from)) ? lineEnding : '';
  const start = line.from + prefix.length;
  return finish(
    parsed,
    selection,
    [{ ...line, insert: prefix + marker + suffix }],
    (tree, text) => {
      const candidates = children(tree);
      const created = candidates.find((node) => sourceRange(node).from === start);
      return (
        created?.type === (marker === '> ' ? 'blockquote' : 'list') &&
        semanticVisible(created, text) === '' &&
        candidates.length === blocks.length + 1 &&
        candidates
          .filter((node) => node !== created)
          .every((node, index) => fingerprint(node) === fingerprint(blocks[index]!))
      );
    },
    start + marker.length,
  );
}

function contains(node: Nodes, from: number, to: number) {
  const r = sourceRange(node);
  return r.from <= from && r.to >= to;
}
function intersects(node: Nodes, from: number, to: number) {
  const r = sourceRange(node);
  return from === to ? r.from <= from && r.to >= from : r.from < to && r.to > from;
}

function containerPath(parsed: ParsedMarkdown, at: number) {
  // Empty markers can end before their trailing spaces in mdast.
  let markerEnd = at;
  while (markerEnd > 0 && /[ \t]/.test(parsed.text[markerEnd - 1]!)) markerEnd--;
  const path = pathAt(parsed.tree, at);
  const markerPath = markerEnd === at ? path : pathAt(parsed.tree, markerEnd);
  const emptyItem = markerPath.find((n): n is ListItem => {
    if (n.type !== 'listItem') return false;
    const m = marker(parsed, n);
    return !!m && at >= m.at && at <= m.end && !parsed.text.slice(m.end, sourceRange(n).to).trim();
  });
  const emptyQuote = markerPath.find(
    (n) => n.type === 'blockquote' && !n.children.length && sourceRange(n).to <= at,
  );
  return {
    path: emptyItem || emptyQuote ? markerPath : path,
    emptyItem,
    emptyQuote,
  };
}

export function containerState(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  kind: 'quote' | 'bullet' | 'ordered' | 'task',
): boolean | 'mixed' {
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  const leaves = descendants(parsed.tree).filter((n) => {
    if ((n.type === 'paragraph' || n.type === 'heading') && intersects(n, from, to)) return true;
    if (n.type === 'listItem') {
      const m = marker(parsed, n);
      return (
        !!m && from >= m.at && from <= m.end && !parsed.text.slice(m.end, sourceRange(n).to).trim()
      );
    }
    return (
      n.type === 'blockquote' &&
      !n.children.length &&
      sourceRange(n).from <= from &&
      from <=
        sourceRange(n).to + (/^[ \t]*/.exec(parsed.text.slice(sourceRange(n).to))?.[0].length ?? 0)
    );
  });
  const states = leaves.map((n) => {
    const path = pathAt(parsed.tree, sourceRange(n).from);
    if (kind === 'quote') return path.some((p) => p.type === 'blockquote');
    const list = path.filter((p): p is List => p.type === 'list').at(-1);
    const item = path.filter((p): p is ListItem => p.type === 'listItem').at(-1);
    return (
      !!list &&
      (kind === 'ordered'
        ? !!list.ordered
        : kind === 'task'
          ? !!item && !!marker(parsed, item)?.task
          : !list.ordered && !marker(parsed, item!)?.task)
    );
  });
  return states.length && states.every(Boolean) ? true : states.some(Boolean) ? 'mixed' : false;
}

/** Cheap toolbar preflight: never parse a result merely to render controls.
 * The command still runs the complete planner and AST validation before apply. */
export function containerActionReason(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  key: 'quote' | 'bullet' | 'ordered' | 'task' | 'indent' | 'outdent',
): string | null {
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  const { path, emptyItem, emptyQuote } = containerPath(parsed, from);
  const list = path.filter((n): n is List => n.type === 'list').at(-1);
  const item = path.filter((n): n is ListItem => n.type === 'listItem').at(-1);
  if (key === 'indent' || key === 'outdent') {
    if (!list || !item) return 'Выберите пункт списка';
    if (key === 'indent' && list.children.indexOf(item) === 0)
      return 'Нужен предыдущий пункт того же уровня';
    if (unsafe(item)) return 'Защищённый фрагмент: используйте исходный режим';
    if (
      key === 'outdent' &&
      path.filter((n) => n.type === 'list').length === 1 &&
      item.children.length > 1
    )
      return 'Пункт с дочерними блоками: используйте исходный режим';
    return null;
  }
  const quote = [...path]
    .reverse()
    .find(
      (n) =>
        n.type === 'blockquote' && (contains(n, from, to) || (n === emptyQuote && from === to)),
    );
  const scope =
    key === 'quote'
      ? quote
      : list && (contains(list, from, to) || (emptyItem && from === to))
        ? list
        : quote;
  const nodes = scope ? [scope] : parsed.tree.children.filter((n) => intersects(n, from, to));
  if (!nodes.length)
    return from === to && blankLine(parsed.text, from) ? null : 'Выберите текстовый блок';
  if (nodes.some(unsafe)) return 'Защищённый фрагмент: используйте исходный режим';
  if (
    key !== 'quote' &&
    nodes.some((n) => n.type !== 'paragraph' && n.type !== 'list' && n.type !== 'blockquote')
  )
    return 'Выберите абзацы или список';
  return null;
}

export function planContainerEdit(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  action: StructuralAction,
  lineEnding = preferredLineEnding(parsed.text),
): Result<MarkdownPlan, MarkdownCommandError> {
  if (!validSelection(parsed.text, selection))
    return { ok: false, error: { code: 'invalid-input', message: 'Некорректное выделение' } };
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  const { path, emptyItem, emptyQuote } = containerPath(parsed, from);
  const item = path.filter((n): n is ListItem => n.type === 'listItem').at(-1);
  const list = path.filter((n): n is List => n.type === 'list').at(-1);
  const quote = path.filter((n) => n.type === 'blockquote').at(-1);
  const allBefore = descendants(parsed.tree);
  const textBefore = semanticVisible(parsed.tree, parsed.text);
  const count = (tree: Nodes, type: string) =>
    descendants(tree).filter((n) => n.type === type).length;
  const unchangedText = (tree: Nodes, text: string) => semanticVisible(tree, text) === textBefore;

  if (
    from === to &&
    path.length === 1 &&
    (action.kind === 'set-list' || (action.kind === 'set-quote' && action.enabled))
  ) {
    const line = blankLine(parsed.text, from);
    if (line) {
      const prefix = action.kind === 'set-list' ? listPrefix(action.style) : '> ';
      return insertEmptyContainer(parsed, selection, line, prefix, lineEnding);
    }
  }

  // CommonMark treats an empty nested '-' as a Setext underline. The editing
  // command deliberately recognises the unfinished item from source, not AST.
  if (
    (action.kind === 'split-block' || action.kind === 'join-backward') &&
    from === to &&
    item &&
    list &&
    item.children.length === 1 &&
    item.children[0]?.type === 'heading'
  ) {
    const at = startLine(parsed.text, from),
      raw = parsed.text.slice(at, from);
    if (/^ {2,}-[ \t]*$/.test(raw) && /^[\r\n]|^$/.test(parsed.text.slice(from))) {
      const width = marker(parsed, item)?.raw.length ?? 2;
      return finish(
        parsed,
        selection,
        [{ from: at, to: at + width, insert: '' }],
        (tree, text) =>
          unchangedText(tree, text) &&
          count(tree, 'listItem') === count(parsed.tree, 'listItem') + 1 &&
          count(tree, 'heading') === count(parsed.tree, 'heading') - 1,
        from - width,
      );
    }
  }

  if (action.kind === 'set-task') {
    const body = markdownAction(parsed, selection, action);
    if (!body.ok) return reject();
    return finish(
      parsed,
      selection,
      body.value.changes,
      (tree, text) =>
        unchangedText(tree, text) &&
        count(tree, 'listItem') === count(parsed.tree, 'listItem') &&
        count(tree, 'paragraph') === count(parsed.tree, 'paragraph'),
    );
  }
  if (action.kind === 'set-quote') {
    const parent = action.enabled
      ? ([...path].reverse().find((n) => n.type === 'blockquote' && contains(n, from, to)) ??
        parsed.tree)
      : quote;
    if (!parent) return reject('Выделение не находится в цитате');
    if (!action.enabled && !contains(parent, from, to) && !emptyQuote)
      return reject('Выберите одну цитату');
    const selected = action.enabled
      ? children(parent).filter((n) => intersects(n, from, to))
      : [parent];
    if (!selected.length || selected.some(unsafe)) return reject();
    const a = sourceRange(selected[0]!).from,
      b = Math.max(sourceRange(selected.at(-1)!).to, emptyQuote ? from : 0);
    const outer = parsed.text.slice(startLine(parsed.text, a), a);
    const changes = lines(parsed.text, a, b).map(({ at, raw }, index) => {
      const skip = index === 0 ? 0 : outer.length;
      if (index > 0 && !raw.startsWith(outer)) return null;
      const prefix = action.enabled ? '' : /^>[ \t]?/.exec(raw.slice(skip))?.[0];
      return prefix === undefined
        ? null
        : { from: at + skip, to: at + skip + prefix.length, insert: action.enabled ? '> ' : '' };
    });
    if (changes.some((c) => c === null))
      return reject('Для снятия уровня нужны явные маркеры цитаты на каждой строке');
    const delta = action.enabled ? 1 : -1;
    return finish(
      parsed,
      selection,
      changes as TextChange[],
      (tree, text) =>
        unchangedText(tree, text) &&
        count(tree, 'blockquote') === count(parsed.tree, 'blockquote') + delta &&
        count(tree, 'paragraph') === count(parsed.tree, 'paragraph') &&
        count(tree, 'heading') === count(parsed.tree, 'heading'),
    );
  }
  if (quote && from === to && (action.kind === 'join-backward' || action.kind === 'join-forward')) {
    const joined = joinQuotes(
      parsed,
      selection,
      path.find((n) => n.type === 'blockquote')!,
      action.kind === 'join-backward',
      lineEnding,
    );
    if (joined) return joined;
  }
  if (quote)
    return planQuotedContent(
      parsed,
      selection,
      action,
      path.find((n) => n.type === 'blockquote')!,
      lineEnding,
    );
  if (action.kind === 'set-list') {
    const target = list && (contains(list, from, to) || (emptyItem && from === to)) ? list : null;
    if (target) {
      if (unsafe(target)) return reject();
      const changes: TextChange[] = [];
      let paragraphDelta = 0;
      target.children.forEach((n, i) => {
        const m = marker(parsed, n);
        if (!m) return;
        if (!parsed.text.slice(m.end, sourceRange(n).to).trim())
          paragraphDelta += (action.style === 'task' ? 1 : 0) - (m.task ? 1 : 0);
        const insert = listPrefix(action.style, i, m.checked);
        changes.push({ from: m.at, to: m.end, insert });
        // Preserve continuation indentation when the marker width changes.
        const nextWidth = action.style === 'ordered' ? `${i + 1}. `.length : 2;
        const width = nextWidth - m.width;
        if (width)
          for (const line of lines(parsed.text, m.end, sourceRange(n).to).slice(1)) {
            const spaces = /^[ \t]*/.exec(line.raw)![0];
            if (spaces.length >= m.width)
              changes.push({
                from: line.at,
                to: line.at + m.width,
                insert: ' '.repeat(nextWidth),
              });
          }
      });
      return finish(
        parsed,
        selection,
        changes,
        (tree, text) =>
          unchangedText(tree, text) &&
          count(tree, 'listItem') === count(parsed.tree, 'listItem') &&
          count(tree, 'paragraph') === count(parsed.tree, 'paragraph') + paragraphDelta &&
          count(tree, 'heading') === count(parsed.tree, 'heading') &&
          descendants(tree).filter((n) => n.type === 'list').length ===
            allBefore.filter((n) => n.type === 'list').length &&
          descendants(tree).some(
            (n) =>
              n.type === 'list' &&
              sourceRange(n).from === sourceRange(target).from &&
              !!n.ordered === (action.style === 'ordered'),
          ),
      );
    }
    const parent =
      [...path]
        .reverse()
        .find(
          (n) =>
            contains(n, from, to) &&
            children(n).some((c) => intersects(c, from, to) && c.type === 'paragraph'),
        ) ?? parsed.tree;
    const blocks = children(parent).filter((n) => intersects(n, from, to));
    if (!blocks.length || blocks.some((n) => n.type !== 'paragraph' || unsafe(n))) return reject();
    const changes: TextChange[] = blocks.map((n, i) => ({
      from: sourceRange(n).from,
      to: sourceRange(n).from,
      insert: listPrefix(action.style, i),
    }));
    // Continuation lines receive the same content indentation.
    blocks.forEach((n, i) => {
      for (const line of lines(parsed.text, sourceRange(n).from, sourceRange(n).to).slice(1))
        changes.push({ from: line.at, to: line.at, insert: ' '.repeat(changes[i]!.insert.length) });
    });
    return finish(
      parsed,
      selection,
      changes,
      (tree, text) =>
        unchangedText(tree, text) &&
        count(tree, 'listItem') === count(parsed.tree, 'listItem') + blocks.length &&
        count(tree, 'paragraph') === count(parsed.tree, 'paragraph'),
    );
  }
  if (action.kind === 'indent-list' || action.kind === 'outdent-list') {
    if (!list || !item || (!contains(list, from, to) && !(emptyItem && from === to)))
      return reject('Выберите пункты одного списка');
    const selected = list.children.filter((n) => intersects(n, from, to) || n === emptyItem);
    if (!selected.length || selected.some(unsafe)) return reject();
    const first = list.children.indexOf(selected[0]!);
    const indent = action.kind === 'indent-list';
    if (indent && first === 0) return reject('Нужен предыдущий пункт того же уровня');
    const parentList = path.filter((n): n is List => n.type === 'list').at(-2);
    const parentItem = path.filter((n): n is ListItem => n.type === 'listItem').at(-2);
    const width = indent
      ? (marker(parsed, list.children[first - 1]!)?.width ?? 2)
      : parentItem
        ? (marker(parsed, parentItem)?.width ?? 2)
        : 0;
    const changes: TextChange[] = [];
    let removedEmptyTaskText = '';
    for (const n of selected) {
      const m = marker(parsed, n);
      if (!m) return reject();
      if (!indent && !parentList) {
        if (n.children.length > 1)
          return reject('Выход пункта с дочерними блоками требует исходный режим');
        const index = list.children.indexOf(n);
        const previous =
          list.children[index - 1] ?? parsed.tree.children[parsed.tree.children.indexOf(list) - 1];
        const adjacent = (from: number, to: number) =>
          /^[ \t]*(?:\r\n|\r|\n)[ \t]*$/.test(parsed.text.slice(from, to));
        const end = sourceRange(n).to;
        const next = list.children[index + 1];
        changes.push({
          from: m.at,
          to: m.end,
          insert: previous && adjacent(sourceRange(previous).to, m.at) ? lineEnding : '',
        });
        if (m.end < end) {
          for (const line of lines(parsed.text, m.end, end).slice(1)) {
            const width = Math.min(m.width, /^ */.exec(line.raw)![0].length);
            if (width) changes.push({ from: line.at, to: line.at + width, insert: '' });
          }
          if (list.ordered && next && adjacent(end, sourceRange(next).from))
            changes.push({ from: end, to: end, insert: lineEnding });
        }
        if (m.task && !parsed.text.slice(m.end, sourceRange(n).to).trim())
          removedEmptyTaskText += visible(n);
      } else {
        for (const line of lines(
          parsed.text,
          startLine(parsed.text, m.at),
          Math.max(sourceRange(n).to, m.end),
        )) {
          if (indent) changes.push({ from: line.at, to: line.at, insert: ' '.repeat(width) });
          else {
            if (!line.raw.startsWith(' '.repeat(width))) return reject();
            changes.push({ from: line.at, to: line.at + width, insert: '' });
          }
        }
      }
    }
    return finish(
      parsed,
      selection,
      changes,
      (tree, text) =>
        unchangedText(tree, text) &&
        count(tree, 'listItem') ===
          count(parsed.tree, 'listItem') - (!indent && !parentList ? selected.length : 0) &&
        count(tree, 'paragraph') ===
          count(parsed.tree, 'paragraph') -
            (removedEmptyTaskText
              ? selected.filter(
                  (n) =>
                    !!marker(parsed, n)?.task &&
                    !parsed.text.slice(marker(parsed, n)!.end, sourceRange(n).to).trim(),
                ).length
              : 0) &&
        count(tree, 'heading') === count(parsed.tree, 'heading'),
    );
  }
  if (item && list && ['split-block', 'join-backward', 'join-forward'].includes(action.kind)) {
    const m = marker(parsed, item);
    if (!m || unsafe(item) || item.children.length > 1)
      return reject(
        'Дочерний список/защищённый блок сохранён; измените структуру в исходном режиме',
      );
    const end = Math.max(sourceRange(item).to, m.end);
    const raw = parsed.text.slice(m.end, end);
    if (action.kind === 'split-block' && !raw.trim())
      return planContainerEdit(parsed, selection, { kind: 'outdent-list' }, lineEnding);
    const paragraph = item.children[0];
    if (action.kind === 'join-backward' || action.kind === 'join-forward') {
      const backward = action.kind === 'join-backward';
      const edge = backward ? m.end : end;
      if (
        from !== to ||
        (from !== edge && (!paragraph || from !== visibleEdge(parsed, paragraph, !backward)))
      )
        return reject();
      const outdent = () =>
        planContainerEdit(parsed, selection, { kind: 'outdent-list' }, lineEnding);
      if (backward && (!paragraph || /[\r\n]/.test(raw))) return outdent();
      if (!paragraph || paragraph.type !== 'paragraph' || /[\r\n]/.test(raw)) return reject();
      const index = list.children.indexOf(item),
        other = list.children[index + (backward ? -1 : 1)];
      if (!other)
        return backward ? outdent() : { ok: true, value: { body: { changes: [] }, selection } };
      const om = marker(parsed, other);
      if (
        !om ||
        unsafe(other) ||
        other.children.length !== 1 ||
        other.children[0]?.type !== 'paragraph' ||
        m.task !== om.task ||
        (m.task && m.checked !== om.checked)
      )
        return backward
          ? outdent()
          : reject('Соединяются только совместимые пункты без дочерних блоков');
      const left = backward ? other : item,
        rm = backward ? m : om;
      const leftEnd = sourceRange(left).to;
      return finish(
        parsed,
        selection,
        [{ from: leftEnd, to: rm.end, insert: '' }],
        (tree, text) =>
          unchangedText(tree, text) &&
          count(tree, 'listItem') === count(parsed.tree, 'listItem') - 1 &&
          count(tree, 'paragraph') === count(parsed.tree, 'paragraph') - 1,
        leftEnd,
      );
    }
    if (!paragraph || paragraph.type !== 'paragraph' || /[\r\n]/.test(raw)) return reject();
    // Delegate inline splitting to the existing checked fragment planner.
    const local = parseMarkdown(raw),
      localSelection = { anchor: selection.anchor - m.end, head: selection.head - m.end };
    const split = planParagraphEdit(local, localSelection, { kind: 'split-block' }, lineEnding);
    if (from === to && (from === m.end || from === end)) {
      const eol = lineEnding;
      const next = nextMarker(m);
      const prefix = parsed.text.slice(startLine(parsed.text, m.at), m.at);
      const insert = eol + prefix + next;
      return finish(
        parsed,
        selection,
        [{ from, to, insert }],
        (tree, text) =>
          unchangedText(tree, text) &&
          count(tree, 'listItem') === count(parsed.tree, 'listItem') + 1,
        from + insert.length,
      );
    }
    if (!split.ok) return split;
    const result = apply(raw, split.value.body.changes),
      eol = lineEnding;
    const localBlocks = parseMarkdown(result).tree.children;
    if (localBlocks.length !== 2) return reject();
    const a = result.slice(sourceRange(localBlocks[0]!).from, sourceRange(localBlocks[0]!).to),
      b = result.slice(sourceRange(localBlocks[1]!).from, sourceRange(localBlocks[1]!).to);
    const prefix = parsed.text.slice(startLine(parsed.text, m.at), m.at);
    const next = nextMarker(m);
    const insert = a + eol + prefix + next + b;
    return finish(
      parsed,
      selection,
      [{ from: m.end, to: end, insert }],
      (tree, text) =>
        unchangedText(tree, text) &&
        count(tree, 'listItem') === count(parsed.tree, 'listItem') + 1 &&
        count(tree, 'paragraph') === count(parsed.tree, 'paragraph') + 1,
      m.end + a.length + eol.length + prefix.length + next.length,
    );
  }
  if (
    action.kind === 'split-block' ||
    action.kind === 'join-backward' ||
    action.kind === 'join-forward' ||
    action.kind === 'hard-break' ||
    action.kind === 'insert-text'
  )
    return planParagraphEdit(parsed, selection, action, lineEnding);
  return reject();
}
