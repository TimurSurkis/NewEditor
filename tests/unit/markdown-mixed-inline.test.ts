import { expect, it } from 'vitest';
import { createEditState, applyTransaction } from '../../src/core';
import { parseMarkdown, planBasicMarkdown } from '../../src/formats';
import { snapshot, transaction, value } from '../support/documents';
function run(
  source: string,
  from: number,
  to: number,
  enabled: boolean,
  style: 'strong' | 'emphasis' | 'strike' = 'strong',
) {
  const before = { anchor: from, head: to },
    plan = value(
      planBasicMarkdown(parseMarkdown(source), before, { kind: 'inline', style, enabled }),
    );
  const state = createEditState('md', 'markdown', snapshot(source));
  return value(applyTransaction(state, transaction(state, plan.body, before, plan.selection))).state
    .document.text;
}
it('mixed включает стиль во всех текстовых частях без дублирующих маркеров', () => {
  expect(run('a **b** c', 0, 9, true)).toBe('**a b c**');
  expect(run('**ab**cd', 3, 7, true)).toBe('**abc**d');
});
it('частичное снятие сохраняет стиль за пределами выделения', () => {
  expect(run('Before **abcd** Tail.', 10, 12, false)).toBe('Before **a**bc**d** Tail.');
});
it('снятие одного стиля не снимает вложенные другие', () => {
  expect(run('**a *b* c**', 2, 9, false)).toBe('a *b* c');
});
it('снятие через link сохраняет target/title', () => {
  const source = '**a [b](https://example.test/ "T") c**';
  expect(run(source, 2, source.length - 2, false)).toBe('a [b](https://example.test/ "T") c');
});
it('совместимые sibling-абзацы форматируются одной source-транзакцией', () => {
  expect(run('one\n\ntwo', 0, 8, true)).toBe('**one**\n\n**two**');
  expect(run('**one**\n\n**two**', 2, 14, false)).toBe('one\n\ntwo');
});
