import { validSelection, validateSnapshot } from '../../core';
import type { Result, SourceSelection } from '../../core';
import type { Nodes } from 'mdast';
import { descendants, parseMarkdown, sourceRange, visualInsert } from './markdown';
import type { ParsedMarkdown } from './markdown';
import type { MarkdownCommandError, MarkdownPlan } from './basic-formatting';
import { mapText } from './source-map';
import { localImagePath } from './image-path';

export type LinkAction =
  | { readonly kind: 'remove-link' | 'remove-image' }
  | {
      readonly kind: 'set-link';
      readonly url?: string;
      readonly title?: string;
      readonly label?: string;
      readonly convertReference?: boolean;
    }
  | {
      readonly kind: 'set-image';
      readonly url?: string;
      readonly title?: string;
      readonly alt?: string;
      readonly convertReference?: boolean;
    };
export type UrlTarget = {
  readonly kind: 'external' | 'relative' | 'fragment';
  readonly value: string;
};
export function classifyMarkdownUrl(url: string): UrlTarget | null {
  if (!url || /\p{Cc}/u.test(url) || /\s/.test(url) || url.startsWith('//') || url.startsWith('\\'))
    return null;
  if (/^https?:\/\//i.test(url)) {
    const host = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1];
    if (!host || !/^(?:\[[0-9a-f:.]+\]|[\p{L}\p{N}.-]+)(?::\d+)?$/iu.test(host)) return null;
    const port = /:(\d+)$/.exec(host)?.[1];
    if (port && Number(port) > 65535) return null;
    return { kind: 'external', value: url };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    return null;
  }
  if (/\p{Cc}/u.test(decoded)) return null;
  if (url.startsWith('#')) return { kind: 'fragment', value: decoded.slice(1) };
  if (
    /[:\p{Cc}]/u.test(decoded) ||
    decoded.startsWith('/') ||
    decoded.startsWith('\\') ||
    decoded.includes('?')
  )
    return null;
  return { kind: 'relative', value: decoded };
}
export function inlineText(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') return node.value;
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  if (node.type === 'break') return '\n';
  return 'children' in node ? node.children.map(inlineText).join('') : '';
}
export function markdownLinkContext(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  image = false,
) {
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  const node = descendants(parsed.tree)
    .filter(
      (node) =>
        (image ? ['image', 'imageReference'] : ['link', 'linkReference']).includes(node.type) &&
        sourceRange(node).from <= from &&
        sourceRange(node).to >= to,
    )
    .at(-1);
  if (!node || !['link', 'linkReference', 'image', 'imageReference'].includes(node.type))
    return null;
  const definition =
    'identifier' in node
      ? descendants(parsed.tree).find(
          (n) =>
            n.type === 'definition' &&
            n.identifier.toLowerCase() === String(node.identifier).toLowerCase(),
        )
      : null;
  const target = 'url' in node ? node : definition?.type === 'definition' ? definition : null;
  if (!target) return null;
  return {
    node,
    url: target.url,
    title: target.title ?? '',
    label: inlineText(node),
    reference: 'identifier' in node,
  };
}
export function markdownHeadings(parsed: ParsedMarkdown) {
  const used = new Set<string>();
  return descendants(parsed.tree)
    .filter((n) => n.type === 'heading')
    .map((node) => {
      const base =
        inlineText(node)
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '')
          .replace(/\s+/g, '-')
          .replace(/^-+|-+$/g, '') || 'section';
      let id = base,
        suffix = 0;
      while (used.has(id)) id = base + '-' + ++suffix;
      used.add(id);
      return {
        id,
        from: sourceRange(descendants(node).find((child) => child.type === 'text') ?? node).from,
      };
    });
}
const fail = (
  message = 'Выберите совместимый текст/ссылку; защищённая разметка требует исходный режим',
): Result<never, MarkdownCommandError> => ({ ok: false, error: { code: 'unsupported', message } });
const shape = (node: unknown) =>
  JSON.stringify(node, (key, value: unknown) => (key === 'position' ? undefined : value));
