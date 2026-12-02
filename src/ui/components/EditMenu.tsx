import { useCallback, useSyncExternalStore } from 'react';
import type { ReadClipboard } from '../../application';
import type { WorkspaceEditor } from '../editors/workspace-editor';
import { CommandMenu } from './CommandMenu';

export function EditMenu({
  id,
  editor,
  disabled,
  readClipboard,
}: {
  readonly id: string | null;
  readonly editor: WorkspaceEditor;
  readonly disabled: boolean;
  readonly readClipboard: ReadClipboard;
}) {
  const view = useSyncExternalStore(
    useCallback((listener) => (id ? editor.subscribe(id, listener) : () => {}), [editor, id]),
    useCallback(() => (id ? editor.getSnapshot(id) : null), [editor, id]),
  );
  const locked = !id || disabled || !view || view.busy || !view.editable;
  const clipboardLocked = locked || view?.composing || view?.pending !== null;
  const noSelection = view?.selection.anchor === view?.selection.head;
  const search = (replaceOpen: boolean) => {
    if (!id) return;
    editor.setSearch(id, { searchOpen: true, replaceOpen });
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Найти"]')?.focus();
    });
  };
  return (
    <CommandMenu title="Правка">
      <button disabled={locked || !view?.canUndo} onClick={() => id && void editor.history(id)}>
        Отменить
      </button>
      <button
        disabled={locked || !view?.canRedo}
        onClick={() => id && void editor.history(id, true)}
      >
        Повторить
      </button>
      <button
        disabled={clipboardLocked || noSelection}
        onClick={() => id && void editor.clipboard(id, 'cut', readClipboard)}
      >
        Вырезать
      </button>
      <button
        disabled={clipboardLocked || noSelection}
        onClick={() => id && void editor.clipboard(id, 'copy', readClipboard)}
      >
        Копировать
      </button>
      <button
        disabled={clipboardLocked}
        onClick={() => id && void editor.clipboard(id, 'paste', readClipboard)}
      >
        Вставить
      </button>
      <button disabled={locked} onClick={() => id && void editor.selectAll(id)}>
        Выделить всё
      </button>
      <button disabled={locked} onClick={() => search(false)}>
        Найти…
      </button>
      <button disabled={locked} onClick={() => search(true)}>
        Заменить…
      </button>
    </CommandMenu>
  );
}
