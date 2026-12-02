import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createFileIpc } from '../../src/platform/desktop/main/file-ipc';
import type { FileDialogs } from '../../src/platform/desktop/main/file-ipc';
import { openServiceDatabase } from '../../src/platform/desktop/main/database';
import { createLocalServices } from '../../src/platform/desktop/main/persistence/local-services';
import type { LocalOptions } from '../../src/platform/desktop/main/persistence/local-services';
import { createFileReader } from '../../src/platform/desktop/main/persistence/file-reader';
import { createFileWriter } from '../../src/platform/desktop/main/persistence/file-writer';
import { addLocalAsset } from '../../src/platform/desktop/main/persistence/local-assets';
import { value } from '../support/storage-contract';
import { ManualSignals } from '../helpers/watch-signals';
import type { ResourceNotification } from '../../src/platform/desktop/shared/contracts';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture(t: TestContext, options: LocalOptions = {}) {
  assert.ok(process.versions.electron);
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'neweditor-file-ipc-'))),
    path = join(folder, 'Документ.txt');
  await writeFile(path, 'A😀\r\nБ\rlast\n');
  const database = openServiceDatabase(join(folder, 'service.sqlite')),
    services = createLocalServices(database, options),
    client = services.createClient({});
  t.after(async () => {
    services.close();
    database.close();
    await rm(folder, { recursive: true, force: true });
  });
  const count = () =>
    (
      database.connection.prepare('SELECT COUNT(*) AS n FROM local_resources').get() as {
        n: number;
      }
    ).n;
  return { folder, path, database, services, client, count };
}
test('file IPC: отмена/неверный input не создают ресурс и не вызывают диалог', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const ipc = createFileIpc(f.client, async () => {
    calls++;
    return null;
  });
  assert.equal((await ipc.pickOpen({ path: f.path })).ok, false);
  assert.equal(calls, 0);
  assert.deepEqual(await ipc.pickOpen(null), { ok: true, value: null });
  assert.equal(f.count(), 0);
});

test('history IPC: точный снимок, строгий DTO и изоляция владельца', async (t) => {
  const f = await fixture(t);
  const ref = value(await f.client.registerPath(f.path, 'open'));
  const ipc = createFileIpc(f.client, async () => null);
  const foreign = createFileIpc(f.services.createClient({}), async () => null);
  value(await ipc.loadDocument({ ref }));
  const versions = value(await ipc.listHistory({ ref }));
  assert.equal(versions.length, 1);
  const versionId = versions[0]!.id;
  assert.equal(value(await ipc.readHistory({ ref, versionId })).text, 'A😀\r\nБ\rlast\n');
  assert.equal((await foreign.listHistory({ ref })).ok, false);
  assert.equal((await foreign.readHistory({ ref, versionId })).ok, false);
  assert.equal((await ipc.listHistory({ ref, path: f.path })).ok, false);
  assert.equal((await ipc.readHistory({ ref, versionId: '' })).ok, false);
  assert.equal((await ipc.readHistory({ ref, versionId: 'missing' })).ok, false);
  assert.equal(await readFile(f.path, 'utf8'), 'A😀\r\nБ\rlast\n');
  ipc.close();
  assert.equal((await ipc.listHistory({ ref })).ok, false);
});

test('draft IPC: поздние put не перезаписывают новые ревизии и не обходят очистку', async (t) => {
  const f = await fixture(t);
  const ipc = createFileIpc(f.client, async () => null);
  const foreign = createFileIpc(f.services.createClient({}), async () => null);
  const baseline = { text: '', fileMetadata: { encoding: 'utf-8' as const, bom: false } };
  const old = {
    key: { documentId: 'document', sessionId: 'session' },
    format: 'markdown',
    location: null,
    snapshot: { ...baseline, text: '# Старый' },
    baseline,
    baseStorageRevision: null,
    stateRevision: 1,
  };
  const newer = { ...old, snapshot: { ...baseline, text: '# Новый\r\n' }, stateRevision: 2 };
  assert.equal((await ipc.putDraft({ ...old, path: f.path })).ok, false);
  assert.equal(value(await ipc.putDraft(newer)).accepted, true);
  assert.equal(value(await ipc.putDraft(old)).accepted, false);
  assert.equal((await foreign.putDraft({ ...newer, stateRevision: 3 })).ok, false);
  value(await ipc.removeDraft({ key: old.key, through: 1 }));
  assert.deepEqual(value(await f.client.drafts.list()), [newer]);
  value(await ipc.removeDraft({ key: old.key, through: 2 }));
  assert.equal(value(await ipc.putDraft(newer)).accepted, false);
  assert.deepEqual(value(await f.client.drafts.list()), []);
});

