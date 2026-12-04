import type {
  EditState,
  EditTransaction,
  Result,
  SessionId,
  SourceSelection,
  StorageRef,
} from '../../core';
import type { CommandError, DocumentAssets } from '../../application';
import type { ParsedMarkdown } from '../../formats';
export type EditorMode = 'source' | 'visual';
export interface EditorScroll {
  readonly top: number;
  readonly left: number;
  readonly sourceSnapshot?: {
    readonly revision: number;
    readonly effect: StateEffect<unknown>;
  };
}
export interface EditorFrame {
  readonly sessionId: SessionId;
  readonly state: EditState;
  readonly selection: SourceSelection;
  readonly editable: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly markdown?: ParsedMarkdown;
}
export interface EditorHost {
  dispatch(transaction: EditTransaction): Result<EditorFrame, CommandError>;
  undo(): Result<EditorFrame, CommandError>;
  redo(): Result<EditorFrame, CommandError>;
  selectionChanged(selection: SourceSelection): void;
  compositionChanged(active: boolean): void;
  scrollChanged?(mode: EditorMode, position: EditorScroll): void;
  reportError(error: CommandError, pendingInput: string | null): void;
  requestSource(selection: SourceSelection): void;
  importImage?(files: FileList, selection: SourceSelection | null, appendBlock?: boolean): void;
  cutImage?(relativeUrl: string, range: SourceSelection): void;
  resolveImage?(owner: StorageRef, url: string): ReturnType<DocumentAssets['resolve']>;
}
export interface EditorInstance {
  render(frame: EditorFrame): void;
  flush(): Promise<Result<void, CommandError>>;
  focus(): void;
  cutSelectedImage?(): boolean;
  revealSelection?(): void;
  setVisible?(visible: boolean): void;
  getScroll?(): EditorScroll;
  setScroll?(position: EditorScroll): void;
  getScrollAnchor?(): number;
  setScrollAnchor?(offset: number): void;
  destroy(): void;
}
export interface EditorFactory {
  readonly mode: EditorMode;
  mount(element: HTMLElement, host: EditorHost, initial: EditorFrame): EditorInstance;
}
import type { StateEffect } from '@codemirror/state';
