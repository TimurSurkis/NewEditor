import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { applyTransaction, createEditState, validSelection } from '../../src/core';
import { containerState, parseMarkdown, planContainerEdit } from '../../src/formats';
import type { StructuralAction } from '../../src/formats';
import { visualProjection, toSource, toVisual } from '../../src/ui/editors/visual-projection';
import { snapshot, transaction, value } from '../support/documents';

function run(
  source: string,
  selected: string | number,
  action: StructuralAction,
  backwards = false,
) {
  const at = typeof selected === 'number' ? selected : source.indexOf(selected);
  const end = typeof selected === 'number' ? at : at + selected.length;
  const before = backwards ? { anchor: end, head: at } : { anchor: at, head: end };
  const plan = value(planContainerEdit(parseMarkdown(source), before, action));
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
  selection: { select?: string; caretAfter?: string };
  action: StructuralAction;
  changeScope: string;
  expected: string;
}[];
it.each(['MV-06', 'MV-07', 'MV-08', 'MV-09', 'MV-14'])(
  '%s выполняется planner/core в точной области',
  (id) => {
    const c = cases.find((c) => c.id === id)!;
    const selected =
      c.selection.select ??
      c.source.indexOf(c.selection.caretAfter!) + c.selection.caretAfter!.length;
    const result = run(c.source, selected, c.action);
    expect(result.text).toBe(c.expected);
    const a = c.source.indexOf(c.changeScope),
      b = a + c.changeScope.length;
    expect(result.plan.body.changes.every((c) => c.from >= a && c.to <= b)).toBe(true);
  },
);
it.each(['\n', '\r\n', '\r'])('ordered split не перенумеровывает соседей %j', (eol) => {
  const source = `7) alphabeta${eol}42) end${eol}${eol}Tail.\n`;
  const result = run(source, source.indexOf('beta'), { kind: 'split-block' });
  expect(result.text).toBe(`7) alpha${eol}8) beta${eol}42) end${eol}${eol}Tail.\n`);
});
it('checkbox меняет только символ, выделение и номера сохраняются', () => {
  const source = '7) [X] alpha\r\n42) [ ] beta\r\n';
  const result = run(source, 'alpha', { kind: 'set-task', checked: false }, true);
  expect(result.text).toBe(source.replace('[X]', '[ ]'));
  expect(result.plan.selection).toEqual({ anchor: 12, head: 7 });
});
it('списки преобразуются из абзацев и сохраняют обратное выделение', () => {
  const source = 'alpha\r\n\r\nbeta\r\n\r\nTail.';
  const result = run(source, 'alpha\r\n\r\nbeta', { kind: 'set-list', style: 'task' }, true);
  expect(result.text).toBe('- [ ] alpha\r\n\r\n- [ ] beta\r\n\r\nTail.');
  expect(result.plan.selection.anchor).toBeGreaterThan(result.plan.selection.head);
  expect(result.text.slice(result.plan.selection.head, result.plan.selection.anchor)).toBe(
    'alpha\r\n\r\n- [ ] beta',
  );
});
it('цитата и все виды списков работают с кареткой в абзаце и на пустой строке', () => {
  const commands = [
    [{ kind: 'set-quote', enabled: true }, '> '],
    [{ kind: 'set-list', style: 'bullet' }, '- '],
    [{ kind: 'set-list', style: 'ordered' }, '1. '],
    [{ kind: 'set-list', style: 'task' }, '- [ ] '],
  ] as const;
  for (const [action, marker] of commands) {
    expect(run('пример', 3, action).text).toBe(`${marker}пример`);
    const empty = run('', 0, action);
    expect(empty.text).toBe(marker);
    expect(empty.plan.selection.head).toBe(marker.length);
    const eol = '\r\n';
    const between = run(`Первый${eol}${eol}Следующий`, `Первый${eol}`.length, action);
    expect(between.text).toBe(`Первый${eol}${eol}${marker}${eol}${eol}Следующий`);
    expect(between.plan.selection.head).toBe(`Первый${eol}${eol}${marker}`.length);
  }
});