test('draft recovery IPC: выбор привязан к окну и прочитанной ревизии', async (t) => {
  const f = await fixture(t);
  const ref = value(await f.client.registerPath(f.path, 'open'));
  const loaded = value(await f.client.documents.load(ref, null));
  const draft = {
    key: { documentId: loaded.documentId, sessionId: 'old-session' },
    format: loaded.format,
    location: ref,
    snapshot: { ...loaded.snapshot, text: 'Черновик' },
    baseline: loaded.snapshot,
    baseStorageRevision: loaded.storageRevision,
    stateRevision: 1,
  };
  value(await f.client.drafts.put(draft));
  const viewer = createFileIpc(f.services.createClient({}), async () => null);
  assert.deepEqual(value(await viewer.listDraftRecovery(null)), []);
  f.client.close();

  const [choice] = value(await viewer.listDraftRecovery(null));
  assert.ok(choice);
  assert.deepEqual(Object.keys(choice).sort(), ['displayName', 'id']);
  const otherClient = f.services.createClient({});
  const other = createFileIpc(otherClient, async () => null);
  assert.equal((await other.readDraftRecovery({ id: choice.id })).ok, false);
  const [otherChoice] = value(await other.listDraftRecovery(null));
  assert.ok(otherChoice);
  assert.equal((await other.readDraftRecovery({ id: otherChoice.id, ref })).ok, false);
  assert.deepEqual(value(await other.readDraftRecovery({ id: otherChoice.id })).file, {
    ok: true,
    value: loaded,
  });
  assert.equal((await viewer.readDraftRecovery({ id: choice.id })).ok, false);
  value(await otherClient.drafts.put({ ...draft, stateRevision: 2 }));
  other.close();
  assert.equal((await viewer.readDraftRecovery({ id: choice.id })).ok, false);
  const [latest] = value(await viewer.listDraftRecovery(null));
  assert.ok(latest);
  assert.notEqual(latest.id, choice.id);
  assert.equal(value(await viewer.readDraftRecovery({ id: latest.id })).draft.stateRevision, 2);
});

test('asset IPC: проверенные байты, относительный адрес, уникальная запись и изоляция owner', async (t) => {
  const f = await fixture(t);
  const document = join(f.folder, 'Док # %.md');
  await writeFile(document, 'Текст');
  const owner = value(await f.client.registerPath(document, 'open'));
  const ipc = createFileIpc(f.client, async () => null);
  const foreign = createFileIpc(f.services.createClient({}), async () => null);
  const base64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=';
  const payload = { fileName: '../../arbitrary.svg', mimeType: 'image/png', base64 };
  assert.equal((await foreign.addAsset({ owner, payload })).ok, false);
  assert.equal((await ipc.addAsset({ owner, payload, path: 'image.png' })).ok, false);
  assert.equal((await ipc.addAsset({ owner: null, payload })).ok, false);
  assert.equal(
    (await ipc.addAsset({ owner, payload: { ...payload, mimeType: 'image/jpeg' } })).ok,
    false,
  );
  assert.equal(
    (await ipc.addAsset({ owner, payload: { ...payload, base64: base64 + '=' } })).ok,
    false,
  );
  assert.equal(existsSync(document + '.assets'), false);

  const first = value(await ipc.addAsset({ owner, payload }));
  const second = value(await ipc.addAsset({ owner, payload }));
  assert.match(first.relativeUrl, /^%D0.*%20%23%20%25\.md\.assets\/image-[0-9a-f-]+\.png$/);
  assert.notEqual(first.relativeUrl, second.relativeUrl);
  const files = await readdir(document + '.assets');
  assert.equal(files.length, 2);
  assert.ok(files.every((file) => file.endsWith('.png')));
  const preview = value(
    await ipc.resolveAsset({ owner, relativeUrl: first.relativeUrl + '#preview' }),
  );
  assert.deepEqual(preview, {
    fileName: first.relativeUrl.split('/').at(-1),
    mimeType: 'image/png',
    base64,
  });
  assert.equal(await readFile(document, 'utf8'), 'Текст');
  assert.equal((await foreign.resolveAsset({ owner, relativeUrl: first.relativeUrl })).ok, false);
  const txt = value(await f.client.registerPath(f.path, 'open'));
  assert.equal((await ipc.resolveAsset({ owner: txt, relativeUrl: first.relativeUrl })).ok, false);
  const pending = ipc.resolveAsset({ owner, relativeUrl: first.relativeUrl });
  ipc.close();
  assert.equal((await pending).ok, false);
});

