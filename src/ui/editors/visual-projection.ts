import { Schema, Fragment, Slice } from 'prosemirror-model';
import type { Mark, Node as PMNode, NodeSpec, TagParseRule } from 'prosemirror-model';
import {
  descendants,
  imageAltRange,
  localImagePath,
  mapText,
  parseMarkdown,
  sourceRange,
  trailingTextSpace,
  sourceToText,
  tableCellRange,
  codeSourceMap,
} from '../../formats';
import type { Nodes, ParsedMarkdown, TextMap } from '../../formats';

const block = (tag: string): NodeSpec => ({
  group: 'block',
  content: 'block*',
  parseDOM: [{ tag }],
  toDOM: () => [tag, 0],
});
const textblock = (tag: string): NodeSpec => ({
  group: 'block',
  content: 'inline*',
  whitespace: 'pre',
  parseDOM: [{ tag, preserveWhitespace: 'full' }],
  toDOM: () => [tag, 0],
});
export const visualSchema = new Schema({
  nodes: {
    doc: { content: 'block*' },
    text: { group: 'inline' },
    paragraph: textblock('p'),
    heading: {
      ...textblock('h1'),
      attrs: { level: { default: 1 } },
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
        tag: `h${level}`,
        attrs: { level },
        preserveWhitespace: 'full' as const,
      })),
      toDOM: (node) => [`h${node.attrs['level']}`, 0],
    },
    blockquote: block('blockquote'),
    bullet_list: block('ul'),
    ordered_list: {
      ...block('ol'),
      attrs: { start: { default: 1 } },
      toDOM: (node) => ['ol', { start: node.attrs['start'] }, 0],
    },
    list_item: {
      ...block('li'),
      attrs: { checked: { default: null }, key: { default: 0 } },
      parseDOM: [
        {
          tag: 'li',
          getAttrs: (element) => {
            const key = Number(element.getAttribute('data-list-key') ?? 0),
              task = element.hasAttribute('data-task-item')
                ? element.querySelector(':scope > span input[data-task-key]')
                : null;
            return {
              key: Number.isSafeInteger(key) && key >= 0 ? key : 0,
              checked: task ? task.hasAttribute('checked') : null,
            };
          },
        },
      ],
      toDOM: (node) =>
        node.attrs['checked'] === null
          ? ['li', { 'data-list-key': node.attrs['key'] }, 0]
          : [
              'li',
              { 'data-task-item': '', 'data-list-key': node.attrs['key'] },
              [
                'span',
                { contenteditable: 'false' },
                [
                  'input',
                  {
                    type: 'checkbox',
                    'aria-label': 'Задача',
                    'data-task-key': node.attrs['key'],
                    ...(node.attrs['checked'] ? { checked: 'checked' } : {}),
                  },
                ],
              ],
              ['div', 0],
            ],
    },
    table: {
      group: 'block',
      content: 'table_row+',
      parseDOM: [{ tag: 'table' }],
      toDOM: () => ['table', ['tbody', 0]],
    },
    table_row: { content: 'table_cell+', parseDOM: [{ tag: 'tr' }], toDOM: () => ['tr', 0] },
    table_cell: {
      content: 'inline*',
      whitespace: 'pre',
      parseDOM: [
        ...(['td', 'th'] as const).map<TagParseRule>((tag) => ({
          tag,
          preserveWhitespace: 'full' as const,
          getAttrs: (element) => ({
            header: tag === 'th',
            alignment: ['left', 'center', 'right'].includes(element.style.textAlign)
              ? element.style.textAlign
              : null,
          }),
        })),
      ],
      attrs: { header: { default: false }, alignment: { default: null } },
      toDOM: (node) => [
        node.attrs['header'] ? 'th' : 'td',
        { style: node.attrs['alignment'] ? `text-align: ${node.attrs['alignment']}` : '' },
        0,
      ],
    },
    code_block: {
      group: 'block',
      content: 'text*',
      code: true,
      marks: '',
      parseDOM: [
        {
          tag: 'pre:not([data-opaque])',
          preserveWhitespace: 'full',
          getAttrs: (element) => ({
            info: element.getAttribute('data-code-info') ?? '',
            language: element.getAttribute('data-code-language') ?? '',
          }),
        },
      ],
      attrs: { info: { default: '' }, language: { default: '' } },
      toDOM: (node) => [
        'pre',
        { 'data-code-info': node.attrs['info'], 'data-code-language': node.attrs['language'] },
        ['code', 0],
      ],
    },
    hard_break: { group: 'inline', inline: true, selectable: false, toDOM: () => ['br'] },
    rule: { group: 'block', atom: true, toDOM: () => ['hr'] },
    opaque: {
      group: 'block',
      atom: true,
      attrs: { raw: {}, from: {}, to: {} },
      toDOM: (node) => [
        'pre',
        {
          'data-opaque': '',
          'data-source-from': node.attrs['from'],
          contenteditable: 'false',
          title: 'Редактируется в исходном режиме',
        },
        node.attrs['raw'],
      ],
    },
    opaque_inline: {
      group: 'inline',
      inline: true,
      atom: true,
      attrs: { raw: {}, from: {}, to: {} },
      toDOM: (node) => [
        'code',
        { 'data-opaque': '', 'data-source-from': node.attrs['from'], contenteditable: 'false' },
        node.attrs['raw'],
      ],
    },
    image: {
      group: 'inline',
      inline: true,
      atom: true,
      attrs: { alt: {}, from: {}, to: {}, url: { default: null }, remote: { default: false } },
      toDOM: (node) => [
        'span',
        {
          'data-image-alt': node.attrs['alt'],
          contenteditable: 'false',
          role: 'img',
          'aria-label': `Изображение: ${node.attrs['alt']}`,
        },
        '▧ ',
        node.attrs['alt'],
      ],
    },
  },
  marks: {
    strong: { parseDOM: [{ tag: 'strong' }], toDOM: () => ['strong', 0] },
    emphasis: { parseDOM: [{ tag: 'em' }], toDOM: () => ['em', 0] },
    strike: { parseDOM: [{ tag: 's' }], toDOM: () => ['s', 0] },
    code: { code: true, parseDOM: [{ tag: 'code' }], toDOM: () => ['code', 0] },
    link: {
      attrs: { key: { default: 0 } },
      parseDOM: [
        {
          tag: 'span[data-markdown-link]',
          getAttrs: (element) => {
            const key = Number(element.getAttribute('data-markdown-link'));
            return Number.isSafeInteger(key) && key >= 0 ? { key } : false;
          },
        },
      ],
      toDOM: (mark) => [
        'span',
        { 'data-markdown-link': mark.attrs['key'], title: 'Ссылка: открытие отдельной кнопкой' },
        0,
      ],
    },
  },
});

