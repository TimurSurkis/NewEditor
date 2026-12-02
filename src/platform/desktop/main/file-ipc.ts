import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve, extname } from 'node:path';
import { classifyMarkdownUrl } from '../../../formats';
import type { DocumentSnapshot, Result, StorageRef } from '../../../core';
import type {
  CloseDecision,
  DraftRecoveryBrowser,
  OpenDialogResult,
  SaveDialogRequest,
  SaveDialogResult,
} from '../../../application';
import type {
  AssetPayload,
  DraftKey,
  LoadedDocument,
  OperationStatus,
  PortError,
  SaveResult,
  VersionSummary,
} from '../../../ports';
import type { LocalClient } from './persistence/local-services';
import { fields, nonempty, parseSaveRequest, requestHash } from './persistence/save-data';
import { draftKey, draftRevision, parseDraftKey, parseDraftRecord } from './persistence/draft-data';
import { localFailure } from './persistence/errors';
import { resolveLocalPath } from './persistence/path-registry';
import { createFileProbe } from './persistence/file-reader';
import type { ResourceNotification } from '../shared/contracts';

export interface FileDialogs {
  pickSave(
    input: SaveDialogRequest & { readonly currentPath: string | null },
  ): Promise<string | null>;
  confirmOverwrite(displayName: string): Promise<boolean>;
  confirmClose(displayName: string): Promise<CloseDecision>;
}
export interface LinkDialogs {
  confirmExternal(url: string): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  pickLinked(defaultPath: string | null): Promise<readonly string[] | null>;
}
function ref(value: unknown): StorageRef {
  const data = fields(value, ['storageId', 'resourceId']);
  return { storageId: nonempty(data['storageId']), resourceId: nonempty(data['resourceId']) };
}
function name(value: unknown): string {
  const text = nonempty(value);
  if (/[\\/\0]/.test(text) || text === '.' || text === '..') throw new Error('Некорректное имя');
  return text;
}
export function fileIpcFailure(channel: string, error: PortError, input: unknown) {
  if (channel === 'document:save') return { kind: 'not-written' as const, error };
  if (channel === 'operation:reconcile') {
    const id: unknown =
      input && typeof input === 'object'
        ? Object.getOwnPropertyDescriptor(input, 'operationId')?.value
        : undefined;
    return { kind: 'unknown' as const, operationId: typeof id === 'string' ? id : '', error };
  }
  return { ok: false as const, error };
}