test('asset IPC: resolver ограничен деревом Markdown и проверяет формат и габариты', async (t) => {
  const f = await fixture(t);
  const folder = join(f.folder, 'library');
  await mkdir(folder);
  const document = join(folder, 'test.md');
  await writeFile(document, '');
  const owner = value(await f.client.registerPath(document, 'open'));
  const ipc = createFileIpc(f.client, async () => null);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=',
    'base64',
  );
  await writeFile(join(f.folder, 'outside.png'), png);
  const pictures = join(folder, 'pictures');
  await mkdir(pictures);
  await mkdir(join(folder, '%2e%2e'));
  await writeFile(join(folder, '%2e%2e', 'local.png'), png);
  await writeFile(join(pictures, 'view #.png'), png);
  await writeFile(join(pictures, 'svg.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(join(pictures, 'html.png'), '<html>image</html>');
  await writeFile(join(pictures, 'oversize.png'), png);
  await truncate(join(pictures, 'oversize.png'), 20 * 1024 * 1024 + 1);
  png.writeUInt32BE(8193, 16);
  await writeFile(join(pictures, 'wide.png'), png);
  png.writeUInt32BE(8192, 16);
  png.writeUInt32BE(8192, 20);
  await writeFile(join(pictures, 'area.png'), png);
  if (process.platform !== 'win32') {
    await symlink(f.folder, join(folder, 'outside-dir'));
    await symlink(join(f.folder, 'outside.png'), join(folder, 'outside-image.png'));
    await symlink(pictures, document + '.assets');
  } else await writeFile(document + '.assets', 'not a directory');

  for (const relativeUrl of [
    '../outside.png',
    '..\\outside.png',
    '%2e%2e/outside.png',
    '..%5coutside.png',
    'pictures%2fview%20%23.png',
    'outside-dir/outside.png',
    'outside-image.png',
    'https://remote.test/pixel.png',
    'file:///image.png',
    '//remote.test/pixel.png',
    'C:\\view.png',
    '/view.png',
    'pictures/view%20%23.png?query',
    'pictures/a%00.png',
    'pictures/svg.png',
    'pictures/html.png',
    'pictures/oversize.png',
    'pictures/wide.png',
    'pictures/area.png',
  ]) {
    assert.equal((await ipc.resolveAsset({ owner, relativeUrl })).ok, false, relativeUrl);
  }
  for (const relativeUrl of [
    'pictures\\view%20%23.png',
    './pictures/view%20%23.png',
    '%252e%252e/local.png',
  ])
    assert.equal(value(await ipc.resolveAsset({ owner, relativeUrl })).mimeType, 'image/png');
  const base64 = (await readFile(join(f.folder, 'outside.png'))).toString('base64');
  assert.equal(
    (await ipc.addAsset({ owner, payload: { fileName: 'a.png', base64, mimeType: '' } })).ok,
    false,
  );
  assert.ok(
    (await readdir(pictures)).every((name) => !name.startsWith('image-') && !name.endsWith('.tmp')),
  );
});

test('asset rollback: отзыв owner после записи временного файла не публикует и не оставляет его', async (t) => {
  const f = await fixture(t);
  const document = join(f.folder, 'test.md');
  await writeFile(document, 'Без правок');
  const base64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=';
  let checks = 0;
  const result = await addLocalAsset(
    document,
    { fileName: 'a.png', base64, mimeType: 'image/png' },
    () => ++checks < 3,
  );
  assert.equal(checks, 3);
  assert.equal(result.ok, false);
  assert.deepEqual(await readdir(document + '.assets'), []);
  assert.equal(await readFile(document, 'utf8'), 'Без правок');
});

test('link IPC: точные DTO/owner, подтверждение http, фактический выбор локального файла', async (t) => {
  const f = await fixture(t),
    owner = value(await f.client.registerPath(f.path, 'open'));
  const calls: string[] = [];
  let approved = false;
  const ipc = createFileIpc(f.client, async () => null, undefined, undefined, {
    async confirmExternal(url) {
      calls.push('confirm:' + url);
      return approved;
    },
    async openExternal(url) {
      calls.push('open:' + url);
    },
    async pickLinked(path) {
      calls.push('pick:' + path);
      return [f.path];
    },
  });
  for (const url of [
    'javascript:x',
    'data:text/html,x',
    'file:///x',
    '//host/x',
    'https://user:pass@host/',
    'https://host/\n',
    'C:\\file.md',
    '\\\\host\\share\\file.md',
    'JaVaScRiPt:alert%281%29',
    'https://host/\t',
  ])
    assert.equal((await ipc.activateLink({ owner, url })).ok, false);
  assert.equal(
    (await ipc.activateLink({ owner, url: 'https://example.test/', extra: true })).ok,
    false,
  );
  const other = f.services.createClient({});
  const foreign = createFileIpc(other, async () => null, undefined, undefined, {
    async confirmExternal() {
      throw Error('must not confirm');
    },
    async openExternal() {
      throw Error('must not open');
    },
    async pickLinked() {
      throw Error('must not pick');
    },
  });
  assert.equal((await foreign.activateLink({ owner, url: 'https://example.test/' })).ok, false);
  assert.deepEqual(await ipc.activateLink({ owner, url: 'HTTPS://EXAMPLE.TEST' }), {
    ok: true,
    value: null,
  });
  assert.deepEqual(calls, ['confirm:https://example.test/']);
  approved = true;
  value(await ipc.activateLink({ owner, url: 'https://example.test/' }));
  assert.equal(calls.at(-1), 'open:https://example.test/');
  const picked = value(await ipc.activateLink({ owner, url: 'other.md#heading' }));
  assert.equal(picked?.documents[0]?.displayName, 'Документ.txt');
  assert.equal(calls.at(-1), 'pick:' + join(f.folder, 'other.md'));
  assert.equal(f.count(), 1);
  ipc.close();
  assert.equal((await ipc.activateLink({ owner, url: 'https://example.test/' })).ok, false);
});

test('link IPC: отзыв клиента во время подтверждения не вызывает shell', async (t) => {
  const f = await fixture(t),
    pending = gate();
  let shellCalls = 0;
  const ipc = createFileIpc(f.client, async () => null, undefined, undefined, {
    async confirmExternal() {
      await pending.promise;
      return true;
    },
    async openExternal() {
      shellCalls++;
    },
    async pickLinked() {
      return null;
    },
  });
  const request = ipc.activateLink({ owner: null, url: 'https://example.test/' });
  ipc.close();
  pending.resolve();
  assert.equal((await request).ok, false);
  assert.equal(shellCalls, 0);
});

const saveInput = (target: import('../../src/ports').SaveTarget, text = 'saved') => ({
  operationId: 'save',
  documentId: 'document',
  format: 'txt' as const,
  target,
  snapshot: { text, fileMetadata: { encoding: 'utf-8' as const, bom: false } },
  access: null,
});
const pickInput = { suggestedName: 'new.txt', format: 'txt' as const, current: null };
const saveDialogs = (path: string | null): FileDialogs => ({
  async pickSave() {
    return path;
  },
  async confirmOverwrite() {
    return true;
  },
  async confirmClose() {
    return 'cancel';
  },
});

const transferPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=',
  'base64',
);

