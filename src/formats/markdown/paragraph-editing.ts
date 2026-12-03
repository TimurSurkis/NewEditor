import { preferredLineEnding, validBoundary, validSelection, validateSnapshot } from '../../core';
import type { Result, SourceSelection } from '../../core';
import type { MarkdownCommandError, MarkdownPlan } from './basic-formatting';
import {
  descendants,
  parseMarkdown,
  sourceRange,
  trailingTextSpace,
  visualInsert,
} from './markdown';
import type { Nodes, Paragraph } from 'mdast';
import type { ParsedMarkdown } from './markdown';
import { mapText } from './source-map';

export type ParagraphAction =
  | { readonly kind: 'split-block' }
  | { readonly kind: 'hard-break' }
  | { readonly kind: 'join-backward' }
  | { readonly kind: 'join-forward' }
  | { readonly kind: 'insert-text'; readonly text: string };

interface Fragment {
  readonly source: string;
  readonly visible: string;
}
const unsupported = (
  message = 'Эту правку можно сделать в режиме «Исходник»',
): Result<never, MarkdownCommandError> => ({
  ok: false,
  error: { code: 'unsupported', message },
});
function visible(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode')
    return node.value.replace(/\r\n|\r/g, '\n');
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  if (node.type === 'break') return '\n';
  return 'children' in node ? node.children.map(visible).join('') : '';
}
function shape(node: unknown): string {
  return JSON.stringify(node, (key, value: unknown) => (key === 'position' ? undefined : value));
}
function safeEdges(text: string): string {
  return text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, (edge) =>
    edge
      .replace(/\r\n|\r|\n/g, '&#10;')
      .replace(/ /g, '&#32;')
      .replace(/\t/g, '&#9;'),
  );
}
function safeBlock(node: Nodes): boolean {
  return (
    (node.type === 'paragraph' || node.type === 'heading') &&
    !descendants(node).some((child) =>
      ['html', 'footnoteReference', 'footnoteDefinition'].includes(child.type),
    )
  );
}
function contentRange(node: Nodes) {
  if (!('children' in node) || !node.children.length) return null;
  return { from: sourceRange(node.children[0]!).from, to: sourceRange(node.children.at(-1)!).to };
}
export function visibleEdge(parsed: ParsedMarkdown, node: Nodes, end: boolean): number {
  if ('children' in node && node.children.length)
    return visibleEdge(parsed, end ? node.children.at(-1)! : node.children[0]!, end);
  const range = sourceRange(node);
  if (node.type !== 'inlineCode') return end ? range.to : range.from;
  const raw = parsed.text.slice(range.from, range.to),
    marker = /^`+/.exec(raw)?.[0].length ?? 0;
  const body = raw.slice(marker, -marker);
  const padding = body.startsWith(' ') && body.endsWith(' ') && /[^ ]/.test(body) ? 1 : 0;
  return end ? range.to - marker - padding : range.from + marker + padding;
}

// Сериализуется только затронутый inline-фрагмент, никогда весь PM/document.
// Частичный opaque/atom/URL не имеет однозначного разреза и отвергается.
function fragment(
  parsed: ParsedMarkdown,
  nodes: readonly Nodes[],
  from: number,
  to: number,
): Fragment | null {
  let source = '',
    text = '';
  for (const node of nodes) {
    const range = sourceRange(node),
      start = Math.max(from, range.from),
      end = Math.min(to, range.to);
    if (start >= end) continue;
    if (node.type === 'text') {
      const map = mapText(parsed.text.slice(range.from, range.to), true);
      const a = map.boundaries.indexOf(start - range.from),
        b = map.boundaries.indexOf(end - range.from);
      if (a < 0 || b < 0 || map.text !== node.value.replace(/\r\n|\r/g, '\n')) return null;
      const value = map.text.slice(a, b);
      source += safeEdges(visualInsert(parsed.text, value, 'text'));
      text += value;
    } else if (
      node.type === 'strong' ||
      node.type === 'emphasis' ||
      node.type === 'delete' ||
      node.type === 'link' ||
      node.type === 'linkReference'
    ) {
      const inner = contentRange(node);
      if (!inner) return null;
      if (
        (node.type === 'link' || node.type === 'linkReference') &&
        parsed.text[range.from] !== '['
      )
        return null;
      const part = fragment(parsed, node.children, start, end);
      if (!part) return null;
      if (part.source)
        source +=
          parsed.text.slice(range.from, inner.from) +
          part.source +
          parsed.text.slice(inner.to, range.to);
      text += part.visible;
    } else if (node.type === 'inlineCode' && (start !== range.from || end !== range.to)) {
      const bodyStart = visibleEdge(parsed, node, false),
        bodyEnd = visibleEdge(parsed, node, true);
      const map = mapText(parsed.text.slice(bodyStart, bodyEnd));
      if (map.text !== node.value) return null;
      const a = map.boundaries.indexOf(Math.max(bodyStart, start) - bodyStart),
        b = map.boundaries.indexOf(Math.min(bodyEnd, end) - bodyStart);
      if (a < 0 || b < 0) return null;
      const value = map.text.slice(a, b);
      let size = 1;
      for (const match of value.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1);
      const marker = '`'.repeat(size),
        padding = /^`|`$/.test(value) || (/^ .* $/.test(value) && /[^ ]/.test(value)) ? ' ' : '';
      if (value) source += marker + padding + value + padding + marker;
      text += value;
    } else if (
      ['inlineCode', 'link', 'linkReference', 'image', 'imageReference', 'break'].includes(
        node.type,
      ) &&
      start === range.from &&
      end === range.to
    ) {
      source += parsed.text.slice(start, end);
      text += visible(node);
    } else return null;
  }
  return { source, visible: text };
}
function visibleBoundary(parsed: ParsedMarkdown, node: Nodes, at: number): boolean {
  const tail = trailingTextSpace(parsed.text, node);
  if (tail) {
    const end = contentRange(node)!.to;
    if (at >= end && at <= end + tail.length) return true;
  }
  return descendants(node).some((child) => {
    const range = sourceRange(child);
    if (child.type === 'inlineCode') {
      const start = visibleEdge(parsed, child, false),
        end = visibleEdge(parsed, child, true),
        map = mapText(parsed.text.slice(start, end));
      if (map.text === child.value && map.boundaries.includes(at - start)) return true;
    }
    if (child.type === 'text' && range.from <= at && range.to >= at)
      return mapText(parsed.text.slice(range.from, range.to), true).boundaries.includes(
        at - range.from,
      );
    return (
      ['inlineCode', 'link', 'linkReference', 'image', 'imageReference', 'break'].includes(
        child.type,
      ) &&
      (range.from === at || range.to === at)
    );
  });
}