export function planLinkEdit(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  action: LinkAction,
): Result<MarkdownPlan, MarkdownCommandError> {
  if (!validSelection(parsed.text, selection)) return fail();
  const image = action.kind.endsWith('image'),
    context = markdownLinkContext(parsed, selection, image);
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  const empty = !parsed.tree.children.length && from === to && !parsed.text.trim();
  const all = descendants(parsed.tree);
  if (
    all.some(
      (n) =>
        ['html', 'code', 'inlineCode', 'footnoteDefinition', 'footnoteReference'].includes(
          n.type,
        ) &&
        sourceRange(n).from < to &&
        sourceRange(n).to > from,
    )
  )
    return fail();
  const removing = action.kind === 'remove-link' || action.kind === 'remove-image';
  if (removing && !context) return fail();
  const range = context ? sourceRange(context.node) : { from, to };
  const trailingImageSpace = (end: number) =>
    action.kind === 'set-image' &&
    !context &&
    from === to &&
    end < from &&
    /^[ \t]+$/.test(parsed.text.slice(end, from));
  const covers = (n: Nodes) => {
    const position = sourceRange(n);
    return (
      position.from <= range.from && (position.to >= range.to || trailingImageSpace(position.to))
    );
  };
  const block = all.find(
    (n) => ['paragraph', 'heading', 'tableCell'].includes(n.type) && covers(n),
  );
  if ((!block && !empty) || (block && descendants(block).some((n) => n.type === 'html')))
    return fail();
  const labelRange =
    context && 'children' in context.node && context.node.children.length
      ? {
          from: sourceRange(context.node.children[0]!).from,
          to: sourceRange(context.node.children.at(-1)!).to,
        }
      : null;
  const rawLabel =
    labelRange && parsed.text[range.from] === '['
      ? parsed.text.slice(labelRange.from, labelRange.to)
      : context
        ? visualInsert(parsed.text, context.label, 'text')
        : parsed.text.slice(from, to);
  let insert: string;
  if (removing) {
    insert = image ? '' : rawLabel;
    if (
      !image &&
      context &&
      'children' in context.node &&
      descendants(parseMarkdown(insert).tree).some(
        (node) => node.type === 'link' || node.type === 'linkReference',
      )
    ) {
      const escaped = (node: Nodes): string => {
        if (node.type === 'text') return visualInsert(parsed.text, node.value, 'text');
        if ('children' in node && node.children.length) {
          const range = sourceRange(node),
            first = sourceRange(node.children[0]!).from,
            last = sourceRange(node.children.at(-1)!).to;
          return (
            parsed.text.slice(range.from, first) +
            node.children.map(escaped).join('') +
            parsed.text.slice(last, range.to)
          );
        }
        return parsed.text.slice(sourceRange(node).from, sourceRange(node).to);
      };
      insert = context.node.children.map(escaped).join('');
    }
  } else {
    const request = action as Extract<LinkAction, { kind: 'set-link' | 'set-image' }>;
    const label = 'label' in request ? request.label : 'alt' in request ? request.alt : undefined;
    const url = request.url ?? context?.url ?? '';
    const title = request.title ?? context?.title ?? '';
    const destinationChanged = !context || url !== context.url || title !== context.title;
    if (destinationChanged) {
      const target = classifyMarkdownUrl(url);
      if (!target || (image && target.kind !== 'external' && !localImagePath(url)))
        return fail('Недопустимый адрес ссылки/изображения');
    }
    if (/[\r\n]/.test(title) || /\p{Cc}/u.test(title))
      return fail('Заголовок не должен содержать управляющие символы');
    if (
      label !== undefined &&
      (/[\r\n]/.test(label) ||
        validateSnapshot({ text: label, fileMetadata: { encoding: 'utf-8', bom: false } }))
    )
      return fail('Некорректный текст подписи');
    if (context?.reference && destinationChanged && !request.convertReference)
      return fail('Подтвердите преобразование этого reference-употребления в inline');
    if (!image && label === '') return fail('Введите непустую подпись ссылки');
    if (
      context &&
      !context.reference &&
      !destinationChanged &&
      !image &&
      labelRange &&
      parsed.text[range.from] === '['
    ) {
      insert =
        label === undefined
          ? parsed.text.slice(range.from, range.to)
          : parsed.text.slice(range.from, labelRange.from) +
            visualInsert(parsed.text, label, 'text') +
            parsed.text.slice(labelRange.to, range.to);
    } else if (context?.reference && !destinationChanged) {
      const raw = parsed.text.slice(range.from, range.to);
      let close = -1,
        depth = 1;
      for (let i = image ? 2 : 1; i < raw.length; i++) {
        if (raw[i] === '\\') i++;
        else if (raw[i] === '[') depth++;
        else if (raw[i] === ']' && --depth === 0) {
          close = i;
          break;
        }
      }
      if (close < 0 || (!image && !labelRange)) return fail();
      const start = image ? 2 : 1;
      const changedLabel =
        label === undefined ? raw.slice(start, close) : visualInsert(parsed.text, label, 'text');
      insert = raw.slice(0, start) + changedLabel + raw.slice(close);
    } else if (
      image &&
      context &&
      !destinationChanged &&
      'alt' in request &&
      request.alt !== undefined
    ) {
      const raw = parsed.text.slice(range.from, range.to),
        altEnd = /^!\[(?:\\.|[^\]\\])*\]/.exec(raw)?.[0].length;
      if (!altEnd) return fail();
      insert = '![' + visualInsert(parsed.text, request.alt, 'text') + raw.slice(altEnd - 1);
    } else {
      if (!context) {
        const leaf = all.find((n) => n.type === 'text' && covers(n));
        const leafRange = leaf ? sourceRange(leaf) : null;
        const boundaries =
          leafRange && !trailingImageSpace(leafRange.to)
            ? mapText(parsed.text.slice(leafRange.from, leafRange.to), true).boundaries
            : null;
        if (
          !empty &&
          (!leafRange ||
            (boundaries &&
              (!boundaries.includes(from - leafRange.from) ||
                !boundaries.includes(to - leafRange.from))) ||
            all.some(
              (n) =>
                ['link', 'linkReference'].includes(n.type) &&
                sourceRange(n).from <= from &&
                sourceRange(n).to >= to,
            ))
        )
          return fail();
      }
      const body = label === undefined ? rawLabel : visualInsert(parsed.text, label, 'text');
      if (!image && !body) return fail('Введите непустую подпись ссылки');
      const destination = url.replace(/[\\<>]/g, (c) => '\\' + c);
      const quoted = title ? ' "' + title.replace(/[\\"]/g, (c) => '\\' + c) + '"' : '';
      // Angle destinations keep parentheses unambiguous. Ordinary URLs retain the compact spelling.
      insert =
        (image ? '!' : '') +
        '[' +
        body +
        '](' +
        (/[()]/.test(url) ? '<' + destination + '>' : destination) +
        quoted +
        ')';
    }
  }
  const next = parseMarkdown(
    parsed.text.slice(0, range.from) + insert + parsed.text.slice(range.to),
  );
  const top = empty ? 0 : parsed.tree.children.findIndex(covers);
  const removesBlock =
    action.kind === 'remove-image' &&
    block?.type === 'paragraph' &&
    'children' in block &&
    block.children.length === 1 &&
    block.children[0] === context?.node;
  if (
    top < 0 ||
    next.tree.children.length !==
      parsed.tree.children.length + (empty ? 1 : removesBlock ? -1 : 0) ||
    shape(next.tree.children.slice(0, top)) !== shape(parsed.tree.children.slice(0, top)) ||
    shape(next.tree.children.slice(top + (removesBlock ? 0 : 1))) !==
      shape(parsed.tree.children.slice(top + (empty ? 0 : 1)))
  )
    return fail('Результат изменяет соседей; операция отклонена');
  const newNode =
    next.tree.children[top] &&
    descendants(next.tree.children[top]!).find(
      (n) =>
        (image ? ['image', 'imageReference'] : ['link', 'linkReference']).includes(n.type) &&
        sourceRange(n).from === range.from &&
        sourceRange(n).to === range.from + insert.length,
    );
  if (!removing && !newNode) return fail('Разметка подписи неоднозначна');
  if (
    context &&
    !image &&
    labelRange &&
    (removing || (action.kind === 'set-link' && action.label === undefined))
  ) {
    const expected = inlineText(context.node),
      afterText = inlineText(next.tree.children[top]!);
    if (!afterText.includes(expected)) return fail();
  }
  const at = range.from + (removing ? 0 : image ? 2 : 1);
  return {
    ok: true,
    value: {
      body: {
        changes: parsed.text.slice(range.from, range.to) === insert ? [] : [{ ...range, insert }],
      },
      selection: { anchor: at, head: at },
    },
  };
}
