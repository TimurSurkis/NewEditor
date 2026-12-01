import { expect, it } from 'vitest';
import { markdownImageInventory, parseMarkdown } from '../../src/formats';

it('собирает inline и reference без изменения исходника и повторных адресов', () => {
  const source =
    '![one](a.png "title") ![two][ A  B ] [link][a b] ![three](a.png)\r\n\r\n' +
    '[a b]: <folder/b%20c.png> "title"\r\n[A B]: ignored.png\r\n';
  const parsed = parseMarkdown(source, 7);
  expect(markdownImageInventory(parsed)).toEqual({
    local: ['a.png', 'folder/b%20c.png'],
    other: [],
  });
  expect(parsed.text).toBe(source);
  expect(parsed.sourceRevision).toBe(7);
});

it('не принимает code, HTML и неиспользуемые определения за изображения', () => {
  const source =
    '`![x](inline.png)`\n\n```\n![x](code.png)\n```\n\n' +
    '<img src="html.png">\n\n[unused]: unused.png\n\n![missing][unknown]\n';
  expect(markdownImageInventory(parseMarkdown(source))).toEqual({ local: [], other: [] });
});

it('использует нормализацию GFM, не отождествляя обычный и неразрывный пробелы', () => {
  const source = '![x][a\u00a0b]\n\n[a b]: unused.png\n[a\u00a0b]: chosen.png';
  expect(markdownImageInventory(parseMarkdown(source)).local).toEqual(['chosen.png']);
});

it('отделяет адреса, которые resolver не принимает, не загружая их', () => {
  const source =
    '![a](https://example.test/a.png) ![b](../outside.png) ![c](data:image/png;base64,abc) ' +
    '![d](%2Fetc/passwd) ![e](local.png#part)';
  expect(markdownImageInventory(parseMarkdown(source))).toEqual({
    local: ['local.png#part'],
    other: [
      'https://example.test/a.png',
      '../outside.png',
      'data:image/png;base64,abc',
      '%2Fetc/passwd',
    ],
  });
});