export function planSelectedHeading(
  parsed: ParsedMarkdown,
  block: Paragraph,
  selection: SourceSelection,
  level: number,
): Result<MarkdownPlan, MarkdownCommandError> | null {
  const index = parsed.tree.children.indexOf(block);
  if (index < 0) return null;
  const from = Math.min(selection.anchor, selection.head);
  const to = Math.max(selection.anchor, selection.head);
  const content = contentRange(block)!;
  if (from <= visibleEdge(parsed, block, false) && to >= visibleEdge(parsed, block, true))
    return null;
  if (!visibleBoundary(parsed, block, from) || !visibleBoundary(parsed, block, to))
    return unsupported();

  const before = fragment(parsed, block.children, content.from, from);
  const selected = fragment(parsed, block.children, from, to);
  const after = fragment(parsed, block.children, to, content.to);
  if (!before || !selected?.visible.trim() || !after) return unsupported();
  const eol = preferredLineEnding(parsed.text);
  const prefix = `${'#'.repeat(level)} `;
  const title = selected.source.replace(/[ \t]*(?:\r\n|\r|\n)[ \t]*/g, ' ');
  const range = sourceRange(block);
  const left = before.source ? before.source + eol + eol : '';
  const right = after.source ? eol + eol + after.source : '';
  const insert = left + prefix + title + right + parsed.text.slice(content.to, range.to);
  const preview = parseMarkdown(
    parsed.text.slice(0, range.from) + insert + parsed.text.slice(range.to),
  );
  const parts = preview.tree.children.slice(index, index + 1 + Number(!!left) + Number(!!right));
  const [heading] = parts.slice(left ? 1 : 0);
  const expectedText = selected.visible.replace(/\n/g, ' ');
  if (
    descendants(block).some((node) => {
      const span = sourceRange(node);
      return node.type === 'break' && span.from < to && span.to > from;
    }) ||
    heading?.type !== 'heading' ||
    heading.depth !== level ||
    visible(heading) !== expectedText ||
    (left && (parts[0]?.type !== 'paragraph' || visible(parts[0]) !== before.visible)) ||
    (right && (parts.at(-1)?.type !== 'paragraph' || visible(parts.at(-1)!) !== after.visible)) ||
    shape(preview.tree.children.filter((_, at) => at < index || at >= index + parts.length)) !==
      shape(parsed.tree.children.filter((_, at) => at !== index))
  )
    return unsupported('Не удалось выделить заголовок без изменения соседней разметки');

  const titleFrom = range.from + left.length + prefix.length;
  const titleTo = titleFrom + title.length;
  return {
    ok: true,
    value: {
      body: { changes: [{ ...range, insert }] },
      selection:
        selection.anchor <= selection.head
          ? { anchor: titleFrom, head: titleTo }
          : { anchor: titleTo, head: titleFrom },
    },
  };
}

