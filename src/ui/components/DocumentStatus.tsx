import type { WorkspaceTab } from '../../application';
import type { WorkspaceEditor } from '../editors/workspace-editor';
import { DocumentStatistics } from './DocumentStatistics';

export function DocumentStatus({
  tab,
  editor,
  disabled,
}: {
  readonly tab: WorkspaceTab;
  readonly editor: WorkspaceEditor;
  readonly disabled: boolean;
}) {
  const { document } = tab.view.edit;
  const { encoding, bom } = document.fileMetadata;
  const save = tab.view.save;
  const saveState = tab.saving
    ? 'Сохранение…'
    : save.kind === 'unknown'
      ? 'Исход записи неизвестен — проверьте сохранение'
      : save.kind === 'history-pending'
        ? 'Файл записан; история ожидает завершения'
        : save.kind === 'failed'
          ? `Файл не записан: ${save.error.message}`
          : tab.view.conflict.kind !== 'none'
            ? 'Конфликт: исходный файл изменён или удалён'
            : tab.view.isDirty
              ? 'Есть несохранённые изменения'
              : document.location
                ? 'Сохранено'
                : 'Новый документ';
  return (
    <footer className="document-status" aria-label="Состояние документа">
      <DocumentStatistics id={tab.id} text={document.text} editor={editor} />
      <div className="document-status-metadata">
        <span>{document.format === 'txt' ? 'TXT' : 'Markdown'}</span>
        <details
          className="document-encoding"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.removeAttribute('open');
            event.currentTarget.querySelector('summary')?.focus();
          }}
        >
          <summary aria-label="Настроить кодировку">
            {encoding === 'utf-8' ? 'UTF-8' : 'Windows-1251'}
            {bom ? ' · BOM' : ''}
          </summary>
          <div className="document-encoding-options">
            <label>
              Кодировка
              <select
                aria-label="Кодировка"
                value={encoding}
                disabled={disabled}
                onChange={(event) =>
                  void editor.changeMetadata(tab.id, {
                    encoding: event.target.value === 'windows-1251' ? 'windows-1251' : 'utf-8',
                    bom: event.target.value === 'windows-1251' ? false : bom,
                  })
                }
              >
                <option value="utf-8">UTF-8</option>
                <option value="windows-1251">Windows-1251</option>
              </select>
            </label>
            <label>
              <input
                aria-label="UTF-8 BOM"
                type="checkbox"
                checked={bom}
                disabled={disabled || encoding !== 'utf-8'}
                onChange={(event) =>
                  void editor.changeMetadata(tab.id, {
                    encoding: 'utf-8',
                    bom: event.target.checked,
                  })
                }
              />
              UTF-8 BOM
            </label>
          </div>
        </details>
        <span data-testid="save-state">{saveState}</span>
      </div>
    </footer>
  );
}
