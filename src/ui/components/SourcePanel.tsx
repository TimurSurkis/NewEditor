import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { LuChevronDown, LuChevronUp, LuX } from 'react-icons/lu';
import type { WorkspaceEditor } from '../editors/workspace-editor';
import { MarkdownToolbar } from './MarkdownToolbar';

export function SourcePanel({
  id,
  editor,
}: {
  readonly id: string;
  readonly editor: WorkspaceEditor;
}) {
  const state = useSyncExternalStore(
    useCallback((listener) => editor.subscribe(id, listener), [editor, id]),
    useCallback(() => editor.getSnapshot(id), [editor, id]),
  );
  const element = useRef<HTMLDivElement>(null),
    query = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (element.current) editor.mount(id, element.current);
    return () => editor.detach(id);
  }, [id, editor]);
  useEffect(() => {
    if (state.searchOpen) query.current?.focus();
  }, [state.searchOpen]);
  return (
    <div
      className="source-panel"
      onKeyDownCapture={(event) => {
        const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
        if (
          state.markdown &&
          mod &&
          event.target instanceof Element &&
          event.target.closest('.workspace-source-editor, .workspace-visual-editor') &&
          (['b', 'i'].includes(event.key.toLowerCase()) || ['KeyB', 'KeyI'].includes(event.code))
        ) {
          event.preventDefault();
          void editor.format(id, {
            kind: 'toggle-inline',
            style: event.key.toLowerCase() === 'b' || event.code === 'KeyB' ? 'strong' : 'emphasis',
          });
          return;
        }
        if (
          mod &&
          (['f', 'h'].includes(event.key.toLowerCase()) || ['KeyF', 'KeyH'].includes(event.code))
        ) {
          event.preventDefault();
          editor.setSearch(id, {
            searchOpen: true,
            replaceOpen: event.key.toLowerCase() === 'h' || event.code === 'KeyH',
          });
          query.current?.focus();
        } else if (event.key === 'F3') {
          event.preventDefault();
          void editor.find(id, event.shiftKey);
        } else if (event.key === 'Escape' && state.searchOpen) {
          event.preventDefault();
          editor.setSearch(id, { searchOpen: false });
          editor.focusDocument(id);
        }
      }}
    >
      {state.markdown && <MarkdownToolbar id={id} editor={editor} state={state} />}
      {state.composing && (
        <p className="workspace-notice" role="status">
          Завершите ввод для перехода
        </p>
      )}
      {state.searchOpen && (
        <section className="source-search" aria-label="Поиск и замена">
          {state.markdown && (
            <p>
              Поиск по Markdown-исходнику. Скрытое совпадение и замена открывают исходный режим.
            </p>
          )}
          <label>
            Найти
            <textarea
              rows={1}
              ref={query}
              aria-label="Найти"
              value={state.query}
              onChange={(event) => editor.setSearch(id, { query: event.target.value })}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={state.matchCase}
              onChange={(event) => editor.setSearch(id, { matchCase: event.target.checked })}
            />
            Учитывать регистр
          </label>
          <output aria-label="Совпадения">
            {state.current} / {state.matches}
          </output>
          <button
            aria-label="Предыдущее"
            title="Предыдущее совпадение (Shift+F3)"
            disabled={!state.matches || state.busy || !state.editable}
            onClick={() => void editor.find(id, true)}
          >
            <LuChevronUp aria-hidden="true" focusable="false" />
          </button>
          <button
            aria-label="Следующее"
            title="Следующее совпадение (F3)"
            disabled={!state.matches || state.busy || !state.editable}
            onClick={() => void editor.find(id)}
          >
            <LuChevronDown aria-hidden="true" focusable="false" />
          </button>
          <button
            aria-label="Закрыть поиск"
            title="Закрыть поиск (Esc)"
            onClick={() => {
              editor.setSearch(id, { searchOpen: false });
              editor.focusDocument(id);
            }}
          >
            <LuX aria-hidden="true" focusable="false" />
          </button>
          {state.replaceOpen && (
            <div className="source-replacement">
              <label>
                Заменить на
                <textarea
                  rows={1}
                  aria-label="Заменить на"
                  value={state.replacement}
                  onChange={(event) => editor.setSearch(id, { replacement: event.target.value })}
                />
              </label>
              <button
                disabled={!state.matches || state.busy || !state.editable}
                onClick={() => void editor.replace(id)}
              >
                Заменить
              </button>
              <button
                disabled={!state.matches || state.busy || !state.editable}
                onClick={() => void editor.replace(id, true)}
              >
                Заменить всё
              </button>
            </div>
          )}
        </section>
      )}
      {state.error && (
        <section role="alert" className="editor-notice">
          <div className="editor-notice-heading">
            <p>{state.error}</p>
            {state.pending === null && (
              <button
                onClick={() => {
                  editor.dismissError(id);
                  editor.focusDocument(id);
                }}
              >
                Закрыть сообщение
              </button>
            )}
          </div>
          {state.pending !== null && (
            <div className="editor-notice-input">
              <label>
                Неподтверждённый ввод
                <textarea aria-label="Неподтверждённый ввод" readOnly value={state.pending} />
              </label>
              <button
                onClick={() => {
                  editor.discardPending(id);
                  editor.focusDocument(id);
                }}
              >
                Отбросить неподтверждённый ввод
              </button>
            </div>
          )}
        </section>
      )}
      <div
        className={state.mode === 'visual' ? 'workspace-visual-editor' : 'workspace-source-editor'}
        ref={element}
      />
    </div>
  );
}