function planParagraphRange(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  payload: string,
  eol: string,
): Result<MarkdownPlan, MarkdownCommandError> {
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  const children = parsed.tree.children,
    selected = children.filter(
      (node) => sourceRange(node).from < to && sourceRange(node).to > from,
    );
  let start = from,
    end = to,
    index = children.findIndex((node) => sourceRange(node).from >= from),
    before: Fragment = { source: '', visible: '' },
    after: Fragment = { source: '', visible: '' };
  if (index < 0) index = children.length;
  if (from !== to) {
    if (
      selected.length < 2 ||
      selected.some(
        (node) =>
          node.type !== 'paragraph' ||
          !safeBlock(node) ||
          /^:::[\w-]+/.test(parsed.text.slice(sourceRange(node).from)),
      )
    )
      return unsupported();
    const first = selected[0]!,
      last = selected.at(-1)!;
    if (
      !('children' in first) ||
      !('children' in last) ||
      !visibleBoundary(parsed, first, from) ||
      !visibleBoundary(parsed, last, to)
    )
      return unsupported();
    const a = contentRange(first),
      b = contentRange(last);
    if (!a || !b) return unsupported();
    const left = fragment(parsed, first.children, a.from, from),
      right = fragment(parsed, last.children, to, b.to);
    if (!left || !right) return unsupported();
    const leftTail = trailingTextSpace(parsed.text, first).slice(0, Math.max(0, from - a.to));
    const rightTail = trailingTextSpace(parsed.text, last).slice(Math.max(0, to - b.to));
    before = { source: left.source + safeEdges(leftTail), visible: left.visible + leftTail };
    after = { ...right, source: right.source + rightTail };
    start = sourceRange(first).from;
    end = sourceRange(last).to;
    index = children.indexOf(first);
  } else if (
    children.some((node) => sourceRange(node).from <= from && sourceRange(node).to >= from)
  )
    return unsupported();
  const normalized = payload.replace(/\r\n|\r/g, '\n');
  if (/\n{3,}/.test(normalized))
    return unsupported('Три и более LF подряд требуют исходный режим; ввод сохранён');
  const chunks = normalized.split('\n\n'),
    sources = chunks.map((chunk) =>
      chunk
        .split('\n')
        .map((line) => safeEdges(visualInsert(parsed.text, line, 'text')))
        .join('  ' + eol),
    );
  sources[0] = before.source + sources[0]!;
  const caret = start + sources.join(eol + eol).length;
  sources[sources.length - 1] += after.source;
  const insert = sources.join(eol + eol),
    expected = chunks.map(
      (chunk, i) =>
        (i === 0 ? before.visible : '') + chunk + (i === chunks.length - 1 ? after.visible : ''),
    );
  const expectedNonempty = expected.filter((value) => value !== '');
  const next = parseMarkdown(parsed.text.slice(0, start) + insert + parsed.text.slice(end));
  const count = selected.length;
  const actual = next.tree.children.slice(index, index + expectedNonempty.length);
  if (
    next.tree.children.length !== children.length - count + expectedNonempty.length ||
    actual.some((node, i) => node.type !== 'paragraph' || visible(node) !== expectedNonempty[i]) ||
    shape(next.tree.children.slice(0, index)) !== shape(children.slice(0, index)) ||
    shape(next.tree.children.slice(index + expectedNonempty.length)) !==
      shape(children.slice(index + count))
  )
    return unsupported('Результат диапазона неоднозначен; исходник не изменён');
  return {
    ok: true,
    value: {
      body: { changes: [{ from: start, to: end, insert }] },
      selection: { anchor: caret, head: caret },
    },
  };
}

