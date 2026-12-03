import type { LinkDialogSnapshot, SourceView, WorkspaceEditor } from '../editors/workspace-editor';
import { classifyMarkdownUrl } from '../../formats';
import type { LinkAction } from '../../formats';
import { useEffect, useRef, useState } from 'react';
import {
  LuBold,
  LuItalic,
  LuStrikethrough,
  LuCode,
  LuList,
  LuListOrdered,
  LuListChecks,
  LuQuote,
  LuIndentIncrease,
  LuIndentDecrease,
  LuLink2,
  LuLink2Off,
  LuImagePlus,
  LuTable,
  LuTrash2,
} from 'react-icons/lu';
import {
  TbRowInsertBottom,
  TbColumnInsertRight,
  TbRowRemove,
  TbColumnRemove,
} from 'react-icons/tb';
import { CommandMenu } from './CommandMenu';

function LinkDialog({
  snapshot,
  editor,
  close,
}: {
  readonly snapshot: LinkDialogSnapshot;
  readonly editor: WorkspaceEditor;
  readonly close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [label, setLabel] = useState(snapshot.label),
    [url, setUrl] = useState(snapshot.url),
    [title, setTitle] = useState(snapshot.title),
    [convert, setConvert] = useState(false),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const apply = async (remove = false) => {
    setBusy(true);
    const action: LinkAction = remove
      ? { kind: snapshot.image ? 'remove-image' : 'remove-link' }
      : snapshot.image
        ? {
            kind: 'set-image',
            url,
            title,
            ...(label !== snapshot.label || !snapshot.existing ? { alt: label } : {}),
            convertReference: convert,
          }
        : {
            kind: 'set-link',
            url,
            title,
            ...(label !== snapshot.label || !snapshot.existing ? { label } : {}),
            convertReference: convert,
          };
    try {
      if (await editor.submitLinkDialog(snapshot, action)) close();
      else setError(editor.getSnapshot(snapshot.id).error ?? 'Команда не выполнена');
    } finally {
      setBusy(false);
    }
  };
  return (
    <dialog
      ref={dialog}
      aria-label={snapshot.image ? 'Изображение Markdown' : 'Ссылка Markdown'}
      onCancel={close}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void apply();
        }}
      >
        <h2>{snapshot.image ? 'Изображение' : 'Ссылка'}</h2>
        <label>
          {snapshot.image ? 'Alt' : 'Подпись'}
          <input
            aria-label={snapshot.image ? 'Alt' : 'Подпись ссылки'}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            autoFocus
          />
        </label>
        <label>
          Адрес
          <input aria-label="Адрес" value={url} onChange={(event) => setUrl(event.target.value)} />
        </label>
        <label>
          Заголовок
          <input
            aria-label="Заголовок ссылки"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        {snapshot.reference && (
          <label>
            <input
              type="checkbox"
              checked={convert}
              onChange={(event) => setConvert(event.target.checked)}
            />
            Преобразовать это reference-употребление в inline
          </label>
        )}
        {!classifyMarkdownUrl(url) && url && (
          <p>
            Открытие этого адреса запрещено. Изменение подписи существующей ссылки не меняет адрес.
          </p>
        )}
        {snapshot.image && (
          <p>Локальные изображения показываются после проверки; внешние адреса не загружаются.</p>
        )}
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={busy}>
          Применить
        </button>
        {snapshot.existing && (
          <button type="button" disabled={busy} onClick={() => void apply(true)}>
            Удалить {snapshot.image ? 'изображение' : 'ссылку'}
          </button>
        )}
        <button type="button" disabled={busy} onClick={close}>
          Отмена
        </button>
      </form>
    </dialog>
  );
}