export interface Span {
  readonly from: number;
  readonly to: number;
  readonly pmFrom: number;
  readonly pmTo: number;
  readonly map: TextMap | null;
  readonly context: 'text' | 'code' | 'inlineCode';
  readonly editable: boolean;
}
export interface Projection {
  readonly tasks: readonly number[];
  readonly parsed: ParsedMarkdown;
  readonly doc: PMNode;
  readonly spans: readonly Span[];
}

export function visualProjection(text: string, revision = 0, cached?: ParsedMarkdown): Projection {
  const parsed =
      cached?.sourceRevision === revision && cached.text === text
        ? cached
        : parseMarkdown(text, revision),
    spans: Span[] = [];
  let linkKey = 0;
  const tasks: number[] = [];
  const definitions = new Map<string, string>();
  function collectDefinitions(node: Nodes): void {
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if (['root', 'blockquote', 'list', 'listItem'].includes(node.type) && 'children' in node)
      for (const child of node.children) collectDefinitions(child);
  }
  collectDefinitions(parsed.tree);
  const make = (
    name: string,
    attrs: Record<string, unknown> | null = null,
    children: PMNode[] = [],
  ) => visualSchema.nodes[name]!.create(attrs, children);
  function opaque(node: Nodes, at: number, inline = false): PMNode {
    const range = sourceRange(node);
    spans.push({ ...range, pmFrom: at, pmTo: at + 1, map: null, context: 'text', editable: false });
    return make(inline ? 'opaque_inline' : 'opaque', {
      ...range,
      raw: text.slice(range.from, range.to),
    });
  }
  function literal(
    raw: string,
    value: string,
    from: number,
    at: number,
    marks: Mark[],
    context: Span['context'],
  ): PMNode[] | null {
    const map = mapText(raw, context === 'text');
    const visible = value.replace(/\r\n|\r/g, '\n');
    if (map.text !== visible) return null;
    spans.push({
      from,
      to: from + raw.length,
      pmFrom: at,
      pmTo: at + visible.length,
      map,
      context,
      editable: true,
    });
    return visible ? [visualSchema.text(visible, marks)] : [];
  }
  function inline(nodes: readonly Nodes[], at: number, marks: Mark[] = [], tail = ''): PMNode[] {
    const result: PMNode[] = [];
    let position = at;
    for (const node of nodes) {
      const range = sourceRange(node);
      let created: PMNode[];
      if (node.type === 'text') {
        const space = node === nodes.at(-1) ? tail : '';
        created = literal(
          text.slice(range.from, range.to) + space,
          node.value + space,
          range.from,
          position,
          marks,
          'text',
        ) ?? [opaque(node, position, true)];
        if (space && created[0]?.isText) tail = '';
      } else if (node.type === 'inlineCode') {
        const raw = text.slice(range.from, range.to),
          marker = /^`+/.exec(raw)?.[0].length ?? 0;
        let body = raw.slice(marker, raw.length - marker),
          start = range.from + marker;
        if (body.startsWith(' ') && body.endsWith(' ') && /[^ ]/.test(body)) {
          body = body.slice(1, -1);
          start++;
        }
        created = literal(
          body,
          node.value,
          start,
          position,
          [...marks, visualSchema.marks['code']!.create()],
          'inlineCode',
        ) ?? [opaque(node, position, true)];
      } else if (node.type === 'image' || node.type === 'imageReference') {
        const alt = imageAltRange(text, node) ?? range;
        const url = node.type === 'image' ? node.url : definitions.get(node.identifier);
        spans.push({
          ...range,
          pmFrom: position,
          pmTo: position + 1,
          map: null,
          context: 'text',
          editable: false,
        });
        created = [
          make('image', {
            alt: node.alt ?? '',
            ...range,
            altFrom: alt.from,
            altTo: alt.to,
            url: url && localImagePath(url) ? url : null,
            remote: !!url && /^https?:\/\//i.test(url),
          }),
        ];
      } else if (node.type === 'break') {
        spans.push({
          ...range,
          pmFrom: position,
          pmTo: position + 1,
          map: null,
          context: 'text',
          editable: false,
        });
        created = [make('hard_break')];
      } else if (
        node.type === 'strong' ||
        node.type === 'emphasis' ||
        node.type === 'delete' ||
        node.type === 'link' ||
        node.type === 'linkReference'
      ) {
        const mark =
          node.type === 'delete' ? 'strike' : node.type.startsWith('link') ? 'link' : node.type;
        created = inline(node.children, position, [
          ...marks,
          visualSchema.marks[mark]!.create(mark === 'link' ? { key: linkKey++ } : null),
        ]);
      } else created = [opaque(node, position, true)];
      result.push(...created);
      position += created.reduce((size, child) => size + child.nodeSize, 0);
    }
    if (tail)
      result.push(...literal(tail, tail, sourceRange(nodes.at(-1)!).to, position, [], 'text')!);
    return result;
  }
  function blocks(
    nodes: readonly Nodes[],
    at: number,
    tableHeader = false,
    alignment: readonly (string | null)[] = [],
  ): PMNode[] {
    const result: PMNode[] = [];
    let position = at;
    for (const node of nodes) {
      const range = sourceRange(node);
      let created: PMNode;
      if (
        (node.type === 'paragraph' || node.type === 'heading') &&
        (/^:::[\w-]+/.test(text.slice(range.from, range.to)) ||
          descendants(node).some((child) => child.type === 'html'))
      )
        created = opaque(node, position);
      else if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
        if (!node.children.length) {
          spans.push({
            from: node.type === 'tableCell' ? tableCellRange(text, node).from : range.to,
            to: node.type === 'tableCell' ? tableCellRange(text, node).to : range.to,
            pmFrom: position + 1,
            pmTo: position + 1,
            map: { text: '', boundaries: [0] },
            context: 'text',
            editable: true,
          });
        }
        created = make(
          node.type === 'tableCell' ? 'table_cell' : node.type,
          node.type === 'heading'
            ? { level: node.depth }
            : node.type === 'tableCell'
              ? { header: tableHeader, alignment: alignment[result.length] ?? null }
              : null,
          inline(node.children, position + 1, [], trailingTextSpace(text, node)),
        );
      } else if (
        node.type === 'blockquote' ||
        node.type === 'list' ||
        node.type === 'listItem' ||
        node.type === 'table' ||
        node.type === 'tableRow'
      ) {
        const name =
          node.type === 'list'
            ? node.ordered
              ? 'ordered_list'
              : 'bullet_list'
            : {
                blockquote: 'blockquote',
                listItem: 'list_item',
                table: 'table',
                tableRow: 'table_row',
              }[node.type];
        const attrs =
          node.type === 'list'
            ? { start: node.start ?? 1 }
            : node.type === 'listItem'
              ? { checked: node.checked ?? null, key: tasks.push(range.from) - 1 }
              : null;
        let children: PMNode[];
        if (node.type === 'table') {
          let offset = position + 1;
          children = node.children.flatMap((child, index) => {
            const row = blocks([child], offset, index === 0, node.align ?? []);
            offset += row[0]!.nodeSize;
            return row;
          });
        } else if (node.type === 'listItem') {
          const raw = text.slice(range.from, range.to);
          const emptyTask = /^(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\][ \t]*$/.test(raw);
          const heading =
            node.children.length === 1 && node.children[0]?.type === 'heading'
              ? node.children[0]
              : null;
          const pendingDash =
            heading &&
            /^[^\r\n]+(?:\r\n|\r|\n) {2,}-[ \t]*$/.test(
              text.slice(sourceRange(heading).from, sourceRange(heading).to),
            );
          if (pendingDash && heading) {
            const paragraph = make('paragraph', null, inline(heading.children, position + 2));
            const at = range.to;
            const pm = position + 1 + paragraph.nodeSize + 3;
            spans.push({
              from: at,
              to: at,
              pmFrom: pm,
              pmTo: pm,
              map: { text: '', boundaries: [0] },
              context: 'text',
              editable: true,
            });
            children = [
              paragraph,
              make('bullet_list', null, [
                make('list_item', { checked: null, from: text.lastIndexOf('-', at) }, [
                  make('paragraph'),
                ]),
              ]),
            ];
          } else if (!node.children.length || emptyTask) {
            const lineEnd = range.to + (/^[ \t]*/.exec(text.slice(range.to))?.[0].length ?? 0);
            spans.push({
              from: lineEnd,
              to: lineEnd,
              pmFrom: position + 2,
              pmTo: position + 2,
              map: { text: '', boundaries: [0] },
              context: 'text',
              editable: true,
            });
            children = [make('paragraph')];
            if (emptyTask && attrs) Object.assign(attrs, { checked: /\[[xX]\]/.test(raw) });
          } else children = blocks(node.children, position + 1, tableHeader);
        } else if (node.type === 'blockquote' && !node.children.length) {
          const at = range.to + (/^[ \t]*/.exec(text.slice(range.to))?.[0].length ?? 0);
          spans.push({
            from: at,
            to: at,
            pmFrom: position + 2,
            pmTo: position + 2,
            map: { text: '', boundaries: [0] },
            context: 'text',
            editable: true,
          });
          children = [make('paragraph')];
        } else {
          children = blocks(node.children, position + 1, tableHeader, alignment);
          if (node.type === 'blockquote' && node.children.length) {
            const end = sourceRange(node.children.at(-1)!).to;
            const gap = text.slice(end, range.to);
            if ((gap.match(/\r\n|\r|\n/g)?.length ?? 0) >= 2 && /^[> \t\r\n]*$/.test(gap)) {
              const at = range.to + (/^[ \t]*/.exec(text.slice(range.to))?.[0].length ?? 0);
              const pm = position + 2 + children.reduce((n, c) => n + c.nodeSize, 0);
              spans.push({
                from: at,
                to: at,
                pmFrom: pm,
                pmTo: pm,
                map: { text: '', boundaries: [0] },
                context: 'text',
                editable: true,
              });
              children.push(make('paragraph'));
            }
          }
        }
        created = make(name, attrs, children);
      } else if (node.type === 'code') {
        const map = parsed.tree.children.includes(node) ? codeSourceMap(text, node) : null;
        if (map) {
          const value = node.value.replace(/\r\n|\r/g, '\n');
          spans.push({
            from: map.start,
            to: map.end,
            pmFrom: position + 1,
            pmTo: position + 1 + value.length,
            map: {
              text: value,
              boundaries: map.boundaries.map((n) => (n === null ? null : n - map.start)),
            },
            context: 'code',
            editable: true,
          });
          created = make(
            'code_block',
            { info: map.info, language: node.lang ?? '' },
            value ? [visualSchema.text(value)] : [],
          );
        } else created = opaque(node, position);
      } else if (node.type === 'thematicBreak') {
        spans.push({
          from: range.from,
          to: range.to,
          pmFrom: position,
          pmTo: position + 1,
          map: null,
          context: 'text',
          editable: false,
        });
        created = make('rule');
      } else created = opaque(node, position);
      result.push(created);
      position += created.nodeSize;
    }
    return result;
  }
  const children: PMNode[] = [];
  let pm = 0,
    previousEnd = 0;
  const emptyParagraph = (from: number) => {
    children.push(make('paragraph'));
    spans.push({
      from,
      to: from,
      pmFrom: pm + 1,
      pmTo: pm + 1,
      map: { text: '', boundaries: [0] },
      context: 'text',
      editable: true,
    });
    pm += 2;
  };
  for (const node of parsed.tree.children) {
    const range = sourceRange(node),
      gap = text.slice(previousEnd, range.from);
    const endings = [...gap.matchAll(/\r\n|\r|\n/g)];
    if (/^\s*$/.test(gap)) {
      if (previousEnd === 0) {
        for (let i = 0; i + 1 < endings.length; i += 2)
          emptyParagraph(i === 0 ? 0 : endings[i - 1]!.index! + endings[i - 1]![0].length);
      } else {
        for (let i = 1; i + 1 < endings.length; i += 2)
          emptyParagraph(previousEnd + endings[i]!.index! + endings[i]![0].length);
      }
    }
    const created = blocks([node], pm);
    children.push(...created);
    pm += created.reduce((n, c) => n + c.nodeSize, 0);
    previousEnd = range.to;
  }
  if (children.length && /^\s*$/.test(text.slice(previousEnd))) {
    const endings = [...text.slice(previousEnd).matchAll(/\r\n|\r|\n/g)];
    for (let i = 1; i < endings.length; i += 2)
      emptyParagraph(previousEnd + endings[i]!.index! + endings[i]![0].length);
  }
  if (!children.length) {
    emptyParagraph(0);
    const endings = [...text.matchAll(/\r\n|\r|\n/g)];
    for (let i = 1; i < endings.length; i += 2)
      emptyParagraph(endings[i]!.index! + endings[i]![0].length);
  }
  return { parsed, doc: visualSchema.nodes['doc']!.create(null, children), spans, tasks };
}

export function toSource(projection: Projection, position: number, bias = 1): number {
  const candidates = projection.spans.filter(
    (span) => span.pmFrom <= position && span.pmTo >= position,
  );
  const span = bias > 0 ? candidates.at(-1) : candidates[0];
  if (span) {
    if (!span.map) return position <= span.pmFrom ? span.from : span.to;
    let at = position - span.pmFrom;
    while (span.map.boundaries[at] == null && at >= 0 && at < span.map.boundaries.length)
      at += bias < 0 ? -1 : 1;
    return span.from + (span.map.boundaries[at] ?? 0);
  }
  let nearest = 0,
    distance = Infinity;
  for (const item of projection.spans)
    for (const [pm, source] of [
      [item.pmFrom, item.from],
      [item.pmTo, item.to],
    ])
      if (Math.abs(pm! - position) < distance) {
        distance = Math.abs(pm! - position);
        nearest = source!;
      }
  return nearest;
}

export function incrementalProjection(
  previous: Projection,
  parsed: ParsedMarkdown,
): Projection | null {
  const update = parsed.incremental;
  if (!update || update.baseRevision !== previous.parsed.sourceRevision) return null;
  const { from, to, insert } = update.change;
  const span = previous.spans.find(
    (span) =>
      span.editable && span.context === 'text' && span.map && span.from <= from && span.to >= to,
  );
  if (!span?.map) return null;
  const a = span.map.boundaries.indexOf(from - span.from),
    b = span.map.boundaries.indexOf(to - span.from);
  if (a < 0 || b < 0) return null;
  const visible = mapText(insert, true).text,
    pmFrom = span.pmFrom + a,
    pmTo = span.pmFrom + b;
  const sourceDelta = insert.length - (to - from),
    pmDelta = visible.length - (pmTo - pmFrom);
  const marks = previous.doc.nodeAt(span.pmFrom)?.marks ?? [];
  let doc = previous.doc.replace(
    pmFrom,
    pmTo,
    new Slice(visible ? Fragment.from(visualSchema.text(visible, marks)) : Fragment.empty, 0, 0),
  );
  const shift = (value: unknown) =>
    typeof value === 'number' && value >= to ? value + sourceDelta : value;
  function attributes(node: PMNode): PMNode {
    const mappedMarks = node.marks;
    const attrs = { ...node.attrs };
    for (const key of ['from', 'to']) if (key in attrs) attrs[key] = shift(attrs[key]);
    const changedAttrs = Object.keys(attrs).some((key) => attrs[key] !== node.attrs[key]);
    let childrenChanged = false;
    const children: PMNode[] = [];
    node.forEach((child) => {
      const mapped = attributes(child);
      childrenChanged ||= mapped !== child;
      children.push(mapped);
    });
    const changedMarks = mappedMarks.some((mark, i) => mark !== node.marks[i]);
    if (!childrenChanged && !changedAttrs && !changedMarks) return node;
    if (node.isText) return node.mark(mappedMarks);
    return node.type.create(
      attrs,
      childrenChanged ? Fragment.from(children) : node.content,
      mappedMarks,
    );
  }
  doc = attributes(doc);
  const spans = previous.spans.map((item) => {
    if (item === span)
      return {
        ...item,
        to: item.to + sourceDelta,
        pmTo: item.pmTo + pmDelta,
        map: mapText(parsed.text.slice(item.from, item.to + sourceDelta), true),
      };
    return {
      ...item,
      from: item.from >= to ? item.from + sourceDelta : item.from,
      to: item.to > from ? item.to + sourceDelta : item.to,
      pmFrom: item.pmFrom >= pmTo ? item.pmFrom + pmDelta : item.pmFrom,
      pmTo: item.pmTo > pmFrom ? item.pmTo + pmDelta : item.pmTo,
    };
  });
  return {
    parsed,
    doc,
    spans,
    tasks: previous.tasks.map((from) => (from >= to ? from + sourceDelta : from)),
  };
}
export function toVisual(projection: Projection, position: number): number {
  const span = projection.spans.find((item) => item.from <= position && item.to >= position);
  if (span)
    return span.map ? span.pmFrom + sourceToText(span.map, position - span.from) : span.pmFrom;
  let nearest = 1,
    distance = Infinity;
  for (const item of projection.spans)
    for (const [source, pm] of [
      [item.from, item.pmFrom],
      [item.to, item.pmTo],
    ])
      if (Math.abs(source! - position) < distance) {
        nearest = pm!;
        distance = Math.abs(source! - position);
      }
  return nearest;
}
