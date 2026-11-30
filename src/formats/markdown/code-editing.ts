import { preferredLineEnding, validSelection, validateSnapshot } from '../../core';
import type { Result, SourceSelection } from '../../core';
import type { Code, Nodes } from 'mdast';
import type { MarkdownCommandError, MarkdownPlan } from './basic-formatting';
import { parseMarkdown, sourceRange, visualInsert } from './markdown';
import type { ParsedMarkdown } from './markdown';
import { mapText } from './source-map';
import { planParagraphEdit } from './paragraph-editing';

export type CodeAction =
  | { readonly kind: 'insert-code-block'; readonly language: string }
  | { readonly kind: 'remove-code-block' | 'thematic-break-insert' | 'thematic-break-remove' }
  | { readonly kind: 'set-code-language'; readonly language: string }
  | { readonly kind: 'replace-text'; readonly insert: string }
  | { readonly kind: 'insert-text'; readonly text: string };
const fail = (
  message = 'Выберите совместимый блок; неоднозначный диапазон требует исходный режим',
): Result<never, MarkdownCommandError> => ({ ok: false, error: { code: 'unsupported', message } });
const shape = (node: unknown) =>
  JSON.stringify(node, (key, value: unknown) => (key === 'position' ? undefined : value));
const run = (text: string, marker: string) => {
  let maximum = 0;
  for (const match of text.matchAll(marker === '`' ? /`+/g : /~+/g))
    maximum = Math.max(maximum, match[0].length);
  return maximum;
};
export const validCodeLanguage = (language: string) => /^[\p{L}\p{N}_+-]*$/u.test(language);

/** Absolute source boundaries for the literal code value; no synthetic source characters. */
export function codeSourceMap(text: string, node: Code) {
  const value = node.value.replace(/\r\n|\r/g, '\n');
  const range = sourceRange(node),
    raw = text.slice(range.from, range.to);
  const opening = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)(\r\n|\r|\n|$)/.exec(raw);
  if (opening) {
    const start = range.from + opening[0].length;
    const mapped = mapText(text.slice(start, range.to));
    if (mapped.text.slice(0, value.length) !== value) return null;
    const boundaries = mapped.boundaries
      .slice(0, value.length + 1)
      .map((n) => (n === null ? null : n + start));
    if (boundaries.length !== value.length + 1) return null;
    return {
      boundaries,
      opening,
      info: opening[3]!,
      language: node.lang ?? '',
      start,
      end: boundaries.at(-1)!,
    };
  }
  const boundaries: (number | null)[] = [];
  let visible = '',
    offset = range.from;
  const lineStart =
    Math.max(text.lastIndexOf('\n', range.from - 1), text.lastIndexOf('\r', range.from - 1)) + 1;
  if (!/^(?: {4}|\t)/.test(text.slice(lineStart))) return null;
  for (const line of raw.split(/(?<=\n)|(?<=\r)(?!\n)/)) {
    const indent = /^(?: {4}|\t)/.exec(line)?.[0] ?? '';
    if (!indent && line.trim()) return null;
    const content = line.slice(indent.length),
      mapped = mapText(content);
    for (let n = 0; n < mapped.text.length; n++)
      boundaries.push(
        mapped.boundaries[n] === null ? null : offset + indent.length + mapped.boundaries[n]!,
      );
    visible += mapped.text;
    offset += line.length;
  }
  boundaries.push(range.to);
  if (visible !== value) return null;
  return { boundaries, opening: null, info: '', language: '', start: range.from, end: range.to };
}
function visible(node: Nodes): string | null {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'break') return '\n';
  if (
    ['paragraph', 'heading', 'strong', 'emphasis', 'delete', 'link', 'linkReference'].includes(
      node.type,
    ) &&
    'children' in node
  ) {
    const parts = node.children.map(visible);
    return parts.some((p) => p === null) ? null : parts.join('');
  }
  return null;
}
export function planCodeEdit(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  action: CodeAction,
): Result<MarkdownPlan, MarkdownCommandError> {
  if (!validSelection(parsed.text, selection)) return fail();
  if ('language' in action && !validCodeLanguage(action.language))
    return fail('Язык: только буквы, цифры и _+-');
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  const index = parsed.tree.children.findIndex(
    (n) => sourceRange(n).from <= from && sourceRange(n).to >= to,
  );
  const node = parsed.tree.children[index],
    eol = preferredLineEnding(parsed.text);
  if (action.kind === 'insert-text' && node?.type !== 'code')
    return planParagraphEdit(parsed, selection, action);
  let start = node ? sourceRange(node).from : from,
    end = node ? sourceRange(node).to : to;
  let insert = '',
    caret = start,
    expectedValue: string | null = null,
    expectedLanguage: string | null = null;
  let expectedType: 'code' | 'thematicBreak' | 'paragraph' | null = null;
  if (action.kind === 'thematic-break-insert') {
    if (!node && from !== to) return fail();
    start = end = node ? sourceRange(node).to : from;
    insert =
      (start ? eol + eol : '') +
      '---' +
      (start < parsed.text.length &&
      !/^\n[ \t]*\n/.test(parsed.text.slice(start).replace(/\r\n|\r/g, '\n'))
        ? eol + eol
        : '');
    caret = start + (start ? 2 * eol.length : 0);
  } else if (action.kind === 'thematic-break-remove') {
    if (node?.type !== 'thematicBreak') return fail('Выберите разделитель');
  } else if (action.kind === 'insert-code-block') {
    if (node && node.type !== 'paragraph' && node.type !== 'heading') return fail();
    if (!node && (from !== to || /\S/.test(parsed.text.slice(from, to)))) return fail();
    const body = node ? (visible(node)?.replace(/\r\n|\r/g, '\n') ?? null) : '';
    if (body === null) return fail();
    const fence = '`'.repeat(Math.max(3, run(body, '`') + 1));
    insert = fence + action.language + eol + body.replace(/\n/g, eol) + eol + fence;
    expectedValue = body;
    expectedLanguage = action.language;
    expectedType = 'code';
    caret = start + fence.length + action.language.length + eol.length;
  } else {
    if (node?.type !== 'code') return fail('Выберите блок кода');
    const map = codeSourceMap(parsed.text, node);
    if (!map) return fail();
    if (action.kind === 'remove-code-block') {
      const body = node.value.replace(/\r\n|\r/g, '\n');
      if (/\n{3,}/.test(body))
        return fail('Снятие блока с несколькими пустыми строками требует исходный режим');
      insert = body
        .split('\n\n')
        .map((part) =>
          part
            .split('\n')
            .map((line) =>
              visualInsert(parsed.text, line, 'text').replace(/^ +| +$/g, (s) =>
                '&#32;'.repeat(s.length),
              ),
            )
            .join('  ' + eol),
        )
        .join(eol + eol);
      expectedType = 'paragraph';
    } else {
      let body = node.value.replace(/\r\n|\r/g, '\n'),
        bodyOffset = 0;
      if (action.kind === 'replace-text' || action.kind === 'insert-text') {
        const payload = action.kind === 'replace-text' ? action.insert : action.text;
        if (validateSnapshot({ text: payload, fileMetadata: { encoding: 'utf-8', bom: false } }))
          return fail('Некорректный Unicode');
        const a = map.boundaries.indexOf(from),
          b = map.boundaries.indexOf(to);
        if (a < 0 || b < 0) return fail('Выберите тело кода, не fence');
        const normalized = payload.replace(/\r\n|\r/g, '\n');
        body = body.slice(0, a) + normalized + body.slice(b);
        bodyOffset = a + normalized.length;
      }
      expectedValue = body;
      expectedType = 'code';
      expectedLanguage = action.kind === 'set-code-language' ? action.language : (node.lang ?? '');
      if (map.opening) {
        const old = map.opening[2]!,
          marker = old[0]!;
        const fence = marker.repeat(Math.max(old.length, run(body, marker) + 1));
        const info =
          action.kind === 'set-code-language'
            ? action.language
              ? action.language + (node.meta ? ' ' + node.meta : '')
              : ''
            : map.info;
        if (/\p{Cc}/u.test(info)) return fail('Info string содержит управляющие символы');
        const payload =
          action.kind === 'replace-text'
            ? action.insert
            : action.kind === 'insert-text'
              ? action.text
              : '';
        const rawBody =
          action.kind === 'set-code-language'
            ? parsed.text.slice(map.start, map.end)
            : parsed.text.slice(map.start, from) +
              payload.replace(/\r\n|\r|\n/g, eol) +
              parsed.text.slice(to, map.end);
        const tail = parsed.text.slice(map.end, end);
        const closing = /(\r\n|\r|\n)( {0,3})(`{3,}|~{3,})([ \t]*)$/.exec(tail);
        insert =
          map.opening[1]! +
          fence +
          info +
          (map.opening[4] || eol) +
          rawBody +
          (closing
            ? closing[1]! +
              closing[2]! +
              (fence.length > old.length
                ? marker.repeat(Math.max(fence.length, closing[3]!.length))
                : closing[3]!) +
              closing[4]!
            : tail);
      } else {
        // Include first-line indentation in the bounded replacement.
        start =
          Math.max(
            parsed.text.lastIndexOf('\n', start - 1),
            parsed.text.lastIndexOf('\r', start - 1),
          ) + 1;
        if (action.kind === 'set-code-language') {
          const fence = '`'.repeat(Math.max(3, run(body, '`') + 1));
          insert = fence + action.language + eol + body.replace(/\n/g, eol) + eol + fence;
        } else {
          const payload =
            action.kind === 'replace-text'
              ? action.insert
              : action.kind === 'insert-text'
                ? action.text
                : '';
          insert = !/[\r\n]/.test(payload + parsed.text.slice(from, to))
            ? parsed.text.slice(start, from) + payload + parsed.text.slice(to, end)
            : body
                .split('\n')
                .map((line) => '    ' + line)
                .join(eol);
        }
      }
      let local = parseMarkdown(insert).tree.children[0];
      if (local?.type === 'code' && local.value.replace(/\r\n|\r/g, '\n') !== body) {
        if (!map.opening) {
          const fence = '`'.repeat(Math.max(3, run(body, '`') + 1));
          insert = fence + eol + body.replace(/\n/g, eol) + eol + fence;
        } else {
          const marker = map.opening[2]![0]!;
          insert += eol + marker.repeat(Math.max(map.opening[2]!.length, run(body, marker) + 1));
        }
        local = parseMarkdown(insert).tree.children[0];
      }
      if (local?.type !== 'code') return fail();
      const nextMap = codeSourceMap(insert, local);
      if (!nextMap) return fail();
      caret = start + nextMap.boundaries[bodyOffset]!;
    }
  }
  const preview = parseMarkdown(parsed.text.slice(0, start) + insert + parsed.text.slice(end));
  const before = parsed.tree.children.filter(
    (n) => sourceRange(n).to <= start && (n !== node || action.kind === 'thematic-break-insert'),
  );
  const after = parsed.tree.children.filter(
    (n) => sourceRange(n).from >= end && (n !== node || action.kind === 'thematic-break-insert'),
  );
  const changed = preview.tree.children.slice(
    before.length,
    preview.tree.children.length - after.length,
  );
  if (
    shape(preview.tree.children.slice(0, before.length)) !== shape(before) ||
    shape(preview.tree.children.slice(preview.tree.children.length - after.length)) !== shape(after)
  )
    return fail('Соседние блоки изменились; команда отклонена');
  if (
    expectedType === 'code' &&
    (changed.length !== 1 ||
      changed[0]?.type !== 'code' ||
      changed[0].value.replace(/\r\n|\r/g, '\n') !== expectedValue ||
      (changed[0].lang ?? '') !== expectedLanguage)
  )
    return fail();
  if (
    expectedType === 'paragraph' &&
    (changed.some((n) => n.type !== 'paragraph') ||
      changed
        .map(visible)
        .join('\n\n')
        .replace(/\r\n|\r/g, '\n') !==
        (node?.type === 'code' ? node.value.replace(/\r\n|\r/g, '\n') : ''))
  )
    return fail();
  if (action.kind === 'thematic-break-remove' && changed.length) return fail();
  if (
    action.kind === 'thematic-break-insert' &&
    !preview.tree.children.some((n) => n.type === 'thematicBreak' && sourceRange(n).from === caret)
  )
    return fail();
  return {
    ok: true,
    value: {
      body: {
        changes: parsed.text.slice(start, end) === insert ? [] : [{ from: start, to: end, insert }],
      },
      selection: { anchor: caret, head: caret },
    },
  };
}