export function createFileIpc(
  client: LocalClient,
  pickPaths: () => Promise<readonly string[] | null>,
  dialogs?: FileDialogs,
  notify?: (notification: ResourceNotification) => void,
  links?: LinkDialogs,
) {
  let active = true;
  const watches = new Map<string, { stop: (() => void) | null }>();
  const selections = new Map<string, { selectionId: string; expectedRevision: string | null }>();
  const claimedSelections = new Map<string, { selectionId: string; hash: string }>();
  const draftChoices = new Map<
    string,
    {
      readonly key: DraftKey;
      readonly stateRevision: number;
      readonly displayName: string;
    }
  >();
  const subscriptionId = (input: unknown) => {
    const id = nonempty(input);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
      throw new Error('subscriptionId');
    return id;
  };
  let picking: Promise<Result<OpenDialogResult | null, PortError>> | null = null;
  const denied = () => localFailure('permission-denied', 'Окно документа закрыто');
  const registerPaths = async (
    paths: readonly string[] | null,
  ): Promise<Result<OpenDialogResult | null, PortError>> => {
    if (!active) return denied();
    if (paths === null) return { ok: true, value: null };
    const documents: { ref: StorageRef; displayName: string }[] = [],
      errors: { displayName: string; error: PortError }[] = [];
    for (const path of paths) {
      if (!active) return denied();
      const registered = await client.registerPath(path, 'open');
      if (!active) return denied();
      if (registered.ok) documents.push({ ref: registered.value, displayName: basename(path) });
      else errors.push({ displayName: basename(path), error: registered.error });
    }
    return { ok: true, value: { documents, errors } };
  };
  let activating = false;
  return {
    async addAsset(input: unknown): Promise<Result<{ readonly relativeUrl: string }, PortError>> {
      if (!active) return denied();
      try {
        const data = fields(input, ['owner', 'payload']);
        const payload = fields(data['payload'], ['fileName', 'mimeType', 'base64']);
        if (
          typeof payload['fileName'] !== 'string' ||
          typeof payload['mimeType'] !== 'string' ||
          typeof payload['base64'] !== 'string'
        )
          throw new Error('payload');
        return client.assets.add(
          ref(data['owner']),
          {
            fileName: payload['fileName'],
            mimeType: payload['mimeType'],
            base64: payload['base64'],
          },
          null,
        );
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос импорта изображения');
      }
    },
    async resolveAsset(input: unknown): Promise<Result<AssetPayload, PortError>> {
      if (!active) return denied();
      try {
        const data = fields(input, ['owner', 'relativeUrl']);
        return client.assets.resolve(ref(data['owner']), nonempty(data['relativeUrl']), null);
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос просмотра изображения');
      }
    },
    async activateLink(input: unknown): Promise<Result<OpenDialogResult | null, PortError>> {
      if (!active) return denied();
      if (!links) return localFailure('unsupported', 'Открытие ссылок не подключено');
      if (activating) return localFailure('busy', 'Подтверждение ссылки уже открыто');
      let owner: StorageRef | null, url: string;
      try {
        const data = fields(input, ['owner', 'url']);
        owner = data['owner'] === null ? null : ref(data['owner']);
        url = nonempty(data['url']);
        if (url.length > 16384) throw new Error('URL');
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос ссылки');
      }
      const target = classifyMarkdownUrl(url);
      if (!target || target.kind === 'fragment')
        return localFailure('unsupported', 'Этот адрес нельзя открыть');
      activating = true;
      try {
        const described = owner ? await client.describeResource(owner) : null;
        if (described && !described.ok) return described;
        if (!active) return denied();
        if (target.kind === 'external') {
          const parsed = new URL(url);
          if (
            !['http:', 'https:'].includes(parsed.protocol) ||
            !parsed.hostname ||
            parsed.username ||
            parsed.password
          )
            return localFailure('invalid-input', 'Недопустимый внешний адрес');
          if (!(await links.confirmExternal(parsed.href))) return { ok: true, value: null };
          if (!active) return denied();
          if (owner) {
            const check = await client.describeResource(owner);
            if (!check.ok) return check;
          }
          if (!active) return denied();
          await links.openExternal(parsed.href);
          return { ok: true, value: null };
        }
        const path = target.value.split('#')[0]!;
        if (!['.txt', '.md', '.markdown'].includes(extname(path).toLowerCase()))
          return localFailure('unsupported', 'Открываются только TXT и Markdown');
        const suggestion = described?.ok
          ? resolve(dirname(described.value.path), path.replace(/\\/g, '/'))
          : null;
        const selected = await links.pickLinked(suggestion);
        return await registerPaths(selected);
      } catch {
        return localFailure('io-error', 'Не удалось открыть ссылку');
      } finally {
        activating = false;
      }
    },
    async watchResource(input: unknown): Promise<Result<null, PortError>> {
      if (!active) return denied();
      if (!notify) return localFailure('unsupported', 'Наблюдение не подключено');
      let id: string, target: StorageRef;
      try {
        const data = fields(input, ['ref', 'subscriptionId']);
        id = subscriptionId(data['subscriptionId']);
        target = ref(data['ref']);
      } catch {
        return localFailure('invalid-input', 'Некорректная подписка');
      }
      if (watches.has(id)) return localFailure('invalid-input', 'Подписка уже существует');
      const entry = { stop: null as (() => void) | null };
      watches.set(id, entry);
      try {
        const allowed = await client.describeResource(target);
        if (!active || watches.get(id) !== entry) return denied();
        if (!allowed.ok) {
          watches.delete(id);
          return allowed;
        }
        const send = (data: ResourceNotification) => {
          if (active && watches.get(id) === entry) notify(data);
        };
        entry.stop = client.events.watch(
          target,
          (event) => send({ subscriptionId: id, event }),
          (error) => send({ subscriptionId: id, error }),
        );
        return { ok: true, value: null };
      } catch {
        watches.delete(id);
        entry.stop?.();
        return localFailure('io-error', 'Не удалось наблюдать за файлом');
      }
    },
    async unwatchResource(input: unknown): Promise<Result<null, PortError>> {
      if (!active) return denied();
      let id: string;
      try {
        id = subscriptionId(fields(input, ['subscriptionId'])['subscriptionId']);
      } catch {
        return localFailure('invalid-input', 'Некорректная отписка');
      }
      const entry = watches.get(id);
      if (!entry) return localFailure('permission-denied', 'Подписка не принадлежит этому окну');
      watches.delete(id);
      entry.stop?.();
      return { ok: true, value: null };
    },
    async refreshResources(input: unknown): Promise<Result<null, PortError>> {
      if (input !== null) return localFailure('invalid-input', 'Ожидается пустой запрос');
      if (!active) return denied();
      try {
        await client.refreshResources();
        return active ? { ok: true, value: null } : denied();
      } catch {
        return localFailure('io-error', 'Не удалось проверить изменения файлов');
      }
    },
    async pickSave(input: unknown): Promise<Result<SaveDialogResult | null, PortError>> {
      if (!active) return denied();
      if (!dialogs) return localFailure('unsupported', 'Диалог сохранения не подключён');
      let request: SaveDialogRequest;
      try {
        const data = fields(input, ['suggestedName', 'format', 'current']);
        if (data['format'] !== 'txt' && data['format'] !== 'markdown') throw new Error('format');
        request = {
          suggestedName: name(data['suggestedName']),
          format: data['format'],
          current: data['current'] === null ? null : ref(data['current']),
        };
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос выбора цели');
      }
      try {
        let currentPath: string | null = null;
        if (request.current) {
          const described = await client.describeResource(request.current);
          if (!described.ok) return described;
          currentPath = described.value.path;
        }
        if (!active) return denied();
        const path = await dialogs.pickSave({ ...request, currentPath });
        if (!active) return denied();
        if (path === null) return { ok: true, value: null };
        const resolved = await resolveLocalPath(path, 'save-target');
        if (!resolved.ok) return resolved;
        if (resolved.value.format !== request.format)
          return localFailure('unsupported', 'Расширение цели не соответствует формату документа');
        const probe = await createFileProbe()(resolved.value.path);
        if (!active) return denied();
        if (!probe.ok && probe.error.code !== 'not-found') return probe;
        const expectedRevision = probe.ok ? probe.value.storageRevision : null;
        if (
          expectedRevision !== null &&
          !(await dialogs.confirmOverwrite(basename(resolved.value.path)))
        )
          return { ok: true, value: null };
        if (!active) return denied();
        const registered = await client.registerPath(resolved.value.path, 'save-target');
        if (!registered.ok) return registered;
        if (!active) return denied();
        let selectionId: string | undefined;
        if (
          request.format === 'markdown' &&
          request.current &&
          request.current.resourceId !== registered.value.resourceId
        ) {
          selectionId = randomUUID();
          selections.set(
            JSON.stringify([request.current.resourceId, registered.value.resourceId]),
            {
              selectionId,
              expectedRevision,
            },
          );
        }
        return {
          ok: true,
          value: {
            target: {
              ref: registered.value,
              expectedRevision,
              ...(selectionId ? { selectionId } : {}),
            },
            displayName: basename(resolved.value.path),
          },
        };
      } catch {
        return localFailure('io-error', 'Не удалось выбрать цель сохранения');
      }
    },
    async confirmClose(input: unknown): Promise<Result<CloseDecision, PortError>> {
      if (!active) return denied();
      if (!dialogs) return localFailure('unsupported', 'Диалог закрытия не подключён');
      let displayName: string;
      try {
        displayName = name(fields(input, ['displayName'])['displayName']);
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос закрытия');
      }
      try {
        const value = await dialogs.confirmClose(displayName);
        return active ? { ok: true, value } : denied();
      } catch {
        return localFailure('io-error', 'Не удалось подтвердить закрытие');
      }
    },
    async saveDocument(input: unknown): Promise<SaveResult> {
      const parsed = parseSaveRequest(input, true);
      if (!parsed.ok) return { kind: 'not-written', error: parsed.error };
      if (!active) return { kind: 'not-written', error: denied().error };
      try {
        const request = parsed.value;
        const { selectionId, ...target } = request.target;
        if (!request.source && !selectionId) return await client.documents.save(request);
        const refuse = () => ({
          kind: 'not-written' as const,
          error: localFailure('permission-denied', 'Повторно выберите цель переноса изображений')
            .error,
        });
        if (!request.source || !selectionId) return refuse();
        const selectedRequest = { ...request, target };
        const hash = requestHash(selectedRequest);
        const claimed = claimedSelections.get(request.operationId);
        if (claimed) {
          if (claimed.selectionId !== selectionId || claimed.hash !== hash) return refuse();
        } else {
          const pair = JSON.stringify([request.source.resourceId, target.ref.resourceId]);
          const selection = selections.get(pair);
          if (
            selection?.selectionId !== selectionId ||
            selection.expectedRevision !== target.expectedRevision
          )
            return refuse();
          selections.delete(pair);
          claimedSelections.set(request.operationId, { selectionId, hash });
        }
        return await client.saveSelected(selectedRequest);
      } catch {
        return {
          kind: 'unknown',
          operationId: parsed.value.operationId,
          error: localFailure('io-error', 'Исход записи требует проверки', true).error,
        };
      }
    },
    async getOperation(input: unknown): Promise<Result<OperationStatus, PortError>> {
      if (!active) return denied();
      try {
        return await client.documents.getOperation(
          nonempty(fields(input, ['operationId'])['operationId']),
        );
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос операции');
      }
    },
    async reconcileOperation(input: unknown): Promise<SaveResult> {
      let operationId = '';
      try {
        operationId = nonempty(fields(input, ['operationId'])['operationId']);
      } catch {
        return {
          kind: 'unknown',
          operationId,
          error: localFailure('invalid-input', 'Некорректный запрос операции').error,
        };
      }
      if (!active) return { kind: 'unknown', operationId, error: denied().error };
      try {
        return await client.documents.reconcile(operationId);
      } catch {
        return {
          kind: 'unknown',
          operationId,
          error: localFailure('io-error', 'Не удалось проверить сохранение').error,
        };
      }
    },
    async pickOpen(input: unknown): Promise<Result<OpenDialogResult | null, PortError>> {
      if (input !== null) return localFailure('invalid-input', 'Ожидается пустой запрос');
      if (!active) return denied();
      if (picking) return picking;
      picking = Promise.resolve().then(async () => {
        try {
          if (!active) return denied();
          const paths = await pickPaths();
          if (!active) return denied();
          return await registerPaths(paths);
        } catch {
          return localFailure('io-error', 'Не удалось выбрать документы');
        } finally {
          picking = null;
        }
      });
      return picking;
    },
    async loadDocument(input: unknown): Promise<Result<LoadedDocument, PortError>> {
      if (!active) return denied();
      let ref: StorageRef;
      try {
        const request = fields(input, ['ref']),
          data = fields(request['ref'], ['storageId', 'resourceId']);
        ref = {
          storageId: nonempty(data['storageId']),
          resourceId: nonempty(data['resourceId']),
        };
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос загрузки');
      }
      try {
        return await client.documents.load(ref, null);
      } catch {
        return localFailure('io-error', 'Не удалось загрузить документ');
      }
    },
    async listHistory(input: unknown): Promise<Result<readonly VersionSummary[], PortError>> {
      if (!active) return denied();
      let resource: StorageRef;
      try {
        resource = ref(fields(input, ['ref'])['ref']);
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос истории');
      }
      try {
        return await client.history.list(resource, null);
      } catch {
        return localFailure('io-error', 'Не удалось прочитать историю');
      }
    },
    async readHistory(input: unknown): Promise<Result<DocumentSnapshot, PortError>> {
      if (!active) return denied();
      let resource: StorageRef, versionId: string;
      try {
        const request = fields(input, ['ref', 'versionId']);
        resource = ref(request['ref']);
        versionId = nonempty(request['versionId']);
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос версии');
      }
      try {
        return await client.history.read(resource, versionId, null);
      } catch {
        return localFailure('io-error', 'Не удалось прочитать версию');
      }
    },
    async putDraft(input: unknown): Promise<Result<{ readonly accepted: boolean }, PortError>> {
      if (!active) return denied();
      const parsed = parseDraftRecord(input);
      return parsed.ok ? client.drafts.put(parsed.value) : parsed;
    },
    async listDraftRecovery(input: unknown): ReturnType<DraftRecoveryBrowser['list']> {
      if (!active) return denied();
      if (input !== null) return localFailure('invalid-input', 'Ожидается пустой запрос');
      const choices = await client.listDraftRecovery();
      if (!active) return denied();
      if (!choices.ok) return choices;
      const previous = new Map(
        [...draftChoices].map(([id, choice]) => [draftKey(choice.key), { id, choice }]),
      );
      draftChoices.clear();
      const summaries = choices.value.map((choice) => {
        const old = previous.get(draftKey(choice.key));
        const id = old?.choice.stateRevision === choice.stateRevision ? old.id : randomUUID();
        draftChoices.set(id, choice);
        return { id, displayName: choice.displayName };
      });
      return { ok: true, value: summaries };
    },
    async readDraftRecovery(input: unknown): ReturnType<DraftRecoveryBrowser['read']> {
      if (!active) return denied();
      let id: string;
      try {
        id = nonempty(fields(input, ['id'])['id']);
      } catch {
        return localFailure('invalid-input', 'Некорректный выбор черновика');
      }
      const choice = draftChoices.get(id);
      if (!choice) return localFailure('not-found', 'Черновик не выбран из списка');
      const claimed = await client.claimDraftRecovery(choice.key, choice.stateRevision);
      if (!active) return denied();
      if (!claimed.ok) return claimed;
      const { draft, file } = claimed.value;
      const loaded = file ? await client.documents.load(file, null) : null;
      if (!active) return denied();
      return { ok: true, value: { draft, file: loaded, displayName: choice.displayName } };
    },
    async removeDraft(input: unknown): Promise<Result<null, PortError>> {
      if (!active) return denied();
      try {
        const request = fields(input, ['key', 'through']),
          key = parseDraftKey(request['key']),
          through = draftRevision(request['through']);
        const result = await client.drafts.removeThrough(key, through);
        return result.ok ? { ok: true, value: null } : result;
      } catch {
        return localFailure('invalid-input', 'Некорректный запрос очистки черновика');
      }
    },
    close() {
      selections.clear();
      claimedSelections.clear();
      draftChoices.clear();
      active = false;
      for (const entry of watches.values()) entry.stop?.();
      watches.clear();
      client.close();
    },
  };
}
