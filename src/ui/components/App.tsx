import { useEffect, useState } from 'react';
import type { Result } from '../../core';
import styles from './App.module.css';
import type {
  DraftRecoveryBrowser,
  HistoryBrowser,
  ReadClipboard,
  WorkspaceApplication,
} from '../../application';
import { Workspace } from './Workspace';
import type { WorkspaceEditor } from '../editors/workspace-editor';

interface Diagnostics {
  getStorageHealth(): Promise<
    Result<{ readonly schemaVersion: number }, { readonly message: string }>
  >;
}

export function App({
  diagnostics,
  workspace,
  editor,
  history,
  recovery,
  readClipboard,
}: {
  readonly diagnostics: Diagnostics;
  readonly workspace: WorkspaceApplication;
  readonly editor: WorkspaceEditor;
  readonly history: HistoryBrowser;
  readonly recovery: DraftRecoveryBrowser;
  readonly readClipboard: ReadClipboard;
}) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void diagnostics
      .getStorageHealth()
      .then((storage) => {
        if (active && !storage.ok) setError(storage.error.message);
      })
      .catch(() => {
        if (active) setError('Не удалось проверить хранилище');
      });
    return () => {
      active = false;
    };
  }, [diagnostics]);

  return (
    <div className={styles.shell}>
      {error && (
        <div className={styles.error} role="alert">
          Хранилище: {error}
        </div>
      )}
      <Workspace
        workspace={workspace}
        editor={editor}
        history={history}
        recovery={recovery}
        readClipboard={readClipboard}
        storageFailed={error !== null}
      />
    </div>
  );
}