async function transferFixture(t: TestContext, options?: LocalOptions) {
  const f = await fixture(t, options);
  const from = join(f.folder, 'source');
  const to = join(f.folder, 'target');
  await mkdir(join(from, 'nested'), { recursive: true });
  await mkdir(to);
  const path = join(from, 'source.md');
  const target = join(to, 'copy.md');
  const text = '![a](nested/a.png) ![b][id] [shared][id]\r\n\r\n[id]: <nested/b%20c.png> "title"';
  await writeFile(path, 'old');
  await writeFile(join(from, 'nested', 'a.png'), transferPng);
  await writeFile(join(from, 'nested', 'b c.png'), transferPng);
  const ipc = createFileIpc(f.client, async () => [path], saveDialogs(target));
  const source = value(await ipc.pickOpen(null))!.documents[0]!.ref;
  const loaded = value(await ipc.loadDocument({ ref: source }));
  const pick = async (operationId: string) => {
    const selection = value(
      await ipc.pickSave({ suggestedName: 'copy.md', format: 'markdown', current: source }),
    )!;
    return {
      ...saveInput(selection.target, text),
      operationId,
      source,
      documentId: loaded.documentId,
      format: 'markdown' as const,
    };
  };
  return { ...f, from, to, path, target, ipc, pick, text, source };
}

test('Markdown Save As: подтверждённый выбор, точное копирование и повтор того же запроса', async (t) => {
  const f = await transferFixture(t);
  const input = await f.pick('image-transfer');
  const { selectionId, ...target } = input.target;
  assert.ok(selectionId);
  assert.equal((await f.ipc.saveDocument({ ...input, target })).kind, 'not-written');
  assert.equal(
    (await f.ipc.saveDocument({ ...saveInput(input.target, f.text), format: 'markdown' })).kind,
    'not-written',
  );
  const foreign = createFileIpc(f.services.createClient({}), async () => null);
  assert.equal((await foreign.saveDocument(input)).kind, 'not-written');
  const outcome = await f.ipc.saveDocument(input);
  assert.equal(outcome.kind, 'saved', JSON.stringify(outcome));
  assert.equal(await readFile(f.target, 'utf8'), f.text);
  assert.equal(await readFile(f.path, 'utf8'), 'old');
  for (const name of ['a.png', 'b c.png'])
    assert.deepEqual(await readFile(join(f.to, 'nested', name)), transferPng);
  await rm(join(f.from, 'nested'), { recursive: true });
  await f.pick('later-selection');
  assert.deepEqual(await f.ipc.saveDocument(input), outcome);
  assert.equal(
    (await f.ipc.saveDocument({ ...input, operationId: 'stolen-selection' })).kind,
    'not-written',
  );
  const journal = f.database.connection.prepare(
    'SELECT request_json FROM save_operations WHERE operation_id = ?',
  );
  assert.doesNotMatch(JSON.stringify(journal.get(input.operationId)), /selectionId/);
});

test('Markdown Save As: отказ при занятом пути или ссылке не публикует подготовленные файлы', async (t) => {
  const f = await transferFixture(t);
  await mkdir(join(f.to, 'nested'));
  const occupied = join(f.to, 'nested', 'b c.png');
  const otherBytes = Buffer.concat([transferPng, Buffer.from('different')]);
  await writeFile(occupied, otherBytes);
  await writeFile(f.target, 'protected');
  const blocked = await f.ipc.saveDocument(await f.pick('collision'));
  assert.equal(blocked.kind, 'not-written', JSON.stringify(blocked));
  if (blocked.kind === 'not-written') assert.match(blocked.error.message, /b%20c.png/);
  assert.equal(await readFile(f.target, 'utf8'), 'protected');
  assert.deepEqual(await readdir(join(f.to, 'nested')), ['b c.png']);
  assert.deepEqual(await readFile(occupied), otherBytes);
  if (process.platform !== 'win32') {
    await rm(occupied);
    await symlink(join(f.from, 'nested', 'b c.png'), occupied);
    const refused = await f.ipc.saveDocument(await f.pick('symlink'));
    assert.equal(refused.kind, 'not-written', JSON.stringify(refused));
    assert.deepEqual(await readdir(join(f.to, 'nested')), ['b c.png']);
  }
});

test('Markdown Save As: частичная публикация, повтор и восстановление подтверждённой записи', async (t) => {
  let fail = true;
  const io = createFileWriter();
  const f = await transferFixture(t, {
    fileIO: {
      ...io,
      async syncDirectory(path) {
        if (fail && path.endsWith('.neweditor-sync')) throw new Error('injected sync failure');
        await io.syncDirectory(path);
      },
    },
  });
  const input = await f.pick('partial-image-transfer');
  const outcome = await f.ipc.saveDocument(input);
  assert.equal(outcome.kind, 'not-written', JSON.stringify(outcome));
  await assert.rejects(readFile(f.target), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(f.to, 'nested')), ['a.png', 'b c.png']);
  assert.deepEqual(await f.ipc.saveDocument(input), outcome);
  fail = false;
  f.database.connection.exec(
    "CREATE TRIGGER fail_transfer_history BEFORE INSERT ON saved_versions WHEN NEW.origin = 'save' BEGIN SELECT RAISE(ABORT, 'test'); END;",
  );
  const retry = await f.pick('retry-image-transfer');
  assert.equal((await f.ipc.saveDocument(retry)).kind, 'history-pending');
  assert.equal(await readFile(f.target, 'utf8'), f.text);
  await rm(join(f.from, 'nested'), { recursive: true });
  f.database.connection.exec('DROP TRIGGER fail_transfer_history');
  assert.equal((await f.ipc.reconcileOperation({ operationId: retry.operationId })).kind, 'saved');
});

