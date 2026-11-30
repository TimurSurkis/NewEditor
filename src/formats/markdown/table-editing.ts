import { preferredLineEnding, validSelection, validateSnapshot } from '../../core';
import type { Result, SourceSelection } from '../../core';
import type { Nodes, Table, TableCell } from 'mdast';
import type { MarkdownCommandError, MarkdownPlan } from './basic-formatting';
import { descendants, parseMarkdown, sourceRange, visualInsert } from './markdown';
import type { ParsedMarkdown } from './markdown';
import { mapText } from './source-map';

export type TableAlignment = 'left' | 'center' | 'right' | null;
export type TableAction =
  | { readonly kind: 'table-create'; readonly rows: number; readonly columns: number }
  | { readonly kind: 'table-add-row'; readonly side?: 'after'; readonly firstCell?: boolean }
  | { readonly kind: 'table-add-column'; readonly side?: 'after' }
  | { readonly kind: 'table-delete-row' | 'table-delete-column' | 'table-delete' }
  | { readonly kind: 'table-set-align' | 'table-align'; readonly alignment: TableAlignment }
  | { readonly kind: 'replace-text'; readonly insert: string };

const fail = (message = 'Выберите одну ячейку таблицы'): Result<never, MarkdownCommandError> => ({
  ok: false,
  error: { code: 'unsupported', message },
});
// AST positions include separators, not just the editable contents of empty cells.
export function tableCellRange(text: string, cell: TableCell) {
  if (cell.children.length)
    return {
      from: sourceRange(cell.children[0]!).from,
      to: sourceRange(cell.children.at(-1)!).to,
    };
  const range = sourceRange(cell),
    raw = text.slice(range.from, range.to);
  const offset = /^(?:\|)?[ \t]?/.exec(raw)![0].length;
  const at =
    range.from +
    Math.min(offset, raw.length > 1 && raw.endsWith('|') ? raw.length - 1 : raw.length);
  return { from: at, to: at };
}
export function tableContext(parsed: ParsedMarkdown, selection: SourceSelection) {
  const from = Math.min(selection.anchor, selection.head),
    to = Math.max(selection.anchor, selection.head);
  for (const node of descendants(parsed.tree)) {
    if (node.type !== 'table') continue;
    for (const [row, line] of node.children.entries())
      for (const [column, cell] of line.children.entries()) {
        const range = sourceRange(cell);
        const content = tableCellRange(parsed.text, cell);
        if ((range.from <= from && range.to >= to) || (content.from === from && from === to))
          return { table: node, row, column, cell };
      }
  }
  return null;
}
function shape(node: unknown): string {
  return JSON.stringify(node, (key, value: unknown) => (key === 'position' ? undefined : value));
}
function sameNeighbors(
  before: ParsedMarkdown,
  after: ParsedMarkdown,
  index: number,
  count: number,
) {
  return (
    shape(before.tree.children.slice(0, index)) === shape(after.tree.children.slice(0, index)) &&
    shape(before.tree.children.slice(index + count)) === shape(after.tree.children.slice(index + 1))
  );
}
function planChange(
  parsed: ParsedMarkdown,
  from: number,
  to: number,
  insert: string,
  caret: number,
): MarkdownPlan {
  return {
    body: { changes: parsed.text.slice(from, to) === insert ? [] : [{ from, to, insert }] },
    selection: { anchor: caret, head: caret },
  };
}
const delimiter = (align: TableAlignment) =>
  align === 'left' ? ':---' : align === 'center' ? ':---:' : align === 'right' ? '---:' : '---';

