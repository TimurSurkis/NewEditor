import { useState, useSyncExternalStore } from 'react';
import type { DraftRecoveryBrowser, HistoryBrowser, WorkspaceApplication } from '../../application';
import './Workspace.css';
import type { WorkspaceEditor } from '../editors/workspace-editor';
import { SourcePanel } from './SourcePanel';
import { VersionHistory } from './VersionHistory';
import { DraftRecoveryPanel } from './DraftRecoveryPanel';
import { DocumentStatistics } from './DocumentStatistics';

export function Workspace({
  workspace,
  editor,
  history,
  recovery,
}: {
  readonly workspace: WorkspaceApplication;
  readonly editor: WorkspaceEditor;
  readonly history: HistoryBrowser;
  readonly recovery: DraftRecoveryBrowser;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const state = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  return (
    <main
      className="workspace"
      aria-label="Документы"
      onKeyDown={(event) => {
        if (event.defaultPrevented || !active || state.ending) return;
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          (event.key.toLowerCase() === 's' || event.code === 'KeyS')
        ) {
          event.preventDefault();
          void workspace.save(active.id, event.shiftKey);
          return;
        }
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          (['f', 'h'].includes(event.key.toLowerCase()) || ['KeyF', 'KeyH'].includes(event.code))
        ) {
          event.preventDefault();
          editor.setSearch(active.id, {
            searchOpen: true,
            replaceOpen: event.key.toLowerCase() === 'h' || event.code === 'KeyH',
          });
          event.currentTarget
            .querySelector<HTMLTextAreaElement>('textarea[aria-label="Найти"]')
            ?.focus();
        } else if (event.key === 'F3') {
          event.preventDefault();
          void editor.find(active.id, event.shiftKey);
        }
      }}
    >
      <div className="workspace-toolbar" aria-label="Команды документов">
        {state.tabs.length > 0 && (
          <button
            disabled={state.transitioning || state.ending}
            onClick={() => void workspace.create('txt')}
          >
            Новый TXT
          </button>
        )}
        {state.tabs.length > 0 && (
          <button
            disabled={state.transitioning || state.ending}
            onClick={() => void workspace.create('markdown')}
          >
            Новый Markdown
          </button>
        )}
        {state.tabs.length > 0 && (
          <button
            disabled={state.opening || state.transitioning || state.ending}
            onClick={() => void workspace.open()}
          >
            {state.opening ? 'Открытие…' : 'Открыть…'}
          </button>
        )}
        <button disabled={state.ending} onClick={() => void workspace.refreshExternal()}>
          Проверить изменения
        </button>
        {active && (
          <>
            <button onClick={() => setHistoryOpen(!historyOpen)} aria-expanded={historyOpen}>
              История версий
            </button>
            <button
              disabled={
                active.saving ||
                active.closing ||
                state.ending ||
                state.transitioning ||
                ['unknown', 'history-pending'].includes(active.view.save.kind)
              }
              onClick={() => void workspace.save(active.id)}
            >
              Сохранить
            </button>
            <button
              disabled={
                active.saving ||
                active.closing ||
                state.ending ||
                state.transitioning ||
                ['unknown', 'history-pending'].includes(active.view.save.kind)
              }
              onClick={() => void workspace.save(active.id, true)}
            >
              Сохранить как…
            </button>
            {['unknown', 'history-pending'].includes(active.view.save.kind) && (
              <button onClick={() => void workspace.reconcile(active.id)}>
                Проверить сохранение
              </button>
            )}
          </>
        )}
      </div>
      {state.transitioning && <p role="status">Ожидание подтверждения ввода…</p>}
      <DraftRecoveryPanel
        recovery={recovery}
        workspace={workspace}
        disabled={state.opening || state.transitioning || state.ending}
      />
      {state.errors.length > 0 && (
        <section role="alert" className="workspace-errors">
          <ul>
            {state.errors.map((message, index) => (
              <li key={index}>{message}</li>
            ))}
          </ul>
          <button onClick={workspace.clearErrors}>Скрыть ошибки</button>
        </section>
      )}
      {state.tabs.length > 0 ? (
        <>
          <div className="workspace-tab-row">
            <div role="tablist" aria-label="Вкладки документов" className="workspace-tabs">
              {state.tabs.map((tab, index) => (
                <div className="workspace-tab" key={tab.id}>
                  <button
                    role="tab"
                    id={`tab-${tab.id}`}
                    aria-selected={tab.id === state.activeId}
                    aria-controls={`panel-${tab.id}`}
                    tabIndex={tab.id === state.activeId ? 0 : -1}
                    disabled={tab.closing || state.transitioning || state.ending}
                    title={`${tab.name} · ${tab.view.edit.document.location?.resourceId ?? 'Новый документ'}`}
                    onClick={() => void workspace.select(tab.id)}
                    onKeyDown={(event) => {
                      const next =
                        event.key === 'ArrowRight'
                          ? (index + 1) % state.tabs.length
                          : event.key === 'ArrowLeft'
                            ? (index + state.tabs.length - 1) % state.tabs.length
                            : event.key === 'Home'
                              ? 0
                              : event.key === 'End'
                                ? state.tabs.length - 1
                                : null;
                      if (next === null) return;
                      event.preventDefault();
                      const target = state.tabs[next]!;
                      void workspace.select(target.id);
                      document.getElementById(`tab-${target.id}`)?.focus();
                    }}
                  >
                    {tab.name}
                    {tab.view.isDirty && <span aria-label="Есть несохранённые изменения"> *</span>}
                  </button>
                  <button
                    aria-label={`Закрыть ${tab.name}`}
                    disabled={tab.closing || tab.saving || state.transitioning || state.ending}
                    onClick={() => void workspace.close(tab.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <details className="workspace-add-tab">
              <summary aria-label="Новый документ" title="Новый документ">
                +
              </summary>
              <div>
                <button
                  disabled={state.transitioning || state.ending}
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    void workspace.create('txt');
                  }}
                >
                  Новый TXT
                </button>
                <button
                  disabled={state.transitioning || state.ending}
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    void workspace.create('markdown');
                  }}
                >
                  Новый Markdown
                </button>
              </div>
            </details>
          </div>
          {active && (
            <section
              role="tabpanel"
              id={`panel-${active.id}`}
              aria-labelledby={`tab-${active.id}`}
              className="workspace-panel"
            >
              <div className="workspace-metadata">
                {active.view.edit.document.format === 'txt' ? 'TXT' : 'Markdown'} ·{' '}
                {active.view.edit.document.fileMetadata.encoding}
                {active.view.edit.document.fileMetadata.bom ? ' · BOM' : ''}
                <label>
                  Кодировка
                  <select
                    aria-label="Кодировка"
                    value={active.view.edit.document.fileMetadata.encoding}
                    disabled={active.closing || state.ending}
                    onChange={(event) =>
                      void editor.changeMetadata(active.id, {
                        encoding: event.target.value === 'windows-1251' ? 'windows-1251' : 'utf-8',
                        bom:
                          event.target.value === 'windows-1251'
                            ? false
                            : active.view.edit.document.fileMetadata.bom,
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
                    checked={active.view.edit.document.fileMetadata.bom}
                    disabled={
                      active.closing ||
                      state.ending ||
                      active.view.edit.document.fileMetadata.encoding !== 'utf-8'
                    }
                    onChange={(event) =>
                      void editor.changeMetadata(active.id, {
                        encoding: 'utf-8',
                        bom: event.target.checked,
                      })
                    }
                  />
                  UTF-8 BOM
                </label>
              </div>
              <p data-testid="save-state">
                {active.saving
                  ? 'Сохранение…'
                  : active.view.save.kind === 'unknown'
                    ? 'Исход записи неизвестен — проверьте сохранение'
                    : active.view.save.kind === 'history-pending'
                      ? 'Файл записан; история ожидает завершения'
                      : active.view.save.kind === 'failed'
                        ? `Файл не записан: ${active.view.save.error.message}`
                        : active.view.conflict.kind !== 'none'
                          ? 'Конфликт: исходный файл изменён или удалён'
                          : active.view.isDirty
                            ? 'Есть несохранённые изменения'
                            : active.view.edit.document.location
                              ? 'Сохранено'
                              : 'Новый документ'}
              </p>
              {active.view.draftError && (
                <p role="alert">Авточерновик: {active.view.draftError.message}</p>
              )}
              <SourcePanel key={active.id} id={active.id} editor={editor} />
              {historyOpen && (
                <VersionHistory
                  key={`${active.id}:${JSON.stringify(active.view.edit.document.location)}`}
                  tab={active}
                  workspace={workspace}
                  editor={editor}
                  history={history}
                />
              )}
              {active.externalError && <p role="alert">Проверка файла: {active.externalError}</p>}
              {active.view.conflict.kind !== 'none' && (
                <section aria-label="Внешние изменения" className="workspace-conflict">
                  <h2>
                    {active.view.conflict.kind === 'deleted'
                      ? 'Файл удалён. Рабочая копия сохранена в редакторе.'
                      : 'Файл изменён вне редактора. Рабочая копия не перезаписана.'}
                  </h2>
                  <button
                    disabled={active.saving || state.ending}
                    onClick={() => void workspace.save(active.id, true)}
                  >
                    Сохранить копию…
                  </button>
                  <p>
                    Можно оставить рабочую копию и продолжить редактирование. Обычная запись в
                    конфликтующий исходник заблокирована.
                  </p>
                  <div className="workspace-comparison">
                    <div>
                      <h3>
                        Рабочая копия · {active.view.edit.document.fileMetadata.encoding}
                        {active.view.edit.document.fileMetadata.bom ? ' · BOM' : ''}
                      </h3>
                      <pre aria-label="Рабочая копия">{active.view.edit.document.text}</pre>
                    </div>
                    {active.view.conflict.kind === 'changed' && active.view.conflict.observed && (
                      <div>
                        <h3>
                          Внешний файл ·{' '}
                          {active.view.conflict.observed.snapshot.fileMetadata.encoding}
                          {active.view.conflict.observed.snapshot.fileMetadata.bom ? ' · BOM' : ''}
                        </h3>
                        <pre aria-label="Внешний файл">
                          {active.view.conflict.observed.snapshot.text}
                        </pre>
                        <button
                          disabled={active.saving || state.ending}
                          onClick={() => {
                            const conflict = active.view.conflict;
                            if (conflict.kind === 'changed' && conflict.observed)
                              void workspace.acceptExternal(active.id, {
                                stateRevision: active.view.edit.stateRevision,
                                storageRevision: conflict.observed.storageRevision,
                              });
                          }}
                        >
                          Загрузить файл вместо рабочей копии
                        </button>
                        <p>
                          Эта команда отбросит показанные несохранённые правки и очистит undo. Если
                          текст или файл изменятся, решение потребуется повторить.
                        </p>
                      </div>
                    )}
                  </div>
                </section>
              )}
              <DocumentStatistics
                id={active.id}
                text={active.view.edit.document.text}
                editor={editor}
              />
            </section>
          )}
        </>
      ) : (
        <section className="workspace-empty">
          <h1>Нет открытых документов</h1>
          <p>Создайте TXT или Markdown либо откройте локальный файл.</p>
          <div className="workspace-empty-actions">
            <button
              disabled={state.opening || state.transitioning || state.ending}
              onClick={() => void workspace.open()}
            >
              {state.opening ? 'Открытие…' : 'Открыть…'}
            </button>
            <button
              disabled={state.transitioning || state.ending}
              onClick={() => void workspace.create('txt')}
            >
              Новый TXT
            </button>
            <button
              disabled={state.transitioning || state.ending}
              onClick={() => void workspace.create('markdown')}
            >
              Новый Markdown
            </button>
          </div>
        </section>
      )}
    </main>
  );
}
