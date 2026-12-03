import { useRef, useState, useSyncExternalStore } from 'react';
import {
  LuFilePlus,
  LuFolderOpen,
  LuSave,
  LuSaveAll,
  LuHistory,
  LuPlus,
  LuX,
} from 'react-icons/lu';
import type {
  DraftRecoveryBrowser,
  HistoryBrowser,
  ReadClipboard,
  WorkspaceApplication,
} from '../../application';
import './Workspace.css';
import type { WorkspaceEditor } from '../editors/workspace-editor';
import { SourcePanel } from './SourcePanel';
import { VersionHistory } from './VersionHistory';
import { DraftRecoveryPanel } from './DraftRecoveryPanel';
import { DocumentStatus } from './DocumentStatus';
import { CommandMenu } from './CommandMenu';
import { EditMenu } from './EditMenu';

export function Workspace({
  workspace,
  editor,
  history,
  recovery,
  readClipboard,
  storageFailed,
}: {
  readonly workspace: WorkspaceApplication;
  readonly editor: WorkspaceEditor;
  readonly history: HistoryBrowser;
  readonly recovery: DraftRecoveryBrowser;
  readonly readClipboard: ReadClipboard;
  readonly storageFailed: boolean;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const fileMenu = useRef<HTMLElement>(null);
  const state = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  const showHistory = () => {
    if (!active || historyOpen) return;
    void editor.flush(active.id).then((result) => {
      const current = workspace.getSnapshot();
      if (result.ok && current.activeId === active.id && !current.transitioning && !current.ending)
        setHistoryOpen(true);
    });
  };
  const saveDisabled =
    !active ||
    active.saving ||
    active.closing ||
    state.ending ||
    state.transitioning ||
    ['unknown', 'history-pending'].includes(active.view.save.kind);
  return (
    <main
      className="workspace"
      aria-label="Документы"
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          !active ||
          state.ending ||
          historyOpen ||
          (event.target instanceof Element && event.target.closest('dialog[open]'))
        )
          return;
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
      <nav className="workspace-menu" aria-label="Меню приложения">
        <CommandMenu title="Файл" anchorRef={fileMenu}>
          <button
            disabled={state.transitioning || state.ending}
            onClick={() => void workspace.create('txt')}
          >
            <LuFilePlus aria-hidden="true" focusable="false" /> Новый TXT
          </button>
          <button
            disabled={state.transitioning || state.ending}
            onClick={() => void workspace.create('markdown')}
          >
            <LuFilePlus aria-hidden="true" focusable="false" /> Новый Markdown
          </button>
          <button
            disabled={state.opening || state.transitioning || state.ending}
            onClick={() => void workspace.open()}
          >
            <LuFolderOpen aria-hidden="true" focusable="false" /> Открыть…
          </button>
          <button disabled={saveDisabled} onClick={() => active && void workspace.save(active.id)}>
            <LuSave aria-hidden="true" focusable="false" /> Сохранить
          </button>
          <button
            disabled={saveDisabled}
            onClick={() => active && void workspace.save(active.id, true)}
          >
            <LuSaveAll aria-hidden="true" focusable="false" /> Сохранить как…
          </button>
          <button
            disabled={
              !active || active.closing || active.saving || state.transitioning || state.ending
            }
            onClick={() => active && void workspace.close(active.id)}
          >
            Закрыть вкладку
          </button>
          <button disabled={!active || state.transitioning || state.ending} onClick={showHistory}>
            <LuHistory aria-hidden="true" focusable="false" /> История версий…
          </button>
          <button disabled={state.ending} onClick={() => setRecoveryOpen(true)}>
            Восстановление черновиков…
          </button>
          <button disabled={state.ending} onClick={() => void workspace.refreshExternal()}>
            Проверить изменения на диске
          </button>
        </CommandMenu>
        <EditMenu
          id={active?.id ?? null}
          editor={editor}
          disabled={state.transitioning || state.ending}
          readClipboard={readClipboard}
        />
        <CommandMenu title="Вид">
          <button
            disabled={
              !active ||
              active.view.edit.document.format !== 'markdown' ||
              state.transitioning ||
              state.ending
            }
            onClick={() => active && void editor.switchMode(active.id, 'source')}
          >
            Исходник
          </button>
          <button
            disabled={
              !active ||
              active.view.edit.document.format !== 'markdown' ||
              state.transitioning ||
              state.ending
            }
            onClick={() => active && void editor.switchMode(active.id, 'visual')}
          >
            Визуальный
          </button>
        </CommandMenu>
      </nav>
      {state.transitioning && (
        <p role="status" className="workspace-notice">
          Ожидание подтверждения ввода…
        </p>
      )}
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
                    <LuX aria-hidden="true" focusable="false" />
                  </button>
                </div>
              ))}
            </div>
            <div className="workspace-add-tab">
              <CommandMenu
                title={<LuPlus aria-hidden="true" focusable="false" />}
                label="Новый документ"
              >
                <button
                  disabled={state.transitioning || state.ending}
                  onClick={() => void workspace.create('txt')}
                >
                  <LuFilePlus aria-hidden="true" focusable="false" /> Новый TXT
                </button>
                <button
                  disabled={state.transitioning || state.ending}
                  onClick={() => void workspace.create('markdown')}
                >
                  <LuFilePlus aria-hidden="true" focusable="false" /> Новый Markdown
                </button>
              </CommandMenu>
            </div>
          </div>
          {active && (
            <section
              role="tabpanel"
              id={`panel-${active.id}`}
              aria-labelledby={`tab-${active.id}`}
              className="workspace-panel"
            >
              {active.view.draftError && (
                <p className="workspace-notice" role="alert">
                  Авточерновик: {active.view.draftError.message}
                </p>
              )}
              {['unknown', 'history-pending'].includes(active.view.save.kind) && (
                <div className="workspace-notice">
                  <button
                    disabled={active.saving || state.ending}
                    onClick={() => void workspace.reconcile(active.id)}
                  >
                    Проверить сохранение
                  </button>
                </div>
              )}
              <SourcePanel key={active.id} id={active.id} editor={editor} />
              {historyOpen && (
                <VersionHistory
                  key={`${active.id}:${JSON.stringify(active.view.edit.document.location)}`}
                  tab={active}
                  workspace={workspace}
                  editor={editor}
                  history={history}
                  close={() => {
                    setHistoryOpen(false);
                    requestAnimationFrame(() => fileMenu.current?.focus());
                  }}
                />
              )}
              {active.externalError && (
                <p className="workspace-notice" role="alert">
                  Проверка файла: {active.externalError}
                </p>
              )}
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
              <DocumentStatus
                key={`status:${active.id}`}
                tab={active}
                editor={editor}
                disabled={active.closing || state.ending}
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
              <LuFolderOpen aria-hidden="true" focusable="false" />{' '}
              {state.opening ? 'Открытие…' : 'Открыть файл…'}
            </button>
            <CommandMenu title="Новый документ">
              <button
                disabled={state.transitioning || state.ending}
                onClick={() => void workspace.create('txt')}
              >
                <LuFilePlus aria-hidden="true" focusable="false" /> Новый TXT
              </button>
              <button
                disabled={state.transitioning || state.ending}
                onClick={() => void workspace.create('markdown')}
              >
                <LuFilePlus aria-hidden="true" focusable="false" /> Новый Markdown
              </button>
            </CommandMenu>
          </div>
        </section>
      )}
      <DraftRecoveryPanel
        recovery={recovery}
        workspace={workspace}
        disabled={state.opening || state.transitioning || state.ending}
        open={recoveryOpen}
        setOpen={setRecoveryOpen}
        returnFocus={() => fileMenu.current?.focus()}
        storageFailed={storageFailed}
      />
    </main>
  );
}
