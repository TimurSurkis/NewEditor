import { useEffect, useRef, useState } from 'react';
import type { HistoryBrowser, WorkspaceApplication, WorkspaceTab } from '../../application';
import type { DocumentSnapshot } from '../../core';
import type { WorkspaceEditor } from '../editors/workspace-editor';

export function VersionHistory({
  tab,
  workspace,
  editor,
  history,
  close,
}: {
  readonly tab: WorkspaceTab;
  readonly workspace: WorkspaceApplication;
  readonly editor: WorkspaceEditor;
  readonly history: HistoryBrowser;
  readonly close: () => void;
}) {
  const [versions, setVersions] = useState<
    readonly { readonly id: string; readonly savedAt: number }[]
  >([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<DocumentSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const sequence = useRef(0);
  const choice = useRef<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const location = tab.view.edit.document.location;
  const resourceKey = JSON.stringify(location);
  const closeDialog = () => {
    sequence.current++;
    choice.current = null;
    close();
  };

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    let active = true;
    sequence.current++;
    choice.current = null;
    setSelected(null);
    setSnapshot(null);
    setVersions([]);
    setError(null);
    if (!location) {
      setLoading(false);
      return () => {
        active = false;
        sequence.current++;
      };
    }
    setLoading(true);
    void history.list(location).then((result) => {
      if (!active) return;
      setLoading(false);
      if (result.ok) setVersions(result.value);
      else setError(result.error.message);
    });
    return () => {
      active = false;
      sequence.current++;
    };
  }, [history, resourceKey, tab.view.storageRevision, refresh]);

  const choose = (id: string) => {
    if (!location) return;
    const request = ++sequence.current;
    choice.current = id;
    setSelected(id);
    setSnapshot(null);
    setError(null);
    setLoading(true);
    void history.read(location, id).then((result) => {
      if (sequence.current !== request) return;
      setLoading(false);
      if (result.ok) setSnapshot(result.value);
      else setError(result.error.message);
    });
  };
  const stillCurrent = (id: string, version: string, request: number) => {
    const state = workspace.getSnapshot();
    const current = state.tabs.find((item) => item.id === id);
    return (
      state.activeId === id &&
      !state.ending &&
      !state.transitioning &&
      !current?.closing &&
      !current?.savingAs &&
      JSON.stringify(current?.view.edit.document.location) === resourceKey &&
      choice.current === version &&
      sequence.current === request
    );
  };

  return (
    <dialog
      ref={dialog}
      aria-label="История версий"
      className="workspace-history"
      onCancel={(event) => {
        event.preventDefault();
        closeDialog();
      }}
    >
      <h2>История версий</h2>
      <button onClick={closeDialog} autoFocus>
        Закрыть историю
      </button>
      {!location ? (
        <p>История появится после сохранения документа.</p>
      ) : (
        <>
          <button onClick={() => setRefresh((value) => value + 1)}>Обновить список</button>
          {loading && <p role="status">Загрузка истории…</p>}
          {error && <p role="alert">История: {error}</p>}
          {!loading && !error && versions.length === 0 && <p>Сохранённых версий нет.</p>}
          <div className="workspace-history-layout">
            <ul aria-label="Сохранённые версии">
              {versions.map((version) => (
                <li key={version.id}>
                  <button aria-pressed={selected === version.id} onClick={() => choose(version.id)}>
                    {new Date(version.savedAt).toLocaleString()} · {version.id}
                  </button>
                </li>
              ))}
            </ul>
            {snapshot && selected && (
              <div className="workspace-history-selected">
                <div className="workspace-comparison">
                  <div>
                    <h3>
                      Рабочий документ · {tab.view.edit.document.fileMetadata.encoding}
                      {tab.view.edit.document.fileMetadata.bom ? ' · BOM' : ''}
                    </h3>
                    <pre aria-label="Текущий документ">{tab.view.edit.document.text}</pre>
                  </div>
                  <div>
                    <h3>
                      Сохранённая версия · {snapshot.fileMetadata.encoding}
                      {snapshot.fileMetadata.bom ? ' · BOM' : ''}
                    </h3>
                    <pre aria-label="Сохранённая версия">{snapshot.text}</pre>
                  </div>
                </div>
                <button
                  disabled={tab.closing || tab.savingAs}
                  onClick={() => {
                    const request = sequence.current;
                    const version = selected;
                    const generation = tab.saveAsGeneration;
                    void editor.restoreSnapshot(
                      tab.id,
                      snapshot,
                      tab.view.edit.stateRevision,
                      () =>
                        stillCurrent(tab.id, version, request) &&
                        workspace.getSnapshot().tabs.find((item) => item.id === tab.id)
                          ?.saveAsGeneration === generation,
                    );
                  }}
                >
                  Восстановить версию
                </button>
                <p>Версия заменит рабочий текст и кодировку; файл не изменится до сохранения.</p>
              </div>
            )}
          </div>
        </>
      )}
    </dialog>
  );
}
