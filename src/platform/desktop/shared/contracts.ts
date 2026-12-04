import type { DocumentSnapshot, Result, StorageRef } from '../../../core';
import type {
  AssetPayload,
  ClipboardContent,
  DraftKey,
  DraftRecord,
  LoadedDocument,
  OperationStatus,
  PortError,
  SaveRequest,
  SaveResult,
  ResourceEvent,
  VersionSummary,
} from '../../../ports';
import type {
  CloseDecision,
  DraftRecoveryBrowser,
  OpenDialogResult,
  SaveDialogRequest,
  SaveDialogResult,
} from '../../../application';

export interface AppInfo {
  readonly appVersion: string;
}

export interface StorageHealth {
  readonly schemaVersion: number;
}

export interface DesktopApi {
  addAsset(
    input: DesktopIpcMap['asset:add']['request'],
  ): Promise<DesktopIpcMap['asset:add']['response']>;
  resolveAsset(
    input: DesktopIpcMap['asset:resolve']['request'],
  ): Promise<DesktopIpcMap['asset:resolve']['response']>;
  activateLink(input: {
    readonly owner: StorageRef | null;
    readonly url: string;
  }): Promise<Result<OpenDialogResult | null, PortError>>;
  getAppInfo(): Promise<Result<AppInfo, PortError>>;
  getStorageHealth(): Promise<Result<StorageHealth, PortError>>;
  readClipboard(imageAllowed: boolean): Promise<Result<ClipboardContent, PortError>>;
  writeClipboardImage(bytes: Uint8Array): Promise<Result<null, PortError>>;
  pickOpen(): Promise<Result<OpenDialogResult | null, PortError>>;
  loadDocument(ref: StorageRef): Promise<Result<LoadedDocument, PortError>>;
  listHistory(ref: StorageRef): Promise<Result<readonly VersionSummary[], PortError>>;
  readHistory(ref: StorageRef, versionId: string): Promise<Result<DocumentSnapshot, PortError>>;
  putDraft(draft: DraftRecord): Promise<Result<{ readonly accepted: boolean }, PortError>>;
  listDraftRecovery(): ReturnType<DraftRecoveryBrowser['list']>;
  readDraftRecovery(id: string): ReturnType<DraftRecoveryBrowser['read']>;
  removeDraft(key: DraftKey, through: number): Promise<Result<null, PortError>>;
  pickSave(input: SaveDialogRequest): Promise<Result<SaveDialogResult | null, PortError>>;
  saveDocument(input: SaveRequest): Promise<SaveResult>;
  getOperation(operationId: string): Promise<Result<OperationStatus, PortError>>;
  reconcileOperation(operationId: string): Promise<SaveResult>;
  confirmClose(displayName: string): Promise<Result<CloseDecision, PortError>>;
  onCloseRequested(listener: () => void): () => void;
  onOverwriteRequested(listener: (request: OverwriteRequest) => void): () => void;
  resolveOverwrite(input: OverwriteAnswer): Promise<Result<null, PortError>>;
  resolveClose(proceed: boolean): Promise<Result<null, PortError>>;
  watchResource(
    ref: StorageRef,
    listener: (event: ResourceEvent) => void,
    onError: (error: PortError) => void,
  ): () => void;
  refreshResources(): Promise<Result<null, PortError>>;
}
export interface OverwriteRequest {
  readonly id: string;
  readonly displayName: string;
}
interface OverwriteAnswer {
  readonly id: string;
  readonly replace: boolean;
}
export type ResourceNotification = { readonly subscriptionId: string } & (
  { readonly event: ResourceEvent } | { readonly error: PortError }
);

