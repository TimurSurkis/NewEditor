import type { StorageRef } from '../core';
import type { AssetPayload, AssetStore } from '../ports';
import type { DocumentApplication } from './contracts';

export { MAX_ASSET_BYTES } from '../ports';

export function createDocumentAssets(documents: DocumentApplication, assets: AssetStore) {
  const owns = (id: string, owner: StorageRef) => {
    const document = documents.getSnapshot(id)?.edit.document;
    return (
      document?.format === 'markdown' &&
      document.location?.storageId === owner.storageId &&
      document.location.resourceId === owner.resourceId
    );
  };
  const denied = () => ({
    ok: false as const,
    error: {
      code: 'permission-denied' as const,
      message: 'Изображение относится к другому месту хранения',
      retryable: false,
    },
  });
  return {
    async add(id: string, owner: StorageRef, image: AssetPayload) {
      return owns(id, owner) ? assets.add(owner, image, null) : denied();
    },
    async resolve(id: string, owner: StorageRef, url: string) {
      return owns(id, owner) ? assets.resolve(owner, url, null) : denied();
    },
  };
}

export type DocumentAssets = ReturnType<typeof createDocumentAssets>;