test('Markdown Save As: новая ревизия цели после копирования возвращает конфликт', async (t) => {
  const io = createFileWriter();
  let changedPath: string | null = null;
  const f = await transferFixture(t, {
    fileIO: {
      ...io,
      async syncDirectory(path) {
        await io.syncDirectory(path);
        if (changedPath && path.endsWith('.neweditor-sync')) {
          await writeFile(changedPath, 'external', { flag: 'wx' });
          changedPath = null;
        }
      },
    },
  });
  const input = await f.pick('late-external');
  changedPath = f.target;
  const result = await f.ipc.saveDocument(input);
  assert.equal(result.kind, 'conflict', JSON.stringify(result));
  assert.equal(await readFile(f.target, 'utf8'), 'external');
  assert.equal(await readFile(f.path, 'utf8'), 'old');
  assert.deepEqual(await readFile(join(f.to, 'nested', 'a.png')), transferPng);
  assert.deepEqual(await f.ipc.saveDocument(input), result);
  assert.equal(value(await f.client.history.list(input.target.ref, null)).length, 0);
});

test('Markdown Save As: подмена каталога после публикации вложений не записывает Markdown', async (t) => {
  const io = createFileWriter();
  let destination: string | null = null;
  const f = await transferFixture(t, {
    fileIO: {
      ...io,
      async syncDirectory(path) {
        await io.syncDirectory(path);
        if (destination && (await realpath(dirname(path))) === destination) {
          await rename(destination, `${destination}-moved`);
          await mkdir(destination);
          destination = null;
        }
      },
    },
  });
  destination = join(f.to, 'nested');
  const input = await f.pick('changed-directory');
  const result = await f.ipc.saveDocument(input);
  assert.equal(result.kind, 'not-written', JSON.stringify(result));
  await assert.rejects(readFile(f.target), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(f.to, 'nested')), []);
  assert.deepEqual(await readFile(join(f.to, 'nested-moved', 'a.png')), transferPng);
});

test('Markdown Save As: удалённый исходник не мешает переносу доступных изображений', async (t) => {
  const f = await transferFixture(t);
  await rm(f.path);
  const outcome = await f.ipc.saveDocument(await f.pick('deleted-source'));
  assert.equal(outcome.kind, 'saved', JSON.stringify(outcome));
  assert.equal(await readFile(f.target, 'utf8'), f.text);
  assert.deepEqual(await readFile(join(f.to, 'nested', 'a.png')), transferPng);
  await assert.rejects(readFile(f.path), { code: 'ENOENT' });
});

test('watch IPC: полномочия/DTO/чужая отписка и дубликат проверяются без наблюдения чужого файла', async (t) => {
  const signals = new ManualSignals(),
    f = await fixture(t, { signals });
  const ipc = createFileIpc(
      f.client,
      async () => [f.path],
      undefined,
      () => {},
    ),
    ref = value(await ipc.pickOpen(null))!.documents[0]!.ref,
    id = randomUUID();
  const foreign = createFileIpc(
    f.services.createClient({}),
    async () => null,
    undefined,
    () => {},
  );
  assert.equal((await foreign.watchResource({ ref, subscriptionId: randomUUID() })).ok, false);
  assert.equal((await ipc.watchResource({ ref, subscriptionId: id, path: f.path })).ok, false);
  assert.equal((await ipc.watchResource({ ref, subscriptionId: 'bad' })).ok, false);
  assert.equal(signals.starts, 0);
  value(await ipc.watchResource({ ref, subscriptionId: id }));
  value(await ipc.refreshResources(null));
  assert.equal((await ipc.watchResource({ ref, subscriptionId: id })).ok, false);
  assert.equal((await foreign.unwatchResource({ subscriptionId: id })).ok, false);
  assert.equal((await ipc.refreshResources({})).ok, false);
  value(await ipc.unwatchResource({ subscriptionId: id }));
  assert.equal(signals.watchers.size, 0);
  assert.equal(signals.polls.size, 0);
});

test('watch IPC: immediate unwatch и close до ответа не оставляют watcher или событие', async (t) => {
  const signals = new ManualSignals(),
    f = await fixture(t, { signals }),
    delivered: ResourceNotification[] = [];
  const ipc = createFileIpc(
      f.client,
      async () => [f.path],
      undefined,
      (event) => delivered.push(event),
    ),
    ref = value(await ipc.pickOpen(null))!.documents[0]!.ref;
  const subscriptionId = randomUUID(),
    watching = ipc.watchResource({ ref, subscriptionId });
  value(await ipc.unwatchResource({ subscriptionId }));
  assert.equal((await watching).ok, false);
  const second = ipc.watchResource({ ref, subscriptionId: randomUUID() });
  ipc.close();
  assert.equal((await second).ok, false);
  assert.equal(signals.starts, 0);
  assert.deepEqual(delivered, []);
});