export function planTableEdit(
  parsed: ParsedMarkdown,
  selection: SourceSelection,
  action: TableAction,
  lineEnding = preferredLineEnding(parsed.text),
): Result<MarkdownPlan, MarkdownCommandError> {
  if (!validSelection(parsed.text, selection)) return fail('Некорректное выделение');
  if (action.kind === 'table-create') {
    if (![action.rows, action.columns].every((n) => Number.isInteger(n) && n >= 1 && n <= 100))
      return fail('Размер таблицы: от 1 до 100 data-строк и столбцов');
    const block = parsed.tree.children.find(
      (n) => sourceRange(n).from <= selection.head && sourceRange(n).to >= selection.head,
    );
    const at = block ? sourceRange(block).to : selection.head;
    if (
      !block &&
      !/^[ \t\r\n]*$/.test(
        parsed.text.slice(
          at,
          parsed.tree.children.find((n) => sourceRange(n).from > at)?.position?.start.offset ??
            parsed.text.length,
        ),
      )
    )
      return fail();
    const row = '| ' + Array<string>(action.columns).fill('').join(' | ') + ' |';
    const raw = [
      row,
      '| ' + Array<string>(action.columns).fill('---').join(' | ') + ' |',
      ...Array<string>(action.rows).fill(row),
    ].join(lineEnding);
    const prefix =
      at && !/\n[ \t]*\n[ \t]*$/.test(parsed.text.slice(0, at).replace(/\r\n|\r/g, '\n'))
        ? lineEnding + lineEnding
        : '';
    const suffix =
      at < parsed.text.length &&
      !/^[ \t]*\n[ \t]*\n/.test(parsed.text.slice(at).replace(/\r\n|\r/g, '\n'))
        ? lineEnding + lineEnding
        : '';
    const insert = prefix + raw + suffix,
      preview = parseMarkdown(parsed.text.slice(0, at) + insert + parsed.text.slice(at));
    const tables = preview.tree.children.filter(
      (n) => n.type === 'table' && sourceRange(n).from === at + prefix.length,
    );
    if (
      tables.length !== 1 ||
      shape(preview.tree.children.filter((n) => n !== tables[0])) !== shape(parsed.tree.children)
    )
      return fail('Неоднозначное место создания таблицы');
    const table = tables[0] as Table;
    if (
      table.children.length !== action.rows + 1 ||
      table.children.some((r) => r.children.length !== action.columns)
    )
      return fail();
    return {
      ok: true,
      value: planChange(
        parsed,
        at,
        at,
        insert,
        tableCellRange(preview.text, table.children[0]!.children[0]!).from,
      ),
    };
  }
  const context = tableContext(parsed, selection);
  if (!context) return fail();
  const { table, row, column, cell } = context,
    range = sourceRange(table);
  const index = parsed.tree.children.indexOf(table);
  if (index < 0) return fail('Структурная правка вложенной таблицы пока требует исходный режим');
  if (action.kind === 'replace-text') {
    if (/[\r\n]/.test(action.insert))
      return fail('Многострочная вставка в ячейку не поддерживается; ввод сохранён');
    if (validateSnapshot({ text: action.insert, fileMetadata: { encoding: 'utf-8', bom: false } }))
      return fail('Некорректный Unicode');
    const from = Math.min(selection.anchor, selection.head),
      to = Math.max(selection.anchor, selection.head);
    const leaf = descendants(cell).find((n) => {
      if (n.type !== 'text') return false;
      const r = sourceRange(n),
        map = mapText(parsed.text.slice(r.from, r.to), true);
      return (
        r.from <= from &&
        r.to >= to &&
        map.text === n.value &&
        map.boundaries.includes(from - r.from) &&
        map.boundaries.includes(to - r.from)
      );
    });
    const empty =
      !cell.children.length && tableCellRange(parsed.text, cell).from === from && from === to;
    if (!leaf && !empty)
      return fail('Выберите текст внутри одной ячейки, без пересечения разметки');
    const insert = visualInsert(parsed.text, action.insert, 'text').replace(/^ +| +$/g, (s) =>
      '&#32;'.repeat(s.length),
    );
    const preview = parseMarkdown(parsed.text.slice(0, from) + insert + parsed.text.slice(to));
    const next = preview.tree.children[index];
    if (
      !next ||
      next.type !== 'table' ||
      !sameNeighbors(parsed, preview, index, 1) ||
      shape(next.align) !== shape(table.align) ||
      next.children.length !== table.children.length
    )
      return fail();
    for (const [r, line] of table.children.entries()) {
      if (next.children[r]!.children.length !== line.children.length) return fail();
      for (const [c, original] of line.children.entries())
        if ((r !== row || c !== column) && shape(original) !== shape(next.children[r]!.children[c]))
          return fail();
    }
    // Verify the edited leaf's semantic value, not just the table dimensions.
    const oldRange = leaf ? sourceRange(leaf) : { from, to };
    const map = mapText(parsed.text.slice(oldRange.from, oldRange.to), true);
    const expected =
      map.text.slice(0, map.boundaries.indexOf(from - oldRange.from)) +
      action.insert +
      map.text.slice(map.boundaries.indexOf(to - oldRange.from));
    const expectedNode = (n: Nodes): unknown => {
      if (n === leaf) return expected ? { type: 'text', value: expected } : null;
      if ('children' in n)
        return { ...n, children: n.children.map(expectedNode).filter((n) => n !== null) };
      return n;
    };
    const changed = next.children[row]!.children[column]!;
    const expectedCell = empty
      ? {
          type: 'tableCell',
          children: action.insert ? [{ type: 'text', value: action.insert }] : [],
        }
      : expectedNode(cell);
    if (shape(changed) !== shape(expectedCell)) return fail();
    return { ok: true, value: planChange(parsed, from, to, insert, from + insert.length) };
  }
  if (action.kind === 'table-delete') {
    const preview = parseMarkdown(parsed.text.slice(0, range.from) + parsed.text.slice(range.to));
    if (shape(preview.tree.children) !== shape(parsed.tree.children.filter((n) => n !== table)))
      return fail();
    return { ok: true, value: planChange(parsed, range.from, range.to, '', range.from) };
  }
  const columns = table.children[0]!.children.length;
  if (table.children.some((r) => r.children.length > columns))
    return fail('Лишние ячейки требуют исходный режим; содержимое не удалено');
  const matrix = table.children.map((r) =>
    Array.from({ length: columns }, (_, c) => {
      const cell = r.children[c];
      return cell
        ? parsed.text.slice(
            tableCellRange(parsed.text, cell).from,
            tableCellRange(parsed.text, cell).to,
          )
        : '';
    }),
  );
  const alignment: TableAlignment[] = Array.from(
    { length: columns },
    (_, c) => table.align?.[c] ?? null,
  );
  const expectedCells = table.children.map((r) =>
    Array.from({ length: columns }, (_, c) => r.children[c]?.children ?? []),
  );
  // Each existing physical row owns its old line ending; inserted rows get the preference.
  const endings = [...parsed.text.slice(range.from, range.to).matchAll(/\r\n|\r|\n/g)].map(
    (m) => m[0],
  );
  let targetRow = row,
    targetColumn = column;
  if (action.kind === 'table-add-row') {
    matrix.splice(row + 1, 0, Array<string>(columns).fill(''));
    expectedCells.splice(
      row + 1,
      0,
      Array.from({ length: columns }, () => []),
    );
    endings.splice(row === 0 ? 2 : row + 2, 0, lineEnding);
    targetRow++;
    if (action.firstCell) targetColumn = 0;
  } else if (action.kind === 'table-add-column') {
    matrix.forEach((r) => r.splice(column + 1, 0, ''));
    alignment.splice(column + 1, 0, null);
    targetColumn++;
    expectedCells.forEach((r) => r.splice(column + 1, 0, []));
  } else if (action.kind === 'table-delete-row') {
    if (row === 0) return fail('Header не удаляется отдельно. Используйте «Удалить таблицу»');
    if (matrix.length <= 2) return fail('Последняя data-строка: используйте «Удалить таблицу»');
    matrix.splice(row, 1);
    endings.splice(Math.min(row + 1, endings.length - 1), 1);
    targetRow = Math.min(row, matrix.length - 1);
    expectedCells.splice(row, 1);
  } else if (action.kind === 'table-delete-column') {
    if (columns === 1) return fail('Последний столбец: используйте «Удалить таблицу»');
    matrix.forEach((r) => r.splice(column, 1));
    alignment.splice(column, 1);
    targetColumn = Math.min(column, columns - 2);
    expectedCells.forEach((r) => r.splice(column, 1));
  } else if (action.kind === 'table-set-align' || action.kind === 'table-align') {
    if (![null, 'left', 'center', 'right'].includes(action.alignment))
      return fail('Некорректное выравнивание');
    alignment[column] = action.alignment;
  }
  const lines = matrix.map((r) => '| ' + r.join(' | ') + ' |');
  lines.splice(1, 0, '| ' + alignment.map(delimiter).join(' | ') + ' |');
  const insert = lines
    .map((s, i) => s + (i === lines.length - 1 ? '' : (endings[i] ?? lineEnding)))
    .join('');
  const isolated = parseMarkdown(insert).tree.children[0];
  const preview = parseMarkdown(
    parsed.text.slice(0, range.from) + insert + parsed.text.slice(range.to),
  );
  const next = preview.tree.children[index];
  if (
    !next ||
    next.type !== 'table' ||
    isolated?.type !== 'table' ||
    shape(next) !== shape(isolated) ||
    !sameNeighbors(parsed, preview, index, 1) ||
    next.children.length !== matrix.length ||
    next.children.some((r) => r.children.length !== alignment.length) ||
    shape(next.align) !== shape(alignment)
  )
    return fail('Результат неоднозначен для Markdown; исходник не изменён');
  // Raw inline source is retained per cell; check the parser did not reinterpret any of it.
  for (const [r, line] of expectedCells.entries())
    for (const [c, children] of line.entries()) {
      if (shape(next.children[r]!.children[c]!.children) !== shape(children)) return fail();
    }
  const result = planChange(
    parsed,
    range.from,
    range.to,
    insert,
    tableCellRange(preview.text, next.children[targetRow]!.children[targetColumn]!).from,
  );
  if (action.kind === 'table-set-align' || action.kind === 'table-align') {
    const delta =
      tableCellRange(preview.text, next.children[row]!.children[column]!).from -
      tableCellRange(parsed.text, cell).from;
    const content = tableCellRange(parsed.text, cell);
    if (
      Math.min(selection.anchor, selection.head) >= content.from &&
      Math.max(selection.anchor, selection.head) <= content.to
    )
      return {
        ok: true,
        value: {
          ...result,
          selection: { anchor: selection.anchor + delta, head: selection.head + delta },
        },
      };
  }
  return {
    ok: true,
    value: result,
  };
}