export interface DesktopIpcMap {
  'asset:add': {
    readonly request: { readonly owner: StorageRef; readonly payload: AssetPayload };
    readonly response: Result<{ readonly relativeUrl: string }, PortError>;
  };
  'asset:resolve': {
    readonly request: { readonly owner: StorageRef; readonly relativeUrl: string };
    readonly response: Result<AssetPayload, PortError>;
  };
  'link:activate': {
    readonly request: { readonly owner: StorageRef | null; readonly url: string };
    readonly response: Result<OpenDialogResult | null, PortError>;
  };
  'resource:watch': {
    readonly request: { readonly ref: StorageRef; readonly subscriptionId: string };
    readonly response: Result<null, PortError>;
  };
  'resource:unwatch': {
    readonly request: { readonly subscriptionId: string };
    readonly response: Result<null, PortError>;
  };
  'resource:refresh': { readonly request: null; readonly response: Result<null, PortError> };
  'app:info': { readonly request: null; readonly response: Result<AppInfo, PortError> };
  'storage:health': { readonly request: null; readonly response: Result<StorageHealth, PortError> };
  'clipboard:read': {
    readonly request: boolean;
    readonly response: Result<ClipboardContent, PortError>;
  };
  'clipboard:write-image': {
    readonly request: Uint8Array;
    readonly response: Result<null, PortError>;
  };
  'dialog:open': {
    readonly request: null;
    readonly response: Result<OpenDialogResult | null, PortError>;
  };
  'document:load': {
    readonly request: { readonly ref: StorageRef };
    readonly response: Result<LoadedDocument, PortError>;
  };
  'history:list': {
    readonly request: { readonly ref: StorageRef };
    readonly response: Result<readonly VersionSummary[], PortError>;
  };
  'history:read': {
    readonly request: { readonly ref: StorageRef; readonly versionId: string };
    readonly response: Result<DocumentSnapshot, PortError>;
  };
  'draft:put': {
    readonly request: DraftRecord;
    readonly response: Result<{ readonly accepted: boolean }, PortError>;
  };
  'draft:recovery-list': {
    readonly request: null;
    readonly response: Awaited<ReturnType<DraftRecoveryBrowser['list']>>;
  };
  'draft:recovery-read': {
    readonly request: { readonly id: string };
    readonly response: Awaited<ReturnType<DraftRecoveryBrowser['read']>>;
  };
  'draft:remove': {
    readonly request: { readonly key: DraftKey; readonly through: number };
    readonly response: Result<null, PortError>;
  };
  'dialog:save': {
    readonly request: SaveDialogRequest;
    readonly response: Result<SaveDialogResult | null, PortError>;
  };
  'document:save': { readonly request: SaveRequest; readonly response: SaveResult };
  'operation:get': {
    readonly request: { readonly operationId: string };
    readonly response: Result<OperationStatus, PortError>;
  };
  'operation:reconcile': {
    readonly request: { readonly operationId: string };
    readonly response: SaveResult;
  };
  'dialog:close': {
    readonly request: { readonly displayName: string };
    readonly response: Result<CloseDecision, PortError>;
  };
  'dialog:resolve-overwrite': {
    readonly request: OverwriteAnswer;
    readonly response: Result<null, PortError>;
  };
  'window:ready': { readonly request: null; readonly response: Result<null, PortError> };
  'window:resolve-close': {
    readonly request: { readonly proceed: boolean };
    readonly response: Result<null, PortError>;
  };
}

export const channels = {
  addAsset: 'asset:add',
  resolveAsset: 'asset:resolve',
  activateLink: 'link:activate',
  watchResource: 'resource:watch',
  unwatchResource: 'resource:unwatch',
  refreshResources: 'resource:refresh',
  appInfo: 'app:info',
  storageHealth: 'storage:health',
  readClipboard: 'clipboard:read',
  writeClipboardImage: 'clipboard:write-image',
  pickOpen: 'dialog:open',
  loadDocument: 'document:load',
  listHistory: 'history:list',
  readHistory: 'history:read',
  putDraft: 'draft:put',
  listDraftRecovery: 'draft:recovery-list',
  readDraftRecovery: 'draft:recovery-read',
  removeDraft: 'draft:remove',
  pickSave: 'dialog:save',
  saveDocument: 'document:save',
  getOperation: 'operation:get',
  reconcileOperation: 'operation:reconcile',
  confirmClose: 'dialog:close',
  resolveOverwrite: 'dialog:resolve-overwrite',
  windowReady: 'window:ready',
  resolveClose: 'window:resolve-close',
} as const;
export const closeRequested = 'window:close-request';
export const overwriteRequested = 'dialog:overwrite-request';
export const resourceNotification = 'resource:notification';