test('watch IPC: changed/deleted с ID, подавление собственного save и прекращение после unwatch', async (t) => {
  const signals = new ManualSignals(),
    f = await fixture(t, { signals }),
    delivered: ResourceNotification[] = [];
  const ipc = createFileIpc(
      f.client,
      async () => [f.path],
      undefined,
      (event) => delivered.push(event),
    ),
    ref = value(await ipc.pickOpen(null))!.documents[0]!.ref;
  const loaded = value(await ipc.loadDocument({ ref })),
    subscriptionId = randomUUID();
  value(await ipc.watchResource({ ref, subscriptionId }));
  value(await ipc.refreshResources(null));
  assert.equal(
    (
      await ipc.saveDocument({
        ...saveInput({ ref, expectedRevision: loaded.storageRevision }),
        documentId: loaded.documentId,
      })
    ).kind,
    'saved',
  );
  value(await ipc.refreshResources(null));
  assert.deepEqual(delivered, []);
  await writeFile(f.path, 'external');
  value(await ipc.refreshResources(null));
  assert.deepEqual(delivered, [{ subscriptionId, event: { ref, kind: 'changed' } }]);
  await rm(f.path);
  value(await ipc.refreshResources(null));
  assert.deepEqual(delivered.at(-1), { subscriptionId, event: { ref, kind: 'deleted' } });
  value(await ipc.unwatchResource({ subscriptionId }));
  await writeFile(f.path, 'recreated');
  value(await ipc.refreshResources(null));
  assert.equal(delivered.length, 2);
});

test('watch IPC: ошибка watcher доставляется с ID, polling продолжает обнаруживать изменения', async (t) => {
  const signals = new ManualSignals(),
    f = await fixture(t, { signals }),
    delivered: ResourceNotification[] = [];
  const ipc = createFileIpc(
      f.client,
      async () => [f.path],
      undefined,
      (event) => delivered.push(event),
    ),
    ref = value(await ipc.pickOpen(null))!.documents[0]!.ref;
  value(await ipc.loadDocument({ ref }));
  const subscriptionId = randomUUID();
  value(await ipc.watchResource({ ref, subscriptionId }));
  value(await ipc.refreshResources(null));
  signals.fail({ code: 'io-error', message: 'watch failed', retryable: true });
  assert.deepEqual(delivered[0], {
    subscriptionId,
    error: { code: 'io-error', message: 'watch failed', retryable: true },
  });
  await writeFile(f.path, 'new');
  value(await ipc.refreshResources(null));
  assert.deepEqual(delivered.at(-1), { subscriptionId, event: { ref, kind: 'changed' } });
  ipc.close();
  assert.equal(signals.watchers.size, 0);
  assert.equal(signals.polls.size, 0);
});

test('watch IPC: событие может прийти до ответа; ID уже известен и close отзывает доставку', async (t) => {
  const signals = new ManualSignals(),
    f = await fixture(t, { signals }),
    delivered: ResourceNotification[] = [];
  const ipc = createFileIpc(
      f.client,
      async () => [f.path],
      undefined,
      (event) => delivered.push(event),
    ),
    ref = value(await ipc.pickOpen(null))!.documents[0]!.ref;
  const watch = f.client.events.watch.bind(f.client.events);
  f.client.events.watch = (ref, listener, error) => {
    listener({ ref, kind: 'changed' });
    return watch(ref, listener, error);
  };
  const subscriptionId = randomUUID();
  value(await ipc.watchResource({ ref, subscriptionId }));
  assert.deepEqual(delivered[0], { subscriptionId, event: { ref, kind: 'changed' } });
  ipc.close();
  await writeFile(f.path, 'late');
  await f.client.refreshResources();
  assert.equal(delivered.length, 1);
});

test('save IPC: отмена диалога/замены не регистрирует цель и не меняет историю/файл', async (t) => {
  const f = await fixture(t),
    dialogs = saveDialogs(null),
    ipc = createFileIpc(f.client, async () => null, dialogs);
  assert.deepEqual(await ipc.pickSave(pickInput), { ok: true, value: null });
  dialogs.pickSave = async () => f.path;
  dialogs.confirmOverwrite = async () => false;
  assert.deepEqual(await ipc.pickSave(pickInput), { ok: true, value: null });
  assert.equal(f.count(), 0);
  assert.equal(await readFile(f.path, 'utf8'), 'A😀\r\nБ\rlast\n');
  assert.equal(f.database.connection.prepare('SELECT * FROM saved_versions').all().length, 0);
});

test('save IPC: новая пустая цель создаётся только save, затем get/reconcile идемпотентны', async (t) => {
  const f = await fixture(t),
    path = join(f.folder, 'new.txt'),
    ipc = createFileIpc(f.client, async () => null, saveDialogs(path));
  const picked = value(await ipc.pickSave(pickInput))!;
  assert.equal(picked.target.expectedRevision, null);
  assert.equal(existsSync(path), false);
  assert.equal(JSON.stringify(picked).includes(f.folder), false);
  const input = saveInput(picked.target, ''),
    saved = await ipc.saveDocument(input);
  assert.equal(saved.kind, 'saved');
  assert.equal(await readFile(path, 'utf8'), '');
  assert.equal(value(await ipc.getOperation({ operationId: 'save' })).kind, 'settled');
  await writeFile(path, 'external');
  assert.deepEqual(await ipc.reconcileOperation({ operationId: 'save' }), saved);
  assert.equal(await readFile(path, 'utf8'), 'external');
});

