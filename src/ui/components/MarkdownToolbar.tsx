import type { SourceView, WorkspaceEditor } from '../editors/workspace-editor';
import type { InlineStyle } from '../../formats';
import { useEffect, useRef, useState } from 'react';

function TableDialog({
  submit,
  close,
}: {
  readonly submit: (rows: number, columns: number) => void;
  readonly close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState('1'),
    [columns, setColumns] = useState('1');
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog ref={dialog} aria-label="Создание таблицы" onCancel={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit(Number(rows), Number(columns));
        }}
      >
        <h2>Создание таблицы</h2>
        <label>
          Строк данных
          <input
            aria-label="Строк данных"
            type="number"
            min="1"
            max="100"
            required
            value={rows}
            onChange={(event) => setRows(event.target.value)}
            autoFocus
          />
        </label>
        <label>
          Столбцов
          <input
            aria-label="Столбцов"
            type="number"
            min="1"
            max="100"
            required
            value={columns}
            onChange={(event) => setColumns(event.target.value)}
          />
        </label>
        <p>Заголовок и новые ячейки будут пустыми.</p>
        <button type="submit">Создать таблицу</button>
        <button type="button" onClick={close}>
          Отмена
        </button>
      </form>
    </dialog>
  );
}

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
  const [language, setLanguage] = useState('');
  const [tableDialog, setTableDialog] = useState<{ id: string; revision: number } | null>(null);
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
        <button
          disabled={disabled || state.composing}
          onClick={() => setTableDialog({ id, revision: state.sourceRevision })}
        >
          Вставить таблицу…
        </button>
        {(
          [
            ['table-add-row', 'Добавить строку'],
            ['table-add-column', 'Добавить столбец'],
            ['table-delete-row', 'Удалить строку'],
            ['table-delete-column', 'Удалить столбец'],
            ['table-delete', 'Удалить таблицу'],
          ] as const
        ).map(([kind, label]) => {
          const reason = !state.table
            ? state.mode === 'visual'
              ? 'Выберите ячейку таблицы'
              : null
            : kind === 'table-delete-row' && (state.table.row === 0 || state.table.rows <= 1)
              ? 'Header/последняя data-строка: используйте «Удалить таблицу»'
              : kind === 'table-delete-column' && state.table.columns === 1
                ? 'Последний столбец: используйте «Удалить таблицу»'
                : null;
          return (
            <button
              key={kind}
              title={reason ?? label}
              disabled={disabled || state.composing || !!reason}
              onClick={() => void editor.format(id, { kind })}
            >
              {label}
            </button>
          );
        })}
        <select
          aria-label="Выравнивание столбца"
          value={state.table?.alignment ?? ''}
          disabled={disabled || state.composing || (!state.table && state.mode === 'visual')}
          onChange={(event) =>
            void editor.format(id, {
              kind: 'table-set-align',
              alignment: (event.target.value || null) as 'left' | 'center' | 'right' | null,
            })
          }
        >
          <option value="">Без выравнивания</option>
          <option value="left">По левому краю</option>
          <option value="center">По центру</option>
          <option value="right">По правому краю</option>
        </select>
      </div>
      <div
        className="source-toolbar"
        aria-label="Код и разделители"
        onMouseDown={(event) => {
          if ((event.target as HTMLElement).tagName === 'BUTTON') event.preventDefault();
        }}
      >
        <label>
          Язык кода
          <input
            aria-label="Язык кода"
            value={language}
            onChange={(event) => setLanguage(event.target.value)}
            disabled={disabled || state.composing}
          />
        </label>
        {(
          [
            ['insert-code-block', 'Код'],
            ['remove-code-block', 'Снять блок кода'],
            ['set-code-language', 'Применить язык'],
            ['thematic-break-insert', 'Разделитель'],
            ['thematic-break-remove', 'Удалить разделитель'],
          ] as const
        ).map(([kind, label]) => (
          <button
            key={kind}
            aria-pressed={kind === 'insert-code-block' ? state.block === 'code' : undefined}
            title={
              kind === 'remove-code-block' || kind === 'set-code-language'
                ? 'Выберите блок кода'
                : kind === 'thematic-break-remove'
                  ? 'Выберите разделитель'
                  : label
            }
            disabled={
              disabled ||
              state.composing ||
              (state.block !== null &&
                (kind === 'remove-code-block' || kind === 'set-code-language'
                  ? state.block !== 'code'
                  : kind === 'thematic-break-remove'
                    ? state.block !== 'rule'
                    : kind === 'insert-code-block'
                      ? state.block !== 'text'
                      : false))
            }
            onClick={() =>
              void editor.format(
                id,
                kind === 'insert-code-block' || kind === 'set-code-language'
                  ? { kind, language }
                  : { kind },
              )
            }
          >
            {label}
          </button>
        ))}
      </div>
      {tableDialog?.id === id && (
        <TableDialog
          close={() => setTableDialog(null)}
          submit={(rows, columns) => {
            void editor.format(id, { kind: 'table-create', rows, columns }, tableDialog.revision);
            setTableDialog(null);
          }}
        />
      )}
      <p className="source-warning">
        P6.2 в работе: подключены базовые стили, списки, цитаты и таблицы. Неоднозначные структурные
        диапазоны требуют исходный режим; диалоги ссылок и оптимизация ещё не завершены. Изображения
        пока показаны метками, без загрузки.
      </p>
    </>
  );
}