export function planParagraphEdit(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  action: ParagraphAction,
  lineEnding = preferredLineEnding(parsed.text),
): Result<MarkdownPlan, MarkdownCommandError> {
  if (
    !validSelection(parsed.text, selection) ||
    (action.kind === 'insert-text' &&
      validateSnapshot({ text: action.text, fileMetadata: { encoding: 'utf-8', bom: false } }) !==
        null)
  )
    return {
      ok: false,
      error: {
        code: 'invalid-input',
        message: 'Некорректный Unicode/диапазон структурной команды',
      },
    };
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  if (
    (action.kind === 'split-block' || action.kind === 'hard-break') &&
    from === to &&
    !parsed.tree.children.some(
      (node) => sourceRange(node).from <= from && sourceRange(node).to >= to,
    )
  ) {
    // A blank source gap is a real editable empty paragraph in the projection.
    const before = parsed.text.slice(0, from),
      after = parsed.text.slice(from);
    if (
      (before === '' || /(?:\r\n|\r|\n)[ \t]*$/.test(before)) &&
      (after === '' || /^[ \t]*(?:\r\n|\r|\n)/.test(after))
    ) {
      const insert = lineEnding + lineEnding;
      const preview = parseMarkdown(before + insert + after);
      if (
        preview.tree.children.length !== parsed.tree.children.length ||
        preview.tree.children.some(
          (node, i) =>
            node.type !== parsed.tree.children[i]!.type ||
            visible(node) !== visible(parsed.tree.children[i]!),
        )
      )
        return unsupported();
      return {
        ok: true,
        value: {
          body: { changes: [{ from, to, insert }] },
          selection: { anchor: from + insert.length, head: from + insert.length },
        },
      };
    }
  }
  if (action.kind === 'insert-text' && action.text === '' && from === to)
    return { ok: true, value: { body: { changes: [] }, selection } };
  const index = parsed.tree.children.findIndex(
    (node) => sourceRange(node).from <= from && sourceRange(node).to >= to,
  );
  const block = parsed.tree.children[index];
  if (!block && from === to && action.kind === 'join-backward') {
    // Удаляем один видимый пустой абзац, не захватывая одиночный CRLF.
    const endings = /(?:\r\n|\r(?!\n)|(?<!\r)\n){2}$/.exec(parsed.text.slice(0, from));
    if (endings) {
      const start = from - endings[0].length;
      const preview = parseMarkdown(parsed.text.slice(0, start) + parsed.text.slice(from));
      if (shape(preview.tree) === shape(parsed.tree))
        return {
          ok: true,
          value: {
            body: { changes: [{ from: start, to: from, insert: '' }] },
            selection: { anchor: start, head: start },
          },
        };
    }
  }
  if (!block && action.kind === 'insert-text')
    return planParagraphRange(parsed, selection, action.text, lineEnding);
  if (
    !block ||
    !safeBlock(block) ||
    !('children' in block) ||
    /^:::[\w-]+/.test(parsed.text.slice(sourceRange(block).from))
  )
    return unsupported();
  if (
    action.kind === 'split-block' &&
    block.type === 'heading' &&
    !block.children.length &&
    from === to
  ) {
    const range = sourceRange(block);
    const preview = parseMarkdown(parsed.text.slice(0, range.from) + parsed.text.slice(range.to));
    const expected = parsed.tree.children.filter((node) => node !== block);
    if (
      preview.tree.children.length !== expected.length ||
      preview.tree.children.some(
        (node, i) => node.type !== expected[i]!.type || visible(node) !== visible(expected[i]!),
      )
    )
      return unsupported();
    return {
      ok: true,
      value: {
        body: { changes: [{ ...range, insert: '' }] },
        selection: { anchor: range.from, head: range.from },
      },
    };
  }
  const content = contentRange(block);
  if (!content || !visibleBoundary(parsed, block, from) || !visibleBoundary(parsed, block, to))
    return unsupported();
  if (
    from === to &&
    from === visibleEdge(parsed, block, false) &&
    (action.kind === 'hard-break' || (action.kind === 'split-block' && block.type === 'heading'))
  ) {
    const start = sourceRange(block).from - (block.position!.start.column - 1);
    const previous = parsed.tree.children[index - 1];
    const gap = parsed.text.slice(previous ? sourceRange(previous).to : 0, start);
    const odd = (gap.match(/\r\n|\r|\n/g)?.length ?? 0) % 2 === 1;
    const insert = lineEnding + lineEnding;
    const preview = parseMarkdown(parsed.text.slice(0, start) + insert + parsed.text.slice(start));
    if (shape(preview.tree) !== shape(parsed.tree)) return unsupported();
    const caret = start + (odd ? lineEnding.length : 0);
    return {
      ok: true,
      value: {
        body: { changes: [{ from: start, to: start, insert }] },
        selection: { anchor: caret, head: caret },
      },
    };
  }
  const joining = action.kind === 'join-backward' || action.kind === 'join-forward';
  const before = joining
      ? { source: '', visible: '' }
      : fragment(parsed, block.children, content.from, from),
    after = joining
      ? { source: '', visible: '' }
      : fragment(parsed, block.children, to, content.to);
  if (!before || !after) return unsupported();
  const eol = lineEnding,
    range = sourceRange(block);
  const tail = trailingTextSpace(parsed.text, block);
  if (block.type === 'paragraph' && content.to + tail.length !== range.to) return unsupported();
  const endOfText = tail ? content.to + tail.length : visibleEdge(parsed, block, true);
  const beforeSpace = tail.slice(0, Math.max(0, from - content.to));
  const afterSpace = tail.slice(Math.max(0, to - content.to));
  let start = range.from,
    end = range.to,
    insert: string,
    caret: number,
    replaced = 1;
  let expected: readonly { readonly type: 'paragraph' | 'heading'; readonly text: string }[];
  const prefix = block.type === 'heading' ? '#'.repeat(block.depth) + ' ' : '';
  if (action.kind === 'join-backward' || action.kind === 'join-forward') {
    if (from !== to || block.type !== 'paragraph') return unsupported();
    const backward = action.kind === 'join-backward';
    if (from !== visibleEdge(parsed, block, !backward) && (backward || from !== endOfText))
      return unsupported();
    const other = parsed.tree.children[index + (backward ? -1 : 1)];
    if (!other) return { ok: true, value: { body: { changes: [] }, selection } };
    if (
      other.type !== 'paragraph' ||
      !safeBlock(other) ||
      /^:::[\w-]+/.test(parsed.text.slice(sourceRange(other).from))
    )
      return unsupported('Соединяются только соседние обычные абзацы');
    const otherContent = contentRange(other);
    if (!otherContent) return unsupported();
    const otherPart = fragment(parsed, other.children, otherContent.from, otherContent.to);
    const thisPart = fragment(parsed, block.children, content.from, content.to);
    if (!otherPart || !thisPart) return unsupported();
    const otherTail = parsed.text.slice(otherContent.to, sourceRange(other).to);
    if (!/^[ \t]*$/.test(otherTail)) return unsupported();
    const left = backward ? otherPart : thisPart,
      right = backward ? thisPart : otherPart;
    const leftTail = backward ? otherTail : tail,
      rightTail = backward ? tail : otherTail;
    start = backward ? sourceRange(other).from : range.from;
    end = backward ? range.to : sourceRange(other).to;
    insert = left.source + leftTail + right.source + rightTail;
    caret = start + left.source.length + leftTail.length;
    replaced = 2;
    expected = [{ type: 'paragraph', text: left.visible + leftTail + right.visible }];
  } else if (
    action.kind === 'split-block' ||
    (action.kind === 'hard-break' && block.type === 'paragraph' && from === to && to === endOfText)
  ) {
    insert = prefix + before.source + beforeSpace + eol + eol + after.source + afterSpace;
    caret = start + prefix.length + before.source.length + beforeSpace.length + eol.length * 2;
    expected = [
      { type: block.type as 'paragraph' | 'heading', text: before.visible },
      { type: 'paragraph', text: after.visible },
    ].filter((part) => part.text !== '') as typeof expected;
    if (!before.visible && block.type === 'heading') {
      insert = eol + eol + after.source + afterSpace;
      caret = start + eol.length * 2;
    }
  } else {
    if (action.kind === 'hard-break' && block.type !== 'paragraph')
      return unsupported('Hard break поддерживается в обычном абзаце');
    const payload = action.kind === 'hard-break' ? '\n' : action.text.replace(/\r\n|\r/g, '\n');
    if (block.type === 'heading' && payload.includes('\n'))
      return unsupported('Многострочная вставка в заголовок пока требует исходный режим');
    if (/\n{3,}/.test(payload))
      return unsupported(
        'Несколько пустых строк требуют ещё не подключённых пустых блоков; ввод сохранён',
      );
    const chunks = payload.split(/\n{2,}/),
      pieces = chunks.map((chunk) =>
        chunk
          .split('\n')
          .map((line) => safeEdges(visualInsert(parsed.text, line, 'text')))
          .join('  ' + eol),
      );
    pieces[0] = before.source + safeEdges(beforeSpace) + pieces[0]!;
    const last = pieces.length - 1;
    caret = start + prefix.length + pieces.join(eol + eol).length;
    pieces[last] += after.source + afterSpace;
    const texts = chunks.map(
      (chunk, at) =>
        (at === 0 ? before.visible + beforeSpace : '') + chunk + (at === last ? after.visible : ''),
    );
    if (texts.some((text) => !text))
      return unsupported(
        'Пустые результирующие блоки ещё не подключены; ввод сохранён для исходного режима',
      );
    insert = prefix + pieces.join(eol + eol);
    expected = texts.map((text, at) => ({
      type: at === 0 ? (block.type as 'paragraph' | 'heading') : 'paragraph',
      text,
    }));
  }
  const previewText = parsed.text.slice(0, start) + insert + parsed.text.slice(end),
    preview = parseMarkdown(previewText);
  const resultIndex = action.kind === 'join-backward' ? index - 1 : index;
  const changed = preview.tree.children.slice(resultIndex, resultIndex + expected.length);
  if (
    preview.tree.children.length !== parsed.tree.children.length - replaced + expected.length ||
    changed.length !== expected.length ||
    changed.some(
      (node, at) => node.type !== expected[at]!.type || visible(node) !== expected[at]!.text,
    )
  )
    return unsupported('Результат неоднозначен для Markdown; исходник не изменён');
  if (!validBoundary(previewText, caret)) return unsupported();
  // Сужаем исходный диапазон правки, не трогая совпадающие края блока.
  const raw = parsed.text.slice(start, end);
  let leading = 0,
    trailing = 0;
  while (leading < raw.length && leading < insert.length && raw[leading] === insert[leading])
    leading++;
  while (
    leading > 0 &&
    (!validBoundary(parsed.text, start + leading) || !validBoundary(insert, leading))
  )
    leading--;
  while (
    trailing < raw.length - leading &&
    trailing < insert.length - leading &&
    raw[raw.length - trailing - 1] === insert[insert.length - trailing - 1]
  )
    trailing++;
  while (
    trailing > 0 &&
    (!validBoundary(parsed.text, end - trailing) ||
      !validBoundary(insert, insert.length - trailing))
  )
    trailing--;
  return {
    ok: true,
    value: {
      body: {
        changes:
          raw === insert
            ? []
            : [
                {
                  from: start + leading,
                  to: end - trailing,
                  insert: insert.slice(leading, insert.length - trailing),
                },
              ],
      },
      selection: { anchor: caret, head: caret },
    },
  };
}
