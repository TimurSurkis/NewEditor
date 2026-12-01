import { expect, it } from 'vitest';
import { incrementalMarkdown, parseMarkdown, mapText, sourceToText } from '../../src/formats';
import { visualProjection, incrementalProjection } from '../../src/ui/editors/visual-projection';
const shape = (node: unknown) =>
  JSON.stringify(node, (key, value: unknown) => (key === 'incremental' ? undefined : value));
it.each([
  'A old tail.\n\nAfter.',
  'A old\r\nline text.\r\n\r\nAfter.',
  '# A old\r\n\r\nAfter.',
  'Before.\n\nA **old** tail.\n\n- [ ] task\n\n![img](a.png)\n\n[x](https://example.test/)',
])('локальная правка равна полному AST/PM/картам: %s', (source) => {
  const parsed = parseMarkdown(source, 1),
    at = source.indexOf('old'),
    text = source.slice(0, at) + 'new😀\\*' + source.slice(at + 3);
  const next = incrementalMarkdown(parsed, text, 2)!;
  expect(next).not.toBeNull();
  expect(shape(next)).toBe(shape(parseMarkdown(text, 2)));
  const projection = incrementalProjection(visualProjection(source, 1, parsed), next)!;
  expect(projection).not.toBeNull();
  const full = visualProjection(text, 2);
  expect(projection.doc.toJSON()).toEqual(full.doc.toJSON());
  expect(projection.spans).toEqual(full.spans);
  expect(projection.tasks).toEqual(full.tasks);
});
it.each(['\n', '\r\n', '\r'])('позиции после блока с %j корректны', (eol) => {
  const source = 'old' + eol + eol + 'Next',
    next = incrementalMarkdown(parseMarkdown(source, 1), source.replace('old', 'new-long'), 2)!;
  expect(shape(next)).toBe(shape(parseMarkdown(source.replace('old', 'new-long'), 2)));
});
it('не доказывает структурную/global-reference/многострочную правку', () => {
  for (const [source, text] of [
    ['old', 'old\nnext'],
    ['old', '**old**'],
    ['[old][ID]\n\n[ID]: https://example.test/', '[new][ID]\n\n[ID]: https://example.test/'],
  ])
    expect(incrementalMarkdown(parseMarkdown(source!, 1), text!, 2)).toBeNull();
});
it.each(['A😀\r\nБ\rlast\n', '&NotEqualTilde; &amp; 😀 \\*', 'one\ntwo'])(
  'бинарная source-карта равна линейному определению %j',
  (text) => {
    for (const decode of [true, false]) {
      const map = mapText(text, decode);
      for (let at = 0; at <= text.length; at++) {
        let expected = 0,
          distance = Infinity;
        map.boundaries.forEach((source, index) => {
          if (source !== null && Math.abs(source - at) < distance) {
            distance = Math.abs(source - at);
            expected = index;
          }
        });
        expect(sourceToText(map, at)).toBe(expected);
      }
    }
  },
);
