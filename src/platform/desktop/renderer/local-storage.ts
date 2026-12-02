import type { PortError, StorageServices } from '../../../ports';
import type { DesktopApi } from '../shared/contracts';

const unsupported = () => ({
  ok: false as const,
  error: {
    code: 'unsupported',
    message: 'Команда ещё не подключена к файловому интерфейсу',
    retryable: false,
  } satisfies PortError,
});

export function createRendererStorage(api: DesktopApi): StorageServices {
  return {
    id: 'local',
    assets: {
      add: (owner, payload, access) =>
        access === null ? api.addAsset({ owner, payload }) : Promise.resolve(unsupported()),
      resolve: (owner, relativeUrl, access) =>
        access === null ? api.resolveAsset({ owner, relativeUrl }) : Promise.resolve(unsupported()),
    },
    events: { watch: (ref, listener, onError) => api.watchResource(ref, listener, onError) },
    access: null,
    documents: {
      load: (ref, access) =>
        access === null ? api.loadDocument(ref) : Promise.resolve(unsupported()),
      save: (request) => api.saveDocument(request),
      getOperation: (id) => api.getOperation(id),
      reconcile: (id) => api.reconcileOperation(id),
    },
    history: {
      list: (ref, access) =>
        access === null ? api.listHistory(ref) : Promise.resolve(unsupported()),
      read: (ref, versionId, access) =>
        access === null ? api.readHistory(ref, versionId) : Promise.resolve(unsupported()),
    },
    drafts: {
      async put() {
        return unsupported();
      },
      async list() {
        return unsupported();
      },
      async removeThrough(key, through) {
        const result = await api.removeDraft(key, through);
        return result.ok ? { ok: true, value: undefined } : result;
      },
    },
  };
}