test('save IPC: ревизия захвачена до подтверждения; изменение/появление цели конфликтует', async (t) => {
  const f = await fixture(t),
    dialogs = saveDialogs(f.path),
    ipc = createFileIpc(f.client, async () => null, dialogs);
  dialogs.confirmOverwrite = async () => {
    await writeFile(f.path, 'changed during confirmation');
    return true;
  };
  const picked = value(await ipc.pickSave(pickInput))!;
  assert.equal((await ipc.saveDocument(saveInput(picked.target))).kind, 'conflict');
  assert.equal(await readFile(f.path, 'utf8'), 'changed during confirmation');
  const path = join(f.folder, 'appeared.txt');
  dialogs.pickSave = async () => path;
  const absent = value(await ipc.pickSave(pickInput))!;
  await writeFile(path, 'appeared');
  assert.equal(
    (await ipc.saveDocument({ ...saveInput(absent.target), operationId: 'appeared' })).kind,
    'conflict',
  );
  assert.equal(await readFile(path, 'utf8'), 'appeared');
});

test('save IPC: Save As сохраняет DocumentId и прежнее содержимое цели, не меняя источник', async (t) => {
  const f = await fixture(t),
    path = join(f.folder, 'target.txt');
  await writeFile(path, 'preimage');
  const ipc = createFileIpc(f.client, async () => [f.path], saveDialogs(path)),
    original = value(await ipc.pickOpen(null))!.documents[0]!.ref,
    loaded = value(await ipc.loadDocument({ ref: original }));
  const picked = value(await ipc.pickSave({ ...pickInput, current: original }))!,
    result = await ipc.saveDocument({ ...saveInput(picked.target), documentId: loaded.documentId });
  assert.equal(result.kind, 'saved');
  assert.equal(
    value(await ipc.loadDocument({ ref: picked.target.ref })).documentId,
    loaded.documentId,
  );
  const history = value(await f.client.history.list(picked.target.ref, null));
  assert.equal(history.length, 2);
  assert.equal(
    value(await f.client.history.read(picked.target.ref, history[1]!.id, null)).text,
    'preimage',
  );
  assert.equal(await readFile(f.path, 'utf8'), loaded.snapshot.text);
});

test('save IPC: невыданные ref/операция, path и неверные DTO отклоняются до записи', async (t) => {
  const f = await fixture(t),
    path = join(f.folder, 'new.txt');
  let dialogs = 0;
  const handlers = saveDialogs(path);
  handlers.pickSave = async () => {
    dialogs++;
    return path;
  };
  const ipc = createFileIpc(f.client, async () => null, handlers),
    unknown = { storageId: 'local', resourceId: 'unknown' };
  assert.equal((await ipc.pickSave({ ...pickInput, current: unknown })).ok, false);
  assert.equal((await ipc.pickSave({ ...pickInput, suggestedName: '../file.txt' })).ok, false);
  assert.equal(dialogs, 0);
  const denied = await ipc.saveDocument(saveInput({ ref: unknown, expectedRevision: null }));
  assert.equal(denied.kind, 'not-written');
  if (denied.kind === 'not-written') assert.equal(denied.error.code, 'permission-denied');
  const picked = value(await ipc.pickSave(pickInput))!;
  assert.equal((await ipc.saveDocument({ ...saveInput(picked.target), path })).kind, 'not-written');
  assert.equal((await ipc.getOperation({ operationId: 'save', extra: true })).ok, false);
  assert.equal((await ipc.confirmClose({ displayName: '../bad' })).ok, false);
  assert.equal(existsSync(path), false);
  assert.equal((await ipc.saveDocument(saveInput(picked.target))).kind, 'saved');
  const other = createFileIpc(f.services.createClient({}), async () => null),
    operation = await other.getOperation({ operationId: 'save' });
  assert.equal(operation.ok, false);
  if (!operation.ok) assert.equal(operation.error.code, 'permission-denied');
  assert.equal((await other.reconcileOperation({ operationId: 'save' })).kind, 'unknown');
});

test('save IPC: codec error не создаёт файл, history-pending явно завершается через reconcile', async (t) => {
  const f = await fixture(t),
    path = join(f.folder, 'new.txt'),
    ipc = createFileIpc(f.client, async () => null, saveDialogs(path));
  const picked = value(await ipc.pickSave(pickInput))!,
    bad = saveInput(picked.target, '😀');
  const invalid = await ipc.saveDocument({
    ...bad,
    snapshot: { text: '😀', fileMetadata: { encoding: 'windows-1251', bom: false } },
  });
  assert.equal(invalid.kind, 'not-written');
  if (invalid.kind === 'not-written') assert.equal(invalid.error.code, 'encoding-error');
  assert.equal(existsSync(path), false);
  f.database.connection.exec(
    "CREATE TRIGGER fail_ipc_history BEFORE INSERT ON saved_versions BEGIN SELECT RAISE(ABORT, 'test'); END;",
  );
  assert.equal(
    (await ipc.saveDocument({ ...saveInput(picked.target), operationId: 'pending' })).kind,
    'history-pending',
  );
  const status = value(await ipc.getOperation({ operationId: 'pending' }));
  assert.equal(status.kind, 'settled');
  f.database.connection.exec('DROP TRIGGER fail_ipc_history');
  assert.equal((await ipc.reconcileOperation({ operationId: 'pending' })).kind, 'saved');
  assert.equal(await readFile(path, 'utf8'), 'saved');
});

