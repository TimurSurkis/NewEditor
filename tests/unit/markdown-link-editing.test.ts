import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { applyTransaction, createEditState } from '../../src/core';
import {
  classifyMarkdownUrl,
  descendants,
  markdownHeadings,
  parseMarkdown,
  planLinkEdit,
} from '../../src/formats';
import type { LinkAction } from '../../src/formats';
import { snapshot, transaction, value } from '../support/documents';
const cases = JSON.parse(
  readFileSync('docs/specifications/fixtures/spec-markdown-v1-cases.json', 'utf8'),
).cases;
function run(source: string, selected: string, action: LinkAction) {
  const at = source.indexOf(selected),
    selection = { anchor: at, head: at + selected.length };
  const plan = value(planLinkEdit(parseMarkdown(source), selection, action));
  const state = createEditState('md', 'markdown', snapshot(source));
  return value(applyTransaction(state, transaction(state, plan.body, selection, plan.selection)))
    .state.document.text;
}
it.each(['MV-03', 'MV-04'])('%s выполняется planner/core с точным исходником', (id) => {
  const c = cases.find((c: { id: string }) => c.id === id);
  expect(run(c.source, c.selection.select, c.action)).toBe(c.expected);
});
it('создание/label/title/remove не активируют Markdown/HTML', () => {
  const source = 'Before old Tail.\r\n';
  const created = run(source, 'old', {
    kind: 'set-link',
    url: 'https://example.test/a(b)',
    title: 'A "title"',
  });
  expect(created).toBe('Before [old](<https://example.test/a(b)> "A \\"title\\"") Tail.\r\n');
  expect(run(created, 'old', { kind: 'set-link', label: '<svg>*new*</svg>' })).toContain(
    '[\\<svg\\>\\*new\\*\\<\\/svg\\>]',
  );
  expect(run(created, 'old', { kind: 'remove-link' })).toBe(source);
});
it('reference label/alt не меняют определение или второе употребление', () => {
  const source = '[old][ID] and [other][ID].\n\n[ID]: https://example.test/ "T"';
  expect(run(source, 'old', { kind: 'set-link', label: 'new' })).toBe(
    source.replace('[old]', '[new]'),
  );
  const image = '![old][ID]\n\n[ID]: javascript:bad "T"';
  expect(run(image, 'old', { kind: 'set-image', alt: 'new' })).toBe(image.replace('old', 'new'));
});
it('alt-only небезопасного image сохраняет назначение посимвольно', () => {
  const source = "![old](<javascript:bad>  'title')";
  expect(run(source, 'old', { kind: 'set-image', alt: 'new' })).toBe(source.replace('old', 'new'));
});
it.each([
  'javascript:alert(1)',
  'data:text/html,x',
  '//host/path',
  'https://user:pass@host/',
  'https://host:99999/',
  'java\tscript:x',
  'C:\\file.md',
  '\\\\host\\x',
  '%2f%2fhost/file.md',
  'bad%ZZ',
])('опасный адрес %j не создаётся', (url) => {
  expect(classifyMarkdownUrl(url)).toBeNull();
  expect(
    planLinkEdit(parseMarkdown('old'), { anchor: 0, head: 3 }, { kind: 'set-link', url }).ok,
  ).toBe(false);
});
it('reference-conversion требует явного согласия', () => {
  const source = '[old][ID]\n\n[ID]: https://old.test/';
  expect(
    planLinkEdit(
      parseMarkdown(source),
      { anchor: 1, head: 4 },
      { kind: 'set-link', url: 'https://new.test/' },
    ).ok,
  ).toBe(false);
});
it.each([
  '<https://example.test/>',
  'https://example.test/',
  '[https://example.test/](https://other.test/)',
])('снятие autolink/URL-label не создаёт новую ссылку: %s', (source) => {
  const result = run(source, 'https://example.test/', { kind: 'remove-link' });
  const parsed = parseMarkdown(result);
  expect(JSON.stringify(parsed.tree)).not.toContain('"type":"link"');
});
it('heading-ID не конфликтуют и fragment декодируется единожды', () => {
  expect(
    markdownHeadings(parseMarkdown('# A\n\n# A\n\n# A-1\n\n# !!!\n\n# Ё **текст**')).map(
      (h) => h.id,
    ),
  ).toEqual(['a', 'a-1', 'a-1-1', 'section', 'ё-текст']);
  expect(classifyMarkdownUrl('#%2520')).toEqual({ kind: 'fragment', value: '%20' });
});
it('token-backed URL/www/email остаются GFM-ссылками с исходными позициями', () => {
  const parsed = parseMarkdown('https://example.test/ www.example.test test@example.test');
  const links = descendants(parsed.tree).filter((node) => node.type === 'link');
  expect(links).toHaveLength(3);
  expect(
    links.every(
      (link) =>
        link.position &&
        link.position.start.offset !== undefined &&
        link.position.end.offset !== undefined,
    ),
  ).toBe(true);
});
it('пустой документ: ссылка/image создаются, одиночный image удаляется', () => {
  expect(run('', '', { kind: 'set-link', label: 'Name', url: 'https://example.test/' })).toBe(
    '[Name](https://example.test/)',
  );
  expect(run('', '', { kind: 'set-image', alt: 'Alt', url: 'img.png' })).toBe('![Alt](img.png)');
  expect(run('![Alt](img.png)', 'Alt', { kind: 'remove-image' })).toBe('');
});

it('план вставки image допускает пробел после текста, запрещает выход из дерева документа', () => {
  const source = 'До \r\n\r\nПосле';
  const selection = { anchor: 3, head: 3 };
  const plan = value(
    planLinkEdit(parseMarkdown(source), selection, {
      kind: 'set-image',
      alt: 'Картинка',
      url: 'assets/image.png',
    }),
  );
  expect(plan.body.changes).toEqual([{ from: 3, to: 3, insert: '![Картинка](assets/image.png)' }]);
  for (const url of ['../image.png', '..%5cimage.png', '#fragment', 'assets%2fimage.png'])
    expect(planLinkEdit(parseMarkdown(source), selection, { kind: 'set-image', url }).ok).toBe(
      false,
    );
});
