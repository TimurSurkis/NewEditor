import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { documentStatistics } from '../document-statistics';
import type { WorkspaceEditor } from '../editors/workspace-editor';

export function DocumentStatistics({
  id,
  text,
  editor,
}: {
  readonly id: string;
  readonly text: string;
  readonly editor: WorkspaceEditor;
}) {
  const view = useSyncExternalStore(
    useCallback((listener) => editor.subscribe(id, listener), [editor, id]),
    useCallback(() => editor.getSnapshot(id), [editor, id]),
  );
  const statistics = useMemo(() => documentStatistics(text), [text]);
  const before = text.slice(0, view.selection.head);
  const lines = before.split(/\r\n|\r|\n/);
  const column = Array.from(lines[lines.length - 1] ?? '').length + 1;
  return (
    <div className="document-statistics" aria-label="Статистика документа">
      <span>{statistics.words} слов</span>
      <span>{statistics.characters} символов</span>
      {view.mode === 'source' && (
        <span>
          Строка {lines.length}, столбец {column}
        </span>
      )}
    </div>
  );
}