function TableDialog({
  submit,
  close,
  error,
}: {
  readonly submit: (rows: number, columns: number) => Promise<boolean>;
  readonly close: () => void;
  readonly error: string | null;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState('1'),
    [columns, setColumns] = useState('1');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog ref={dialog} aria-label="Создание таблицы" onCancel={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          void submit(Number(rows), Number(columns)).finally(() => setBusy(false));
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
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={busy}>
          Создать таблицу
        </button>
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
  const [tableDialog, setTableDialog] = useState<LinkDialogSnapshot | null>(null);
  const [linkDialog, setLinkDialog] = useState<LinkDialogSnapshot | null>(null);
  const formattingDisabled = disabled || state.composing;
  const blockCommands = {
    quote: 'Цитата',
    bullet: 'Маркированный список',
    ordered: 'Нумерованный список',
    task: 'Список задач',
    indent: 'Увеличить отступ',
    outdent: 'Уменьшить отступ',
  } as const;
  const blockIcons = {
    quote: LuQuote,
    bullet: LuList,
    ordered: LuListOrdered,
    task: LuListChecks,
    indent: LuIndentIncrease,
    outdent: LuIndentDecrease,
  };
  const blockButton = (key: keyof typeof blockCommands, compact = false) => {
    const status = state.containers[key];
    const label = blockCommands[key];
    const Icon = blockIcons[key];
    return (
      <button
        key={key}
        className={compact ? 'format-symbol' : 'icon-label'}
        aria-label={label}
        aria-pressed={status?.active ?? false}
        title={status?.reason ?? label}
        disabled={formattingDisabled || !!status?.reason}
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
        <Icon aria-hidden="true" focusable="false" />
        {!compact && label}
      </button>
    );
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        !disabled &&
        !state.composing &&
        !linkDialog &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        (event.key.toLowerCase() === 'k' || event.code === 'KeyK')
      ) {
        event.preventDefault();
        void editor.prepareLinkDialog(id).then((snapshot) => {
          if (snapshot) setLinkDialog(snapshot);
        });
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [disabled, state.composing, linkDialog, editor, id]);
  return (
    <>
      <div className="markdown-toolbar" role="group" aria-label="Панель Markdown">
        <div className="markdown-mode" role="group" aria-label="Режим Markdown">
          <button
            disabled={disabled}
            aria-label="Исходный режим"
            aria-pressed={state.mode === 'source'}
            onClick={() => void editor.switchMode(id, 'source')}
          >
            Исходник
          </button>
          <button
            disabled={disabled}
            aria-label="Визуальный режим"
            aria-pressed={state.mode === 'visual'}
            onClick={() => void editor.switchMode(id, 'visual')}
          >
            Визуальный
          </button>
        </div>
        <div className="markdown-basic" role="group" aria-label="Базовое форматирование Markdown">
          <select
            aria-label="Стиль блока Markdown"
            value=""
            disabled={formattingDisabled}
            onChange={(event) => {
              const level = Number(event.target.value) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
              void editor.format(id, { kind: 'heading', level });
            }}
          >
            <option value="" disabled>
              Блок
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
              ['strong', 'Жирный', LuBold],
              ['emphasis', 'Курсив', LuItalic],
              ['strike', 'Зачёркнутый', LuStrikethrough],
              ['code', 'Код в строке', LuCode],
            ] as const
          ).map(([style, label, Icon]) => (
            <button
              key={style}
              className={`format-symbol format-${style}`}
              aria-label={label}
              aria-pressed={state.inline[style]}
              title={
                state.selection.anchor === state.selection.head ? `${label}: выделите текст` : label
              }
              disabled={formattingDisabled || state.selection.anchor === state.selection.head}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void editor.format(id, { kind: 'toggle-inline', style })}
            >
              <Icon aria-hidden="true" focusable="false" />
            </button>
          ))}
          {blockButton('bullet', true)}
          {blockButton('ordered', true)}
        </div>
        <div className="markdown-more">
          <CommandMenu title="Вставка" group="markdown-commands">
            <button
              disabled={disabled || state.composing}
              onClick={() =>
                void editor.prepareLinkDialog(id).then((snapshot) => {
                  if (snapshot) setLinkDialog(snapshot);
                })
              }
            >
              <LuLink2 aria-hidden="true" focusable="false" /> Ссылка…
            </button>
            <button
              disabled={disabled || state.composing}
              onClick={() =>
                void editor.prepareLinkDialog(id, true).then((snapshot) => {
                  if (snapshot) setLinkDialog(snapshot);
                })
              }
            >
              <LuImagePlus aria-hidden="true" focusable="false" /> Изображение…
            </button>
            <button
              disabled={disabled || state.composing}
              onClick={() => void editor.format(id, { kind: 'remove-link' })}
            >
              <LuLink2Off aria-hidden="true" focusable="false" /> Снять ссылку
            </button>
            <button
              disabled={disabled || state.composing}
              onClick={() => void editor.activateLink(id)}
            >
              Открыть ссылку
            </button>
          </CommandMenu>
          <CommandMenu title="Таблица" group="markdown-commands">
            <button
              disabled={disabled || state.composing}
              onClick={() =>
                void editor.prepareLinkDialog(id).then((snapshot) => {
                  if (snapshot) setTableDialog(snapshot);
                })
              }
            >
              <LuTable aria-hidden="true" focusable="false" /> Вставить таблицу…
            </button>
            {(
              [
                ['table-add-row', 'Добавить строку', TbRowInsertBottom],
                ['table-add-column', 'Добавить столбец', TbColumnInsertRight],
                ['table-delete-row', 'Удалить строку', TbRowRemove],
                ['table-delete-column', 'Удалить столбец', TbColumnRemove],
                ['table-delete', 'Удалить таблицу', LuTrash2],
              ] as const
            ).map(([kind, label, Icon]) => {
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
                  <Icon aria-hidden="true" focusable="false" /> {label}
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
          </CommandMenu>
          <CommandMenu title="Ещё" group="markdown-commands">
            {(['quote', 'task', 'indent', 'outdent'] as const).map((key) => blockButton(key))}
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
          </CommandMenu>
        </div>
      </div>
      {state.preparing && (
        <p className="workspace-notice" role="status">
          Подготовка визуального режима…{' '}
          <button onClick={() => editor.cancelPreparation(id)}>Отменить подготовку</button>
        </p>
      )}
      {linkDialog?.id === id && (
        <LinkDialog
          key={linkDialog.id + ':' + linkDialog.revision + ':' + linkDialog.generation}
          snapshot={linkDialog}
          editor={editor}
          close={() => {
            setLinkDialog(null);
            requestAnimationFrame(() => editor.focusDocument(id));
          }}
        />
      )}
      {tableDialog?.id === id && (
        <TableDialog
          error={state.error}
          close={() => setTableDialog(null)}
          submit={async (rows, columns) => {
            const applied = await editor.submitLinkDialog(tableDialog, {
              kind: 'table-create',
              rows,
              columns,
            });
            if (applied) {
              setTableDialog(null);
              requestAnimationFrame(() => editor.focusDocument(id));
            }
            return applied;
          }}
        />
      )}
    </>
  );
}
