import { useCallback, useSyncExternalStore } from 'react';
import { LuUndo2, LuRedo2, LuScissors, LuCopy, LuClipboardPaste, LuSearch } from 'react-icons/lu';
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
        <LuUndo2 aria-hidden="true" focusable="false" /> Отменить
      </button>
      <button
        disabled={locked || !view?.canRedo}
        onClick={() => id && void editor.history(id, true)}
      >
        <LuRedo2 aria-hidden="true" focusable="false" /> Повторить
      </button>
      <button
        disabled={clipboardLocked || noSelection}
        onClick={() => id && void editor.clipboard(id, 'cut', readClipboard)}
      >
        <LuScissors aria-hidden="true" focusable="false" /> Вырезать
      </button>
      <button
        disabled={clipboardLocked || noSelection}
        onClick={() => id && void editor.clipboard(id, 'copy', readClipboard)}
      >
        <LuCopy aria-hidden="true" focusable="false" /> Копировать
      </button>
      <button
        disabled={clipboardLocked}
        onClick={() => id && void editor.clipboard(id, 'paste', readClipboard)}
      >
        <LuClipboardPaste aria-hidden="true" focusable="false" /> Вставить
      </button>
      <button disabled={locked} onClick={() => id && void editor.selectAll(id)}>
        Выделить всё
      </button>
      <button disabled={locked} onClick={() => search(false)}>
        <LuSearch aria-hidden="true" focusable="false" /> Найти…
      </button>
      <button disabled={locked} onClick={() => search(true)}>
        Заменить…
      </button>
    </CommandMenu>
  );
}