test('save IPC: close после prepared не отменяет принятую main-запись', async (t) => {
  const entered = gate(),
    release = gate(),
    io = createFileWriter();
  const f = await fixture(t, {
    fileIO: {
      ...io,
      async prepare(...args) {
        entered.resolve();
        await release.promise;
        return io.prepare(...args);
      },
    },
  });
  t.after(() => release.resolve());
  const path = join(f.folder, 'new.txt'),
    ipc = createFileIpc(f.client, async () => null, saveDialogs(path)),
    picked = value(await ipc.pickSave(pickInput))!;
  const saving = ipc.saveDocument(saveInput(picked.target));
  await entered.promise;
  ipc.close();
  release.resolve();
  assert.equal((await saving).kind, 'saved');
  assert.equal(await readFile(path, 'utf8'), 'saved');
});

test('save IPC: потеря подтверждения публикации возвращает unknown, reconcile не пишет повторно', async (t) => {
  const io = createFileWriter();
  let publications = 0;
  const f = await fixture(t, {
    fileIO: {
      ...io,
      async publish(...args) {
        publications++;
        return io.publish(...args);
      },
      async syncDirectory() {
        throw new Error('lost acknowledgement');
      },
    },
  });
  const path = join(f.folder, 'new.txt'),
    ipc = createFileIpc(f.client, async () => null, saveDialogs(path)),
    picked = value(await ipc.pickSave(pickInput))!;
  assert.equal((await ipc.saveDocument(saveInput(picked.target))).kind, 'unknown');
  assert.equal(value(await ipc.getOperation({ operationId: 'save' })).kind, 'pending');
  assert.equal((await ipc.reconcileOperation({ operationId: 'save' })).kind, 'saved');
  assert.equal(publications, 1);
  assert.equal(await readFile(path, 'utf8'), 'saved');
});
test('file IPC: частичный отказ, basename/ref без пути, точный load и начальная история', async (t) => {
  const f = await fixture(t),
    bad = join(f.folder, 'bad.exe');
  await writeFile(bad, 'bad');
  const ipc = createFileIpc(f.client, async () => [f.path, bad, f.path]),
    picked = value(await ipc.pickOpen(null))!;
  assert.equal(picked.documents.length, 2);
  assert.deepEqual(picked.documents[0], picked.documents[1]);
  assert.equal(picked.errors.length, 1);
  assert.equal(JSON.stringify(picked).includes(f.folder), false);
  const ref = picked.documents[0]!.ref,
    loaded = value(await ipc.loadDocument({ ref }));
  assert.equal(loaded.snapshot.text, 'A😀\r\nБ\rlast\n');
  assert.equal(value(await f.client.history.list(ref, null)).length, 1);
});
test('file IPC: невыданный ref/extra/path и нецелая clearance отклоняются', async (t) => {
  const f = await fixture(t),
    ipc = createFileIpc(f.client, async () => [f.path]);
  const ref = { storageId: 'local', resourceId: 'unknown' };
  for (const input of [
    { path: f.path },
    { ref, path: f.path },
    { ref: { ...ref, extra: true } },
    { ref: null },
  ])
    assert.equal((await ipc.loadDocument(input)).ok, false);
  const denied = await ipc.loadDocument({ ref });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.error.code, 'permission-denied');
  for (const input of [
    { key: { documentId: 'd', sessionId: 's' }, through: 0.5 },
    { key: {}, through: 0 },
    { key: { documentId: 'd', sessionId: 's' }, through: 0, extra: true },
  ])
    assert.equal((await ipc.removeDraft(input)).ok, false);
  assert.equal(f.count(), 0);
});
test('file IPC: одновременные запросы разделяют диалог; close до ответа не регистрирует путь', async (t) => {
  const f = await fixture(t),
    entered = gate(),
    release = gate();
  let calls = 0;
  const ipc = createFileIpc(f.client, async () => {
    calls++;
    entered.resolve();
    await release.promise;
    return [f.path];
  });
  const a = ipc.pickOpen(null),
    b = ipc.pickOpen(null);
  await entered.promise;
  ipc.close();
  release.resolve();
  assert.equal((await a).ok, false);
  assert.equal((await b).ok, false);
  assert.equal(calls, 1);
  assert.equal(f.count(), 0);
});
test('file IPC: close во время load отзывает ответ до фиксации истории', async (t) => {
  const entered = gate(),
    release = gate(),
    read = createFileReader();
  const f = await fixture(t, {
    async readFile(...args) {
      const result = await read(...args);
      entered.resolve();
      await release.promise;
      return result;
    },
  });
  t.after(() => release.resolve());
  const ipc = createFileIpc(f.client, async () => [f.path]),
    ref = value(await ipc.pickOpen(null))!.documents[0]!.ref;
  const pending = ipc.loadDocument({ ref });
  await entered.promise;
  ipc.close();
  release.resolve();
  const reply = await pending;
  assert.equal(reply.ok, false);
  if (!reply.ok) assert.equal(reply.error.code, 'permission-denied');
  assert.equal(f.database.connection.prepare('SELECT * FROM saved_versions').all().length, 0);
});
test('file IPC: очистка void→null реальна, чужой persisted ключ не даёт полномочий', async (t) => {
  const f = await fixture(t),
    ipc = createFileIpc(f.client, async () => null),
    key = { documentId: 'd', sessionId: 's' };
  assert.deepEqual(await ipc.removeDraft({ key, through: 3 }), { ok: true, value: null });
  const other = createFileIpc(f.services.createClient({}), async () => null),
    denied = await other.removeDraft({ key, through: 4 });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.error.code, 'permission-denied');
  assert.equal(
    (
      f.database.connection.prepare('SELECT through_revision FROM draft_clearance').get() as {
        through_revision: number;
      }
    ).through_revision,
    3,
  );
});