it('indent/outdent с дочерним списком сохраняет структуру и текст', () => {
  const source = '- alpha\n- beta\n  - child\n\nTail.\n';
  const indented = run(source, 'beta', { kind: 'indent-list' });
  expect(indented.text).toBe('- alpha\n  - beta\n    - child\n\nTail.\n');
  expect(run(indented.text, 'beta', { kind: 'outdent-list' }).text).toBe(source);
});
it('первый sibling не indent, первый пункт Backspace выводит в абзац', () => {
  expect(
    planContainerEdit(
      parseMarkdown('- alpha\n- beta'),
      { anchor: 2, head: 2 },
      { kind: 'indent-list' },
    ).ok,
  ).toBe(false);
  expect(run('- alpha\n\nTail.', 2, { kind: 'join-backward' }).text).toBe('alpha\n\nTail.');
});
it('join backward/forward совместимых пунктов без потери соседей', () => {
  const source = '- alpha\r\n- beta\r\n- end\r\n';
  expect(run(source, source.indexOf('beta'), { kind: 'join-backward' }).text).toBe(
    '- alphabeta\r\n- end\r\n',
  );
  expect(run(source, source.indexOf('alpha') + 5, { kind: 'join-forward' }).text).toBe(
    '- alphabeta\r\n- end\r\n',
  );
});
it('split с дочерним списком или opaque отклонён до изменения', () => {
  for (const source of ['- alphabeta\n  - child\n', '- alpha<div>raw</div>beta\n'])
    expect(
      planContainerEdit(parseMarkdown(source), { anchor: 7, head: 7 }, { kind: 'split-block' }).ok,
    ).toBe(false);
});
it('quote split/join и снятие одного вложенного уровня локальны', () => {
  const source = '> > alphabeta\r\n\r\nTail.\r\n';
  const split = run(source, source.indexOf('beta'), { kind: 'split-block' });
  expect(split.text).toBe('> > alpha\r\n> > \r\n> > beta\r\n\r\nTail.\r\n');
  expect(run(split.text, split.text.indexOf('beta'), { kind: 'join-backward' }).text).toBe(source);
  expect(run(source, 'alpha', { kind: 'set-quote', enabled: false }).text).toBe(
    '> alphabeta\r\n\r\nTail.\r\n',
  );
});
it('active/mixed отражают цитаты и задачи', () => {
  const source = '> alpha\n\nbeta';
  expect(containerState(parseMarkdown(source), { anchor: 2, head: 7 }, 'quote')).toBe(true);
  expect(containerState(parseMarkdown(source), { anchor: 2, head: source.length }, 'quote')).toBe(
    'mixed',
  );
});
it.each(['- \n\nTail.', '- [ ] \n\nTail.', '- [x] \n\nTail.'])(
  'Enter выходит из пустого верхнего пункта: %j',
  (source) => {
    const at = source.indexOf('\n');
    expect(run(source, at, { kind: 'split-block' }).text).toBe('\n\nTail.');
  },
);
it('Enter на краях обычного абзаца создаёт пустой абзац', () => {
  expect(run('abc', 0, { kind: 'split-block' }).text).toBe('\n\nabc');
  expect(run('abc', 3, { kind: 'split-block' }).text).toBe('abc\n\n');
  expect(run('', 0, { kind: 'split-block' }).text).toBe('\n\n');
});
it('список внутри цитаты: split и indent сохраняют оба уровня', () => {
  const source = '> - alpha\r\n> - beta\r\n\r\nTail.';
  expect(run(source, 'beta', { kind: 'indent-list' }).text).toBe(
    '> - alpha\r\n>   - beta\r\n\r\nTail.',
  );
  expect(run(source, source.indexOf('beta') + 2, { kind: 'split-block' }).text).toBe(
    '> - alpha\r\n> - be\r\n> - ta\r\n\r\nTail.',
  );
});
it('task prefix не считается отступом содержимого списка', () => {
  const source = '- [x] alpha\n- [ ] beta\n  - child\n\nTail.';
  const indented = run(source, 'beta', { kind: 'indent-list' });
  expect(indented.text).toBe('- [x] alpha\n  - [ ] beta\n    - child\n\nTail.');
  expect(run(indented.text, 'beta', { kind: 'outdent-list' }).text).toBe(source);
  expect(run(source, 'alpha', { kind: 'set-list', style: 'ordered' }).text).toBe(
    '1. alpha\n2. beta\n   - child\n\nTail.',
  );
});
it('Enter в пустой цитате снимает один уровень, не соседний абзац', () => {
  expect(run('> \n\nTail.', 2, { kind: 'split-block' }).text).toBe('\n\nTail.');
  const source = '> alpha\n> \n> ';
  expect(run(source, source.length, { kind: 'split-block' }).text).toBe('> alpha\n\n');
});
it('Backspace/Delete соединяют совместимые соседние цитаты одного уровня', () => {
  const source = '> > alpha\r\n\r\n> > beta\r\n\r\nTail.';
  expect(run(source, source.indexOf('beta'), { kind: 'join-backward' }).text).toBe(
    '> > alphabeta\r\n\r\nTail.',
  );
  expect(run(source, source.indexOf('alpha') + 5, { kind: 'join-forward' }).text).toBe(
    '> > alphabeta\r\n\r\nTail.',
  );
});
it('outdent верхнего пункта отделяет новый абзац от оставшегося списка', () => {
  expect(run('- alpha\r\n- beta\r\n- end\r\n', 'beta', { kind: 'outdent-list' }).text).toBe(
    '- alpha\r\n\r\nbeta\r\n- end\r\n',
  );
  expect(run('- alpha\n- beta\n', 'alpha\n- beta', { kind: 'outdent-list' }).text).toBe(
    'alpha\n\nbeta\n',
  );
});
it('split ordered task сохраняет вид списка, start и даёт новую unchecked задачу', () => {
  const source = '7) [X] alphabeta\r\n42) [ ] end\r\n';
  expect(run(source, source.indexOf('beta'), { kind: 'split-block' }).text).toBe(
    '7) [X] alpha\r\n8) [ ] beta\r\n42) [ ] end\r\n',
  );
});
it.each([
  '- Parent\n  - \n\nTail.',
  '- [ ] \n\nTail.',
  '> \r\n\r\nTail.',
  'alpha\r\n\n\rTail.',
  '\n\n',
  '## \n\nTail.',
])('пустые диапазоны проекции взаимно отображаются в исходник: %j', (source) => {
  const projection = visualProjection(source);
  const empty = projection.spans.filter((span) => span.map && span.from === span.to);
  expect(empty.length).toBeGreaterThan(0);
  for (const span of empty) {
    expect(toSource(projection, span.pmFrom)).toBe(span.from);
    expect(toVisual(projection, span.from)).toBe(span.pmFrom);
  }
});
it('пустой task активен по исходному префиксу, checkbox не меняет соседей', () => {
  const source = '- [ ] \n- end\n';
  expect(containerState(parseMarkdown(source), { anchor: 6, head: 6 }, 'task')).toBe(true);
  expect(run(source, 0, { kind: 'set-task', checked: true }).text).toBe('- [x] \n- end\n');
});
it.each(['- [x] alpha\n- [ ] end\n', '7) [X] alpha\r\n42) [ ] end\r\n', '* alpha\n* end\n'])(
  'Enter на краях непустого пункта создаёт пункт того же вида: %j',
  (source) => {
    const at = source.indexOf('alpha'),
      eol = source.includes('\r\n') ? '\r\n' : '\n';
    const prefix = source.startsWith('7)') ? '8) [ ] ' : source.startsWith('*') ? '* ' : '- [ ] ';
    expect(run(source, at + 5, { kind: 'split-block' }).text).toBe(
      source.slice(0, at + 5) + eol + prefix + source.slice(at + 5),
    );
    expect(run(source, at, { kind: 'split-block' }).text).toBe(
      source.slice(0, at) + eol + prefix + source.slice(at),
    );
  },
);
it('преобразование пустого ordinary/task пункта учитывает префикс, а не checked', () => {
  expect(run('- \n\nTail.', 1, { kind: 'set-list', style: 'task' }).text).toBe('- [ ] \n\nTail.');
  expect(run('- [ ] \n\nTail.', 2, { kind: 'set-list', style: 'bullet' }).text).toBe('- \n\nTail.');
});
it('join сравнивает состояние пустых задач по исходнику, не checked=null', () => {
  const source = '- [x] \n- [ ] \n';
  expect(
    planContainerEdit(parseMarkdown(source), { anchor: 6, head: 6 }, { kind: 'join-forward' }).ok,
  ).toBe(false);
  const same = '- [ ] alpha\n- [ ] \n';
  expect(run(same, same.indexOf('\n') + 1 + 6, { kind: 'join-backward' }).text).toBe(
    '- [ ] alpha\n',
  );
});
