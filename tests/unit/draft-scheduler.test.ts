import { afterEach, expect, it, vi } from 'vitest';
import { createDocumentApplication, createWorkspaceApplication } from '../../src/application';
import { scheduleDrafts } from '../../src/platform/desktop/renderer/draft-scheduler';
import { createMemoryStorage } from '../../src/platform/memory';
import { value } from '../support/storage-contract';

function fixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let sequence = 0;
  const { storage } = createMemoryStorage();
  const docs = createDocumentApplication({
    storage,
    newId: () => String(++sequence),
    now: () => performance.now(),
  });
  const workspace = createWorkspaceApplication(docs, async () => ({ ok: true, value: null }));
  const stop = scheduleDrafts(workspace, docs);
  const append = (id: string, text: string) => {
    const { document, stateRevision } = docs.getSnapshot(id)!.edit;
    const from = document.text.length;
    expect(
      docs.apply(id, {
        documentId: document.id,
        baseStateRevision: stateRevision,
        body: { changes: [{ from, to: from, insert: text }] },
        selectionBefore: { anchor: from, head: from },
        selectionAfter: { anchor: from + text.length, head: from + text.length },
        groupId: null,
      }),
    ).toMatchObject({ ok: true });
  };
  return { docs, workspace, storage, append, stop, advance: vi.advanceTimersByTimeAsync };
}

afterEach(() => vi.useRealTimers());

it('пишет фоновый и активный новые документы по их собственным срокам', async () => {
  const f = fixture();
  await f.workspace.create('txt');
  const first = f.workspace.getSnapshot().activeId!;
  f.append(first, 'TXT');
  await f.advance(400);
  await f.workspace.create('markdown');
  f.append(f.workspace.getSnapshot().activeId!, '# Markdown');
  await f.advance(599);
  expect(value(await f.storage.drafts.list())).toEqual([]);
  await f.advance(1);
  expect(value(await f.storage.drafts.list()).map((d) => d.snapshot.text)).toEqual(['TXT']);
  await f.advance(400);
  expect(value(await f.storage.drafts.list()).map((d) => d.snapshot.text)).toEqual([
    'TXT',
    '# Markdown',
  ]);
  f.stop();
});

it('пишет при непрерывном вводе через 5 с, повторяет после ошибки и очищает после undo', async () => {
  const f = fixture();
  const put = vi.spyOn(f.storage.drafts, 'put').mockResolvedValueOnce({
    ok: false,
    error: { code: 'io-error', message: 'Ошибка', retryable: true },
  });
  await f.workspace.create('txt');
  const id = f.workspace.getSnapshot().activeId!;
  f.append(id, 'A');
  for (let i = 0; i < 6; i++) {
    await f.advance(800);
    f.append(id, 'B');
  }
  expect(put).not.toHaveBeenCalled();
  await f.advance(200);
  expect(put).toHaveBeenCalledTimes(1);
  expect(f.docs.getSnapshot(id)?.draftError?.message).toBe('Ошибка');
  await f.advance(5_000);
  expect(put).toHaveBeenCalledTimes(2);
  expect(f.docs.getSnapshot(id)?.draftError).toBeNull();
  expect(value(await f.storage.drafts.list())[0]?.snapshot.text).toBe('ABBBBBB');
  for (let i = 0; i < 7; i++) expect(f.docs.undo(id).ok).toBe(true);
  await f.advance(1_000);
  expect(value(await f.storage.drafts.list())).toEqual([]);
  f.stop();
});

it('пишет уже просроченный новый снимок сразу после завершения медленной записи', async () => {
  const f = fixture();
  const store = f.storage.drafts;
  const original = store.put;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const put = vi.spyOn(store, 'put').mockImplementationOnce(async (draft) => {
    await gate;
    return original(draft);
  });
  await f.workspace.create('txt');
  const id = f.workspace.getSnapshot().activeId!;
  f.append(id, 'A');
  await f.advance(1_000);
  f.append(id, 'B');
  await f.advance(5_000);
  expect(put).toHaveBeenCalledTimes(1);
  release();
  await f.advance(1);
  expect(put).toHaveBeenCalledTimes(2);
  expect(value(await store.list())[0]?.snapshot.text).toBe('AB');
  f.stop();
});
