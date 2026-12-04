import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, MarkdownPrototype, WorkspaceEditor } from '../../../ui';
import {
  createDocumentApplication,
  createDocumentAssets,
  createWorkspaceApplication,
} from '../../../application';
import { createMemoryStorage } from '../../memory';
import { createRendererStorage } from './local-storage';
import { scheduleDrafts } from './draft-scheduler';
import { installOverwriteDialog } from './overwrite-dialog';

async function copyImageToClipboard(image: { base64: string; mimeType: string }) {
  try {
    const bytes = Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: image.mimeType }));
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('canvas');
      context.drawImage(bitmap, 0, 0);
      const png = await canvas.convertToBlob({ type: 'image/png' });
      return await window.desktop.writeClipboardImage(new Uint8Array(await png.arrayBuffer()));
    } finally {
      bitmap.close();
    }
  } catch {
    return {
      ok: false as const,
      error: { message: 'Не удалось подготовить изображение для буфера обмена' },
    };
  }
}

const root = document.getElementById('root');
if (!root) throw new Error('Не найден корневой элемент интерфейса');

if (new URLSearchParams(location.search).get('prototype') === 'markdown') {
  const application = createDocumentApplication({
    storage: createMemoryStorage().storage,
    newId: () => crypto.randomUUID(),
    now: () => performance.now(),
  });
  createRoot(root).render(<MarkdownPrototype application={application} />);
} else startWorkspace(root);

function startWorkspace(root: HTMLElement): void {
  const storage = createRendererStorage(window.desktop);
  const history = {
    list: (ref: import('../../../core').StorageRef) => storage.history.list(ref, null),
    read: (ref: import('../../../core').StorageRef, id: string) =>
      storage.history.read(ref, id, null),
  };
  const recovery = {
    list: () => window.desktop.listDraftRecovery(),
    read: (id: string) => window.desktop.readDraftRecovery(id),
  };
  const documents = createDocumentApplication({
    storage,
    newId: () => crypto.randomUUID(),
    now: () => performance.now(),
  });
  const editor = new WorkspaceEditor(documents);
  const workspace = createWorkspaceApplication(
    documents,
    () => window.desktop.pickOpen(),
    (id) => editor.flush(id),
    {
      pickSave: (input) => window.desktop.pickSave(input),
      confirmClose: (displayName) => window.desktop.confirmClose(displayName),
    },
    storage.events ?? undefined,
  );
  if (storage.assets)
    editor.setAssets(
      createDocumentAssets(documents, storage.assets),
      async (id) => (await workspace.save(id))?.kind === 'saved',
      (id) => {
        const tab = workspace.getSnapshot().tabs.find((item) => item.id === id);
        const save = tab?.view.save;
        const unresolved =
          (save?.kind === 'unknown' || save?.kind === 'history-pending') &&
          Boolean(save.attempt.request.source);
        return {
          busy: Boolean(tab?.savingAs || unresolved),
          generation: tab?.saveAsGeneration ?? 0,
        };
      },
      copyImageToClipboard,
    );
  editor.setLinkOpener(async (id, url) => {
    const document = documents.getSnapshot(id)?.edit.document;
    if (!document) return;
    const result = await window.desktop.activateLink({ owner: document.location, url });
    if (!result.ok) {
      editor.report(id, result.error.message);
      return;
    }
    if (result.value) {
      await workspace.open(result.value);
      const hash = url.indexOf('#');
      const target = workspace.getSnapshot().activeId;
      if (hash >= 0 && target) editor.jumpToFragment(target, url.slice(hash));
    }
  });
  const synchronize = () => {
    const state = workspace.getSnapshot();
    editor.synchronize(
      state.tabs.map((tab) => tab.id),
      state.activeId,
      state.tabs.filter((tab) => tab.closing).map((tab) => tab.id),
    );
  };
  const stop = workspace.subscribe(synchronize);
  const stopDrafts = scheduleDrafts(workspace, documents);
  synchronize();
  const stopOverwrite = installOverwriteDialog(root, window.desktop);
  let resolvingClose = false;
  const stopClose = window.desktop.onCloseRequested(() => {
    if (resolvingClose) return;
    resolvingClose = true;
    void workspace
      .closeAll()
      .then(async (proceed) => {
        await window.desktop.resolveClose(
          proceed && !editor.hasPending() && workspace.getSnapshot().tabs.length === 0,
        );
      })
      .catch(async () => {
        await window.desktop.resolveClose(false);
      })
      .finally(() => {
        resolvingClose = false;
      });
  });
  const beforeUnload = (event: BeforeUnloadEvent) => {
    const state = workspace.getSnapshot();
    if (
      !editor.hasPending() &&
      !state.ending &&
      !state.tabs.some(
        (tab) =>
          tab.view.isDirty ||
          tab.view.conflict.kind !== 'none' ||
          tab.saving ||
          ['saving', 'unknown', 'history-pending'].includes(tab.view.save.kind),
      )
    )
      return;
    event.preventDefault();
    event.returnValue = '';
    if (state.activeId)
      editor.report(
        state.activeId,
        'Перезагрузка отменена: есть несохранённый ввод или незавершённая запись. Сначала сохраните или закройте вкладки.',
      );
  };
  window.addEventListener('beforeunload', beforeUnload);
  if (import.meta.hot)
    import.meta.hot.dispose(() => {
      window.removeEventListener('beforeunload', beforeUnload);
      stop();
      stopDrafts();
      stopClose();
      stopOverwrite();
      editor.destroy();
      workspace.dispose();
    });
  createRoot(root).render(
    <StrictMode>
      <App
        diagnostics={window.desktop}
        workspace={workspace}
        editor={editor}
        history={history}
        recovery={recovery}
        readClipboard={window.desktop.readClipboard}
      />
    </StrictMode>,
  );
}
