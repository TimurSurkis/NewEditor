import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { applyTransaction, createEditState, validSelection } from '../../src/core';
import { parseMarkdown, planTableEdit, tableCellRange } from '../../src/formats';
import type { TableAction } from '../../src/formats';
import { visualProjection, toSource, toVisual } from '../../src/ui/editors/visual-projection';
import { snapshot, transaction, value } from '../support/documents';

function run(source: string, selected: string | number, action: TableAction) {
  const at = typeof selected === 'number' ? selected : source.indexOf(selected);
  const before = { anchor: at, head: at + (typeof selected === 'number' ? 0 : selected.length) };
  const plan = value(planTableEdit(parseMarkdown(source), before, action));
  const state = createEditState('md', 'markdown', snapshot(source));
  const applied = value(
    applyTransaction(state, transaction(state, plan.body, before, plan.selection)),
  );
  expect(validSelection(applied.state.document.text, plan.selection)).toBe(true);
  return { text: applied.state.document.text, plan };
}
const cases = JSON.parse(
  readFileSync('docs/specifications/fixtures/spec-markdown-v1-cases.json', 'utf8'),
).cases as {
  id: string;
  source: string;
  selection: { select: string };
  action: TableAction;
  expected: string;
  changeScope: string;
}[];
it.each(['MV-11', 'MV-12', 'MV-13'])('%s исполняется planner/core в точной области', (id) => {
  const c = cases.find((c) => c.id === id)!;
  const result = run(c.source, c.selection.select, c.action);
  expect(result.text).toBe(c.expected);
  const start = c.source.indexOf(c.changeScope);
  expect(
    result.plan.body.changes.every(
      (change) => change.from >= start && change.to <= start + c.changeScope.length,
    ),
  ).toBe(true);
});
it('MV-16 отвергается без flatten/изменений', () => {
  const c = cases.find((c) => c.id === 'MV-16')!;
  const at = c.source.indexOf(c.selection.select);
  const result = planTableEdit(parseMarkdown(c.source), { anchor: at, head: at + 4 }, c.action);
  expect(result).toMatchObject({ ok: false, error: { code: 'unsupported' } });
  expect(c.source).toBe(c.expected);
});
it.each(['\n', '\r\n', '\r'])('создание 1×1, явный пустой header и data %j', (eol) => {
  const result = run('', 0, { kind: 'table-create', rows: 1, columns: 1 });
  expect(result.text).toBe('|  |\n| --- |\n|  |');
  const source = 'Before.' + eol + eol + 'Tail.' + eol;
  const created = run(source, 'Before.', { kind: 'table-create', rows: 1, columns: 1 });
  expect(created.text).toBe(
    'Before.' + eol + eol + '|  |' + eol + '| --- |' + eol + '|  |' + eol + eol + 'Tail.' + eol,
  );
  const typed = run(created.text, created.plan.selection.head, {
    kind: 'replace-text',
    insert: 'H|😀',
  });
  expect(typed.text).toContain('H\\|😀');
  const projection = visualProjection(created.text);
  expect(toSource(projection, toVisual(projection, created.plan.selection.head))).toBe(
    created.plan.selection.head,
  );
});
it.each([0, -1, 101, 1.5, NaN, Infinity])('проверка размера до выделения памяти %s', (n) => {
  expect(
    planTableEdit(
      parseMarkdown(''),
      { anchor: 0, head: 0 },
      { kind: 'table-create', rows: n, columns: 1 },
    ).ok,
  ).toBe(false);
  expect(
    planTableEdit(
      parseMarkdown(''),
      { anchor: 0, head: 0 },
      { kind: 'table-create', rows: 1, columns: n },
    ).ok,
  ).toBe(false);
});
it('максимальное создание 100×100', () => {
  const created = run('', 0, { kind: 'table-create', rows: 100, columns: 100 });
  const table = parseMarkdown(created.text).tree.children[0];
  expect(table?.type).toBe('table');
  if (table?.type === 'table') {
    expect(table.children).toHaveLength(101);
    expect(table.children.every((r) => r.children.length === 100)).toBe(true);
  }
});
it('header-only читается и получает первую data-строку', () => {
  const source = '| H |\r\n| --- |\r\n\r\nTail.\r\n';
  const result = run(source, 'H', { kind: 'table-add-row' });
  expect(result.text).toBe('| H |\r\n| --- |\r\n|  |\r\n\r\nTail.\r\n');
  expect(
    run(result.text, result.plan.selection.head, { kind: 'replace-text', insert: 'data' }).text,
  ).toContain('| data |');
});
it('header, последняя data-строка/столбец не исчезают', () => {
  const source = '| H |\n| --- |\n| data |\n\nTail.';
  for (const [selected, kind] of [
    ['H', 'table-delete-row'],
    ['data', 'table-delete-row'],
    ['data', 'table-delete-column'],
  ] as const) {
    const at = source.indexOf(selected);
    expect(planTableEdit(parseMarkdown(source), { anchor: at, head: at }, { kind })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('Удалить таблицу') },
    });
  }
  expect(run(source, 'data', { kind: 'table-delete' }).text).toBe('\n\nTail.');
});
it('добавление/удаление строк и столбцов с сохранением inline/escapes', () => {
  const source = '| **H** | B |\n| :--- | ---: |\n| a\\|b | keep\\* |\n| next | last |\n\nTail.';
  const added = run(source, 'a\\|b', { kind: 'table-add-column' });
  expect(added.text).toBe(
    source
      .replace('| B |', '|  | B |')
      .replace('| ---: |', '| --- | ---: |')
      .replace('| keep', '|  | keep')
      .replace('| last', '|  | last'),
  );
  expect(run(added.text, added.plan.selection.head, { kind: 'table-delete-column' }).text).toBe(
    source,
  );
  const row = run(source, 'a\\|b', { kind: 'table-add-row' });
  expect(run(row.text, row.plan.selection.head, { kind: 'table-delete-row' }).text).toBe(source);
});
it.each([null, 'left', 'center', 'right'] as const)(
  'выравнивание %s и projection DOM attrs',
  (alignment) => {
    const source = '| A | B |\n| --- | --- |\n| one | two |';
    const result = run(source, 'two', { kind: 'table-set-align', alignment });
    const projection = visualProjection(result.text);
    expect(projection.doc.child(0).child(0).child(1).attrs['alignment']).toBe(alignment);
    expect(projection.doc.child(0).child(1).child(1).attrs['alignment']).toBe(alignment);
  },
);
it('не нормализует соседние escapes и смешанные EOL при вводе', () => {
  const source = '| A | B |\r\n| --- | --- |\n| old | keep\\|x\\* |\r\n\r\nTail.';
  expect(run(source, 'old', { kind: 'replace-text', insert: 'x|y' }).text).toBe(
    source.replace('old', 'x\\|y'),
  );
  const added = run(source, 'old', { kind: 'table-add-row' });
  expect(added.text).toBe(
    source.replace('| old | keep\\|x\\* |', '| old | keep\\|x\\* |\r\n|  |  |'),
  );
});
it('пустые ячейки привязаны внутри разделителей и доступны для ввода', () => {
  const source = '|  |  |\n| --- | --- |\n|  |  |';
  const table = parseMarkdown(source).tree.children[0];
  if (table?.type !== 'table') throw Error('table');
  for (const row of table.children)
    for (const cell of row.children) {
      const at = tableCellRange(source, cell).from;
      expect(run(source, at, { kind: 'replace-text', insert: 'x|y' }).text).toContain('x\\|y');
    }
});
it('отказ на диапазон нескольких ячеек, вложенный контейнер и лишние body-ячейки', () => {
  const source = '| A | B |\n| --- | --- |\n| one | two |';
  expect(
    planTableEdit(
      parseMarkdown(source),
      { anchor: source.indexOf('one'), head: source.indexOf('two') + 3 },
      { kind: 'replace-text', insert: 'x' },
    ).ok,
  ).toBe(false);
  const nested = '> | A |\n> | --- |\n> | one |';
  expect(
    planTableEdit(parseMarkdown(nested), { anchor: 4, head: 4 }, { kind: 'table-add-row' }).ok,
  ).toBe(false);
  const extra = '| A |\n| --- |\n| one | hidden |';
  expect(
    planTableEdit(parseMarkdown(extra), { anchor: 2, head: 2 }, { kind: 'table-add-column' }).ok,
  ).toBe(false);
});
it('плотные пустые ячейки без пробелов остаются редактируемыми', () => {
  const source = '|||\n|---|---|\n|||';
  const table = parseMarkdown(source).tree.children[0];
  if (table?.type !== 'table') throw Error('table');
  for (const row of table.children)
    for (const cell of row.children) {
      const at = tableCellRange(source, cell).from;
      expect(run(source, at, { kind: 'replace-text', insert: 'x' }).text).toContain('x');
    }
});
it('alignment сохраняет обратное выделение внутри той же ячейки', () => {
  const source = '| A | B |\r\n| --- | --- |\r\n| one | two |';
  const at = source.indexOf('two');
  const plan = value(
    planTableEdit(
      parseMarkdown(source),
      { anchor: at + 3, head: at },
      { kind: 'table-set-align', alignment: 'right' },
    ),
  );
  expect(plan.selection).toEqual({ anchor: at + 4, head: at + 1 });
});
it('новая строка использует preference, старые EOL не переезжают', () => {
  const source = '| A |\r\n| --- |\n| one |\r| two |\n\nTail.';
  const at = source.indexOf('one');
  const plan = value(
    planTableEdit(
      parseMarkdown(source),
      { anchor: at, head: at },
      { kind: 'table-add-row' },
      '\r\n',
    ),
  );
  expect(plan.body.changes[0]!.insert).toBe('| A |\r\n| --- |\n| one |\r|  |\r\n| two |');
});
it('замена вложенного text-листа проверяет весь AST ячейки', () => {
  const source = '| H |\n| --- |\n| **old** and old |';
  expect(run(source, 'old', { kind: 'replace-text', insert: 'x|y' }).text).toBe(
    source.replace('**old**', '**x\\|y**'),
  );
  expect(run('| H |\n| --- |\n| old |', 'old', { kind: 'replace-text', insert: '' }).text).toBe(
    '| H |\n| --- |\n|  |',
  );
});
