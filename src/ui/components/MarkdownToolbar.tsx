import type { SourceView, WorkspaceEditor } from '../editors/workspace-editor';
import type { InlineStyle } from '../../formats';

export function MarkdownToolbar({
  id,
  editor,
  state,
}: {
  readonly id: string;
  readonly editor: WorkspaceEditor;
  readonly state: SourceView;
}) {
  const disabled = state.busy || !state.editable || state.pending !== null;
  return (
    <>
      <div className="source-toolbar" aria-label="Режим Markdown">
        <button
          disabled={disabled}
          aria-pressed={state.mode === 'source'}
          onClick={() => void editor.switchMode(id, 'source')}
        >
          Исходный режим
        </button>
        <button
          disabled={disabled}
          aria-pressed={state.mode === 'visual'}
          onClick={() => void editor.switchMode(id, 'visual')}
        >
          Визуальный режим
        </button>
      </div>
      <div
        className="source-toolbar"
        aria-label="Базовое форматирование Markdown"
        onMouseDown={(event) => {
          if ((event.target as HTMLElement).closest('button')) event.preventDefault();
        }}
      >
        <select
          aria-label="Стиль блока Markdown"
          value=""
          disabled={disabled || state.composing}
          onChange={(event) => {
            const level = Number(event.target.value) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
            void editor.format(id, { kind: 'heading', level });
          }}
        >
          <option value="" disabled>
            Стиль блока…
          </option>
          <option value="0">Абзац</option>
          {[1, 2, 3, 4, 5, 6].map((level) => (
            <option key={level} value={level}>
              Заголовок {level}
            </option>
          ))}
        </select>
        {(
          [
            ['strong', 'Жирный'],
            ['emphasis', 'Курсив'],
            ['strike', 'Зачёркнутый'],
            ['code', 'Код в строке'],
          ] as const
        ).map(([style, label]: readonly [InlineStyle, string]) => (
          <button
            key={style}
            aria-pressed={state.inline[style]}
            title={state.selection.anchor === state.selection.head ? 'Выделите текст' : undefined}
            disabled={
              disabled || state.composing || state.selection.anchor === state.selection.head
            }
            onClick={() => void editor.format(id, { kind: 'toggle-inline', style })}
          >
            {label}
          </button>
        ))}
        {(['quote', 'bullet', 'ordered', 'task', 'indent', 'outdent'] as const).map((key) => {
          const status = state.containers[key];
          const label = {
            quote: 'Цитата',
            bullet: 'Маркированный список',
            ordered: 'Нумерованный список',
            task: 'Список задач',
            indent: 'Увеличить отступ',
            outdent: 'Уменьшить отступ',
          }[key];
          return (
            <button
              key={key}
              aria-pressed={status?.active ?? false}
              title={status?.reason ?? label}
              disabled={disabled || state.composing || !!status?.reason}
              onClick={() =>
                void editor.format(
                  id,
                  key === 'quote'
                    ? { kind: 'set-quote', enabled: status?.active !== true }
                    : key === 'indent' || key === 'outdent'
                      ? { kind: key === 'indent' ? 'indent-list' : 'outdent-list' }
                      : { kind: 'set-list', style: key },
                )
              }
            >
              {label}
            </button>
          );
        })}
      </div>
      <p className="source-warning">
        P6.2 в работе: подключены базовые стили, списки и цитаты. Неоднозначные структурные
        диапазоны требуют исходный режим; таблицы, диалоги ссылок и оптимизация ещё не завершены.
        Изображения пока показаны метками, без загрузки.
      </p>
    </>
  );
}
