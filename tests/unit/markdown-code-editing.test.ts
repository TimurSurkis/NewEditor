import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { applyTransaction, createEditState, validSelection } from '../../src/core';
import { codeSourceMap, parseMarkdown, planCodeEdit } from '../../src/formats';
import type { CodeAction } from '../../src/formats';
import { visualProjection, toSource, toVisual } from '../../src/ui/editors/visual-projection';
import { snapshot, transaction, value } from '../support/documents';

function run(source: string, selected: string | number, action: CodeAction) {
  const at = typeof selected === 'number' ? selected : source.indexOf(selected);
  const before = { anchor: at, head: at + (typeof selected === 'number' ? 0 : selected.length) };
  const plan = value(planCodeEdit(parseMarkdown(source), before, action));
  const state = createEditState('md', 'markdown', snapshot(source));
  const applied = value(
    applyTransaction(state, transaction(state, plan.body, before, plan.selection)),
  );
  expect(validSelection(applied.state.document.text, plan.selection)).toBe(true);
  return { text: applied.state.document.text, plan };
}
it('MV-10: удлиняет fence, сохраняет буквальный код и соседей', () => {
  const c = JSON.parse(
    readFileSync('docs/specifications/fixtures/spec-markdown-v1-cases.json', 'utf8'),
  ).cases.find((c: { id: string }) => c.id === 'MV-10');
  const result = run(c.source, c.selection.select, c.action);
  expect(result.text).toBe(c.expected);
  expect(result.plan.body.changes[0]).toMatchObject({
    from: c.source.indexOf(c.changeScope),
    to: c.source.indexOf(c.changeScope) + c.changeScope.length,
  });
  expect(result.plan.selection.head).toBe(result.text.indexOf('next') + 4);
});
it.each(['\n', '\r\n', '\r'])('код: создание/язык/снятие, EOL %j', (eol) => {
  const source = 'Before.' + eol + eol + 'old' + eol + eol + 'Tail.';
  const created = run(source, 'old', { kind: 'insert-code-block', language: 'c++' });
  expect(created.text).toBe(source.replace('old', '```c++' + eol + 'old' + eol + '```'));
  const language = run(created.text, 'old', { kind: 'set-code-language', language: 'js' });
  expect(language.text).toBe(created.text.replace('c++', 'js'));
  expect(run(language.text, 'old', { kind: 'remove-code-block' }).text).toBe(source);
});
it('пустой код редактируется и имеет source-карту', () => {
  const created = run('', 0, { kind: 'insert-code-block', language: '' });
  expect(created.text).toBe('```\n\n```');
  expect(
    run(created.text, created.plan.selection.head, { kind: 'insert-text', text: '*literal*\nnext' })
      .text,
  ).toBe('```\n*literal*\nnext\n```');
});
it.each(['bad\njs', 'js x', 'js`', 'js\u0000', 'js\t', '<svg>'])(
  'отказ новой language %j',
  (language) => {
    expect(
      planCodeEdit(
        parseMarkdown('old'),
        { anchor: 0, head: 3 },
        { kind: 'insert-code-block', language },
      ).ok,
    ).toBe(false);
  },
);
it('info/meta и tilde fence не теряются при правке тела', () => {
  const source = '~~~js title="x"  \r\nold\r\n~~~\n\nTail.';
  expect(run(source, 'old', { kind: 'replace-text', insert: '~~~~\nnew' }).text).toBe(
    source
      .replace('~~~js', '~~~~~js')
      .replace('old', '~~~~\r\nnew')
      .replace('\r\n~~~\n', '\r\n~~~~~\n'),
  );
  expect(run(source, 'old', { kind: 'set-code-language', language: 'ts' }).text).toContain(
    '~~~ts title="x"',
  );
});
it.each(['    ', '\t'])('indented code %j: карта, ввод, literal multiline, снятие', (indent) => {
  const source = 'Before.\r\n\r\n' + indent + 'old\r\n' + indent + '*next*\r\n\r\nTail.';
  const parsed = parseMarkdown(source),
    code = parsed.tree.children[1];
  if (code?.type !== 'code') throw Error('code');
  const map = codeSourceMap(source, code)!;
  expect(map.boundaries[0]).toBe(source.indexOf('old'));
  expect(map.boundaries[4]).toBe(source.indexOf('*next*'));
  const projection = visualProjection(source);
  expect(projection.doc.child(1).type.name).toBe('code_block');
  expect(toSource(projection, toVisual(projection, source.indexOf('*next*')))).toBe(
    source.indexOf('*next*'),
  );
  expect(run(source, 'old', { kind: 'replace-text', insert: '```\nnew' }).text).toBe(
    'Before.\r\n\r\n    ```\r\n    new\r\n    *next*\r\n\r\nTail.',
  );
  expect(run(source, 'old', { kind: 'remove-code-block' }).text).toBe(
    'Before.\r\n\r\nold  \r\n\\*next\\*\r\n\r\nTail.',
  );
});
it('снятие кода не активирует markdown/html; пустая строка даёт абзац', () => {
  const source = '```html\n<script>x</script>\n\n# heading\n```';
  const removed = run(source, 'x', { kind: 'remove-code-block' });
  expect(parseMarkdown(removed.text).tree.children.map((n) => n.type)).toEqual([
    'paragraph',
    'paragraph',
  ]);
  expect(removed.text).toContain('\\<script\\>');
});
it('rule вставляется отдельным атомом и удаляется без соседей', () => {
  const source = 'Before.\r\n\r\nTail.';
  const inserted = run(source, 'Before.', { kind: 'thematic-break-insert' });
  expect(inserted.text).toBe('Before.\r\n\r\n---\r\n\r\nTail.');
  const projection = visualProjection(inserted.text);
  expect(
    projection.spans.some((span) => !span.map && inserted.text.slice(span.from, span.to) === '---'),
  ).toBe(true);
  expect(run(inserted.text, '---', { kind: 'thematic-break-remove' }).text).toBe(
    inserted.text.replace('---', ''),
  );
});
it.each(['x\ny', 'x\n\ny'])('plain text %j: hard break/новый абзац, не markdown', (text) => {
  const result = run('old', 'old', { kind: 'insert-text', text });
  expect(result.text).toBe(text.replace(/(?<!\n)\n(?!\n)/g, '  \n'));
});
it('3+ LF и скрытые/контейнерные диапазоны отклоняются', () => {
  expect(
    planCodeEdit(
      parseMarkdown('old'),
      { anchor: 0, head: 3 },
      { kind: 'insert-text', text: 'a\n\n\nb' },
    ).ok,
  ).toBe(false);
  expect(
    planCodeEdit(
      parseMarkdown('<script>x</script>'),
      { anchor: 0, head: 1 },
      { kind: 'insert-code-block', language: '' },
    ).ok,
  ).toBe(false);
  expect(
    planCodeEdit(
      parseMarkdown('> ```js\n> old\n> ```'),
      { anchor: 12, head: 15 },
      { kind: 'replace-text', insert: 'x' },
    ).ok,
  ).toBe(false);
});
it('Unicode/CRLF карта не разрывает surrogate; info и старые EOL сохраняются', () => {
  const source = '```js  meta  \r\n😀old\nkeep\r\n```\n\nTail.';
  const result = run(source, 'old', { kind: 'replace-text', insert: 'new' });
  expect(result.text).toBe(source.replace('old', 'new'));
  expect(run(source, 'old', { kind: 'set-code-language', language: '' }).text).toBe(
    source.replace('js  meta  ', ''),
  );
  const code = parseMarkdown(source).tree.children[0];
  if (code?.type !== 'code') throw Error('code');
  expect(codeSourceMap(source, code)?.boundaries[1]).toBeNull();
});
it('однострочная правка indented code не нормализует соседние отступы/EOL', () => {
  const source = '\told\r\n    next';
  expect(run(source, 'old', { kind: 'replace-text', insert: 'new' }).text).toBe(
    '\tnew\r\n    next',
  );
});
it.each(['    old', '\told', '```js\nold'])(
  'Enter в конце %j не теряется при повторном разборе',
  (source) => {
    const result = run(source, source.length, { kind: 'insert-text', text: '\n' });
    const code = parseMarkdown(result.text).tree.children[0];
    expect(code?.type).toBe('code');
    if (code?.type === 'code') expect(code.value).toBe('old\n');
    expect(result.plan.selection.head).toBe(result.text.indexOf('old') + 4);
  },
);
it.each(['```js\nold\n`````  ', '```js\nold\n', '```js\nold'])(
  'нетронутый closing/unclosed fence сохраняется %j',
  (source) => {
    expect(run(source, 'old', { kind: 'replace-text', insert: 'new' }).text).toBe(
      source.replace('old', 'new'),
    );
  },
);
