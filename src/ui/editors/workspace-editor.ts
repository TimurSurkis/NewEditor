import { findTextMatches, MAX_ASSET_BYTES, replacementChanges } from '../../application';
import type { ReadClipboard } from '../../application';
import type {
  CommandError,
  DocumentApplication,
  DocumentAssets,
  TextMatch,
} from '../../application';
import type { DocumentSnapshot, FileMetadata, Result, SourceSelection } from '../../core';
import {
  markdownStyleState,
  markdownVisibleSelection,
  parseMarkdown,
  planBasicMarkdown,
  containerState,
  containerActionReason,
  planContainerEdit,
  planTableEdit,
  planCodeEdit,
  tableContext,
  sourceRange,
  markdownLinkContext,
  planLinkEdit,
  classifyMarkdownUrl,
  markdownHeadings,
  mapText,
  incrementalMarkdown,
} from '../../formats';
import type {
  BasicMarkdownAction,
  ContainerAction,
  InlineStyle,
  ParsedMarkdown,
  TableAction,
  CodeAction,
  LinkAction,
  TableAlignment,
} from '../../formats';
import type {
  EditorFactory,
  EditorFrame,
  EditorHost,
  EditorInstance,
  EditorMode,
  EditorScroll,
} from './contracts';
import { sourceEditor } from './source-editor';
import { visualEditor } from './visual-editor';
import { boundedSelection, edit } from './transaction';
import { prepareMarkdown } from './markdown-preparation';

export interface SourceView {
  readonly preparing: boolean;
  readonly block: 'code' | 'rule' | 'text' | 'protected' | null;
  readonly sourceRevision: number;
  readonly table: {
    readonly row: number;
    readonly column: number;
    readonly rows: number;
    readonly columns: number;
    readonly alignment: TableAlignment;
  } | null;
  readonly markdown: boolean;
  readonly mode: EditorMode;
  readonly inline: Readonly<Record<InlineStyle, boolean | 'mixed' | undefined>>;
  readonly containers: Readonly<
    Partial<
      Record<
        'quote' | 'bullet' | 'ordered' | 'task' | 'indent' | 'outdent',
        { readonly active: boolean | 'mixed'; readonly reason: string | null }
      >
    >
  >;
  readonly editable: boolean;
  readonly selection: SourceSelection;
  readonly composing: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly pending: string | null;
  readonly searchOpen: boolean;
  readonly replaceOpen: boolean;
  readonly query: string;
  readonly replacement: string;
  readonly matchCase: boolean;
  readonly matches: number;
  readonly current: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}
const empty: SourceView = Object.freeze({
  preparing: false,
  block: null,
  sourceRevision: 0,
  table: null,
  markdown: false,
  mode: 'source',
  containers: Object.freeze({}),
  inline: Object.freeze({
    strong: undefined,
    emphasis: undefined,
    strike: undefined,
    code: undefined,
  }),
  editable: true,
  selection: { anchor: 0, head: 0 },
  composing: false,
  busy: false,
  error: null,
  pending: null,
  searchOpen: false,
  replaceOpen: false,
  query: '',
  replacement: '',
  matchCase: false,
  matches: 0,
  current: 0,
  canUndo: false,
  canRedo: false,
});
const cancelled = (): Result<void, CommandError> => ({
  ok: false,
  error: { code: 'cancelled', message: 'Команда отменена: сессия изменилась', retryable: false },
});
export interface LinkDialogSnapshot {
  readonly id: string;
  readonly image: boolean;
  readonly revision: number;
  readonly stateRevision: number;
  readonly owner: string;
  readonly generation: number;
  readonly selection: SourceSelection;
  readonly url: string;
  readonly title: string;
  readonly label: string;
  readonly reference: boolean;
  readonly existing: boolean;
}
interface Entry {
  container: HTMLElement | null;
  inactive: { mode: EditorMode; instance: EditorInstance; container: HTMLElement } | null;
  preparation: { cancel: () => void } | null;
  readonly id: string;
  readonly listeners: Set<() => void>;
  stop: () => void;
  instance: EditorInstance | null;
  element: HTMLElement | null;
  dispatching: boolean;
  view: SourceView;
  cached: string | null;
  matches: readonly TextMatch[];
  parsed: ParsedMarkdown | null;
  visualScroll: EditorScroll | null;
  sourceScroll: EditorScroll | null;
}

export class WorkspaceEditor {
  private assets: DocumentAssets | null = null;
  private saveNewImageOwner: ((id: string) => Promise<boolean>) | null = null;
  private imageSaveAsState: ((id: string) => { busy: boolean; generation: number }) | null = null;
  private writeImageToClipboard:
    | ((image: {
        readonly base64: string;
        readonly mimeType: string;
      }) => Promise<Result<null, { readonly message: string }>>)
    | undefined;
  private readonly imports = new Set<string>();

  setAssets(
    assets: DocumentAssets,
    saveNewOwner: (id: string) => Promise<boolean>,
    saveAsState: (id: string) => { busy: boolean; generation: number },
    writeImageToClipboard?: WorkspaceEditor['writeImageToClipboard'],
  ): void {
    this.assets = assets;
    this.saveNewImageOwner = saveNewOwner;
    this.imageSaveAsState = saveAsState;
    this.writeImageToClipboard = writeImageToClipboard;
  }

  private cutImage(entry: Entry, relativeUrl: string, range: SourceSelection): void {
    const assets = this.assets;
    const write = this.writeImageToClipboard;
    const id = entry.id;
    const frame = this.frame(entry);
    const owner = frame.state.document.location;
    if (!assets || !write || !owner) {
      this.report(id, 'Изображение недоступно для копирования');
      return;
    }
    const generation = this.generation;
    const saveAs = this.imageSaveAsState?.(id);
    if (saveAs?.busy) {
      this.report(id, 'Дождитесь завершения команды «Сохранить как» перед вырезанием изображения');
      return;
    }
    const sameContext = () =>
      this.entries.get(id) === entry &&
      this.active === id &&
      this.generation === generation &&
      entry.view.mode === 'visual' &&
      !entry.view.composing &&
      entry.view.pending === null &&
      !this.locked.has(id) &&
      this.imageSaveAsState?.(id)?.generation === saveAs?.generation &&
      this.app.getSnapshot(id)?.edit.stateRevision === frame.state.stateRevision &&
      entry.view.selection.anchor === frame.selection.anchor &&
      entry.view.selection.head === frame.selection.head;
    void this.run(id, async () => {
      const stale = () => this.report(id, 'Выбор изменился; изображение не вырезано');
      if (!sameContext()) return stale();
      const plan = planLinkEdit(this.parse(entry), range, { kind: 'remove-image' });
      if (!plan.ok) {
        this.report(id, 'Нельзя вырезать изображение из этой структуры Markdown');
        return;
      }
      const tx = edit(frame, plan.value.body.changes, plan.value.selection);
      if (!tx.ok) {
        this.report(id, tx.error.message);
        return;
      }
      const image = await assets.resolve(id, owner, relativeUrl);
      if (!sameContext()) return stale();
      if (!image.ok) {
        this.report(id, `Не удалось скопировать изображение: ${image.error.message}`);
        return;
      }
      const copied = await write(image.value);
      if (!sameContext()) return stale();
      if (!copied.ok) {
        this.report(id, copied.error.message);
        return;
      }
      const result = this.command(entry, () => this.app.apply(id, tx.value));
      if (result.ok) entry.instance?.render(result.value);
      else this.report(id, result.error.message);
    });
  }

  private async importImage(
    entry: Entry,
    files: FileList,
    selection: SourceSelection | null,
    appendBlock = false,
  ) {
    const assets = this.assets;
    const id = entry.id;
    if (!assets || this.imports.has(id)) return;
    const saveAs = this.imageSaveAsState?.(id);
    if (saveAs?.busy) {
      this.report(id, 'Дождитесь завершения команды «Сохранить как» перед вставкой изображения');
      return;
    }
    const file = files.item(0);
    if (files.length !== 1 || !file || file.size === 0 || file.size > MAX_ASSET_BYTES) {
      this.report(id, 'Вставьте одно изображение размером до 20 МиБ');
      return;
    }
    if (!selection) {
      this.report(id, 'Не удалось определить место вставки изображения');
      return;
    }
    if (this.active !== id || entry.view.busy || this.locked.has(id)) return;
    const generation = this.generation;
    const initial = this.frame(entry);
    const original = initial.state.document;
    const sameContext = () => {
      const current = this.app.getSnapshot(id)?.edit.document;
      const currentSaveAs = this.imageSaveAsState?.(id);
      return this.entries.get(id) === entry &&
        !currentSaveAs?.busy &&
        currentSaveAs?.generation === saveAs?.generation &&
        generation === this.generation &&
        this.active === id &&
        !this.locked.has(id) &&
        !entry.view.busy &&
        !entry.view.composing &&
        entry.view.pending === null &&
        entry.view.selection.anchor === initial.selection.anchor &&
        entry.view.selection.head === initial.selection.head &&
        current?.sourceRevision === original.sourceRevision
        ? current
        : null;
    };
    const stale = () => this.report(id, 'Место вставки изменилось; повторите вставку изображения');
    const action = (url: string): LinkAction => ({
      kind: 'set-image',
      url,
      alt: 'Изображение',
      appendBlock,
    });
    this.imports.add(id);
    try {
      if (!(await this.flush(id)).ok) return;
      if (!sameContext()) return stale();
      const parsed = this.parse(entry);
      if (!appendBlock && markdownLinkContext(parsed, selection, true)) {
        this.report(id, 'Выберите место вне уже существующего изображения');
        return;
      }
      const preflight = planLinkEdit(parsed, selection, action('image.png'));
      if (!preflight.ok) {
        this.report(id, preflight.error.message);
        return;
      }
      const reader = new FileReader();
      const data = await new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      if (!sameContext()) return stale();
      if (!original.location && !(await this.saveNewImageOwner?.(id))) {
        this.report(id, 'Изображение не вставлено: сначала сохраните Markdown-файл');
        return;
      }
      const owner = sameContext()?.location;
      const ownerKey = JSON.stringify(owner);
      if (!owner || (original.location && JSON.stringify(original.location) !== ownerKey))
        return stale();
      const added = await assets.add(id, owner, {
        fileName: file.name.slice(0, 512),
        mimeType: file.type,
        base64: data.slice(data.indexOf(',') + 1),
      });
      if (JSON.stringify(sameContext()?.location) !== ownerKey) return stale();
      if (!added.ok) {
        this.report(id, added.error.message);
        return;
      }
      const plan = planLinkEdit(parsed, selection, action(added.value.relativeUrl));
      if (!plan.ok) {
        this.report(id, plan.error.message);
        return;
      }
      const tx = edit(this.frame(entry), plan.value.body.changes, plan.value.selection);
      const result = tx.ok ? this.command(entry, () => this.app.apply(id, tx.value)) : tx;
      if (!result.ok) {
        this.report(id, result.error.message);
        return;
      }
      entry.instance?.render(result.value);
      entry.instance?.focus();
    } catch {
      this.report(id, 'Не удалось импортировать изображение');
    } finally {
      this.imports.delete(id);
    }
  }

  private linkOpener: ((id: string, url: string) => Promise<void>) | null = null;
  setLinkOpener(opener: (id: string, url: string) => Promise<void>): void {
    this.linkOpener = opener;
  }
  async prepareLinkDialog(id: string, image = false): Promise<LinkDialogSnapshot | null> {
    const generation = this.generation;
    const flushed = await this.flush(id);
    const entry = this.entry(id);
    if (
      !flushed.ok ||
      !entry ||
      this.active !== id ||
      generation !== this.generation ||
      entry.view.busy ||
      this.locked.has(id)
    )
      return null;
    const parsed = this.parse(entry),
      selection = entry.view.selection;
    const context = markdownLinkContext(parsed, selection, image);
    return {
      id,
      image,
      revision: parsed.sourceRevision,
      stateRevision: this.frame(entry).state.stateRevision,
      owner: JSON.stringify(this.frame(entry).state.document.location),
      generation,
      selection: { ...selection },
      url: context?.url ?? '',
      title: context?.title ?? '',
      label:
        context?.label ??
        mapText(
          parsed.text.slice(
            Math.min(selection.anchor, selection.head),
            Math.max(selection.anchor, selection.head),
          ),
          true,
        ).text,
      reference: context?.reference ?? false,
      existing: !!context,
    };
  }
  async submitLinkDialog(
    snapshot: LinkDialogSnapshot,
    action: LinkAction | TableAction,
  ): Promise<boolean> {
    const flushed = await this.flush(snapshot.id),
      entry = this.entry(snapshot.id);
    if (!entry || !flushed.ok) return false;
    const frame = this.frame(entry);
    if (
      this.active !== snapshot.id ||
      snapshot.generation !== this.generation ||
      frame.state.stateRevision !== snapshot.stateRevision ||
      frame.state.document.sourceRevision !== snapshot.revision ||
      JSON.stringify(frame.state.document.location) !== snapshot.owner ||
      this.locked.has(snapshot.id)
    ) {
      this.report(
        snapshot.id,
        'Документ или вкладка изменились; откройте диалог заново. Введённые параметры сохранены.',
      );
      return false;
    }
    const plan = action.kind.startsWith('table-')
      ? planTableEdit(this.parse(entry), snapshot.selection, action as TableAction)
      : planLinkEdit(this.parse(entry), snapshot.selection, action as LinkAction);
    if (!plan.ok) {
      this.report(snapshot.id, plan.error.message);
      return false;
    }
    const tx = edit(frame, plan.value.body.changes, plan.value.selection);
    const result = tx.ok ? this.command(entry, () => this.app.apply(snapshot.id, tx.value)) : tx;
    if (!result.ok) {
      this.report(snapshot.id, result.error.message);
      return false;
    }
    entry.instance?.render(result.value);
    entry.instance?.focus();
    return true;
  }
  async activateLink(id: string): Promise<void> {
    const generation = this.generation,
      flushed = await this.flush(id),
      entry = this.entry(id);
    if (!entry || !flushed.ok || this.active !== id || generation !== this.generation) return;
    const parsed = this.parse(entry),
      context = markdownLinkContext(parsed, entry.view.selection);
    if (!context) {
      this.report(id, 'Выберите ссылку');
      return;
    }
    const target = classifyMarkdownUrl(context.url);
    if (!target) {
      this.report(id, 'Адрес доступен для копирования, но его открытие запрещено');
      return;
    }
    if (target.kind === 'fragment') {
      const heading = markdownHeadings(parsed).find((heading) => heading.id === target.value);
      if (!heading) {
        this.report(id, 'Заголовок по ссылке не найден');
        return;
      }
      this.select(entry, { anchor: heading.from, head: heading.from });
      return;
    }
    if (!this.linkOpener) {
      this.report(id, 'Открытие ссылок не подключено');
      return;
    }
    await this.linkOpener(id, context.url);
  }
  jumpToFragment(id: string, url: string): void {
    const entry = this.entry(id),
      target = classifyMarkdownUrl(url);
    if (!entry || target?.kind !== 'fragment') return;
    const heading = markdownHeadings(this.parse(entry)).find((h) => h.id === target.value);
    if (!heading) {
      this.report(id, 'Заголовок по ссылке не найден');
      return;
    }
    this.select(entry, { anchor: heading.from, head: heading.from });
  }
  private readonly entries = new Map<string, Entry>();
  private active: string | null = null;
  private generation = 0;
  private locked = new Set<string>();
  constructor(
    private readonly app: DocumentApplication,
    private readonly factory: EditorFactory = sourceEditor,
    private readonly visualFactory: EditorFactory = visualEditor,
    private readonly preparer: typeof prepareMarkdown = prepareMarkdown,
  ) {}
  private entry(id: string): Entry | undefined {
    let entry = this.entries.get(id);
    if (!entry && this.app.getSnapshot(id)) {
      entry = {
        container: null,
        inactive: null,
        preparation: null,
        id,
        listeners: new Set(),
        stop: () => {},
        instance: null,
        element: null,
        dispatching: false,
        view: empty,
        cached: null,
        matches: [],
        parsed: null,
        visualScroll: null,
        sourceScroll: null,
      };
      this.entries.set(id, entry);
      const current = entry;
      entry.stop = this.app.subscribe(id, () => {
        if (!current.dispatching) this.refresh(current);
      });
      this.refresh(entry, false);
    }
    return entry;
  }
  getSnapshot = (id: string): SourceView => this.entry(id)?.view ?? empty;
  focusDocument(id: string): void {
    if (this.active === id) this.entries.get(id)?.instance?.focus();
  }
  async clipboard(
    id: string,
    command: 'copy' | 'cut' | 'paste',
    read: ReadClipboard,
  ): Promise<void> {
    const entry = this.entries.get(id);
    if (this.active !== id || !entry?.instance) return;
    const { busy, composing, editable, pending, selection, markdown } = entry.view;
    if (busy || composing || !editable || pending !== null) return;
    if (command !== 'paste' && selection.anchor === selection.head) return;
    entry.instance.focus();
    const target = document.activeElement;
    if (!target || !entry.element?.contains(target)) return;
    if (command !== 'paste') {
      if (command === 'cut' && entry.instance.cutSelectedImage?.()) return;
      if (command === 'cut') this.app.breakUndoGroup(id);
      document.execCommand(command);
      if (command === 'cut') this.app.breakUndoGroup(id);
      return;
    }

    const snapshot = this.app.getSnapshot(id)?.edit;
    const generation = this.generation;
    const mode = entry.view.mode;
    const result = await read(markdown);
    const current = entry.view;
    if (
      this.generation !== generation ||
      this.app.getSnapshot(id)?.edit.stateRevision !== snapshot?.stateRevision ||
      current.mode !== mode ||
      current.selection.anchor !== selection.anchor ||
      current.selection.head !== selection.head ||
      current.busy ||
      current.composing ||
      !current.editable ||
      current.pending !== null ||
      document.activeElement !== target
    )
      return;
    if (!result.ok) {
      this.report(id, result.error.message);
      return;
    }
    const data = new DataTransfer();
    if (result.value.kind === 'png') {
      data.items.add(
        new File([new Uint8Array(result.value.bytes)], 'clipboard.png', { type: 'image/png' }),
      );
    } else if (result.value.text) data.setData('text/plain', result.value.text);
    else return;
    this.app.breakUndoGroup(id);
    target.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
    this.app.breakUndoGroup(id);
  }
  subscribe = (id: string, listener: () => void): (() => void) => {
    const entry = this.entry(id);
    entry?.listeners.add(listener);
    return () => {
      entry?.listeners.delete(listener);
    };
  };
  synchronize(ids: readonly string[], active: string | null, locked: readonly string[] = []): void {
    if (this.active !== active) {
      const previous = this.active && this.entries.get(this.active);
      if (previous && previous.view.mode === 'source')
        previous.sourceScroll = previous.instance?.getScroll?.() ?? previous.sourceScroll;
      this.generation++;
    }
    this.active = active;
    for (const entry of this.entries.values()) if (entry.id !== active) entry.preparation?.cancel();
    const previous = this.locked;
    this.locked = new Set(locked);
    for (const [id, entry] of this.entries)
      if (!ids.includes(id)) {
        entry.stop();
        entry.instance?.destroy();
        entry.inactive?.instance.destroy();
        entry.listeners.clear();
        this.entries.delete(id);
      }
    for (const entry of this.entries.values())
      if (previous.has(entry.id) !== this.locked.has(entry.id)) this.refresh(entry);
  }
  private frame(entry: Entry): EditorFrame {
    const view = this.app.getSnapshot(entry.id)!;
    return {
      sessionId: entry.id,
      state: view.edit,
      selection: boundedSelection(view.edit.document.text, entry.view.selection),
      editable: !this.locked.has(entry.id),
      canUndo: view.canUndo,
      canRedo: view.canRedo,
      ...(entry.view.mode === 'visual' ? { markdown: this.parse(entry) } : {}),
    };
  }
  private parse(entry: Entry): ParsedMarkdown {
    const document = this.app.getSnapshot(entry.id)!.edit.document;
    if (
      entry.parsed?.sourceRevision !== document.sourceRevision ||
      entry.parsed.text !== document.text
    )
      entry.parsed = parseMarkdown(document.text, document.sourceRevision);
    return entry.parsed;
  }
  private refresh(entry: Entry, render = true): void {
    const session = this.app.getSnapshot(entry.id);
    if (!session || this.entries.get(entry.id) !== entry) return;
    if (entry.view.mode === 'visual') this.parse(entry);
    const cache = JSON.stringify([
      session.edit.document.sourceRevision,
      entry.view.query,
      entry.view.matchCase,
    ]);
    if (cache !== entry.cached) {
      entry.cached = cache;
      entry.matches = findTextMatches(
        session.edit.document.text,
        entry.view.query,
        entry.view.matchCase,
      );
    }
    const text = session.edit.document.text,
      selection = boundedSelection(text, entry.view.selection),
      from = Math.min(selection.anchor, selection.head),
      to = Math.max(selection.anchor, selection.head);
    let markerEnd = from;
    while (markerEnd > 0 && /[ \t]/.test(text[markerEnd - 1]!)) markerEnd--;
    const toolbar =
      entry.parsed?.text === session.edit.document.text &&
      entry.parsed.sourceRevision === session.edit.document.sourceRevision
        ? {
            ...entry.parsed,
            tree: {
              ...entry.parsed.tree,
              children: entry.parsed.tree.children.filter((node) => {
                const range = sourceRange(node);
                if (from !== to) return range.from < to && range.to > from;
                return (
                  range.from <= from &&
                  (range.to >= from ||
                    ((node.type === 'list' || node.type === 'blockquote') && range.to >= markerEnd))
                );
              }),
            },
          }
        : null;
    entry.view = Object.freeze({
      ...entry.view,
      sourceRevision: session.edit.document.sourceRevision,
      table: (() => {
        if (!toolbar) return null;
        const context = tableContext(toolbar, selection);
        return context
          ? {
              row: context.row,
              column: context.column,
              rows: context.table.children.length - 1,
              columns: context.table.children[0]!.children.length,
              alignment: context.table.align?.[context.column] ?? null,
            }
          : null;
      })(),
      markdown: session.edit.document.format === 'markdown',
      block: (() => {
        if (!toolbar) return null;
        const block = toolbar.tree.children.find(
          (n) => sourceRange(n).from <= from && sourceRange(n).to >= to,
        );
        return block?.type === 'code'
          ? 'code'
          : block?.type === 'thematicBreak'
            ? 'rule'
            : !block || block.type === 'paragraph' || block.type === 'heading'
              ? 'text'
              : 'protected';
      })(),
      containers: toolbar
        ? Object.fromEntries(
            (['quote', 'bullet', 'ordered', 'task', 'indent', 'outdent'] as const).map((key) => {
              const active =
                key === 'indent' || key === 'outdent'
                  ? false
                  : containerState(toolbar, selection, key);
              return [key, { active, reason: containerActionReason(toolbar, selection, key) }];
            }),
          )
        : {},
      inline: Object.freeze(
        Object.fromEntries(
          (['strong', 'emphasis', 'strike', 'code'] as const).map((style) => [
            style,
            toolbar ? markdownStyleState(toolbar, selection, style) : undefined,
          ]),
        ) as Record<InlineStyle, boolean | 'mixed' | undefined>,
      ),
      editable: !this.locked.has(entry.id),
      selection,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      matches: entry.matches.length,
      current: entry.matches.findIndex((match) => match.from === from && match.to === to) + 1,
    });
    if (render && !entry.dispatching) entry.instance?.render(this.frame(entry));
    for (const listener of [...entry.listeners]) {
      try {
        listener();
      } catch {
        /* Изоляция UI. */
      }
    }
  }
  private command(
    entry: Entry,
    action: () => ReturnType<DocumentApplication['apply']>,
  ): Result<EditorFrame, CommandError> {
    if (this.locked.has(entry.id))
      return {
        ok: false,
        error: { code: 'busy', message: 'Документ закрывается', retryable: false },
      };
    entry.dispatching = true;
    try {
      const result = action();
      if (!result.ok) return result;
      if (entry.view.mode === 'visual' && entry.parsed) {
        const document = this.app.getSnapshot(entry.id)!.edit.document;
        entry.parsed = incrementalMarkdown(entry.parsed, document.text, document.sourceRevision);
      }
      entry.view = { ...entry.view, selection: result.value.selection, error: null, pending: null };
      this.refresh(entry, false);
      return { ok: true, value: this.frame(entry) };
    } finally {
      entry.dispatching = false;
    }
  }
  private host(entry: Entry): EditorHost {
    const assets = this.assets;
    return {
      ...(assets && entry.view.markdown
        ? {
            importImage: (files, selection, appendBlock) =>
              void this.importImage(entry, files, selection, appendBlock),
            resolveImage: (owner, url) => assets.resolve(entry.id, owner, url),
            cutImage: (url, range) => this.cutImage(entry, url, range),
          }
        : {}),
      dispatch: (tx) => this.command(entry, () => this.app.apply(entry.id, tx)),
      undo: () => this.command(entry, () => this.app.undo(entry.id)),
      redo: () => this.command(entry, () => this.app.redo(entry.id)),
      selectionChanged: (selection) => {
        entry.view = { ...entry.view, selection };
        this.app.setSelection(entry.id, selection);
        this.refresh(entry, false);
      },
      compositionChanged: (composing) => {
        entry.view = { ...entry.view, composing };
        this.refresh(entry, false);
      },
      reportError: (error, pending) => {
        entry.view = { ...entry.view, error: error.message, pending };
        this.refresh(entry, false);
      },
      requestSource: (selection) => {
        this.app.setSelection(entry.id, selection);
        entry.view = { ...entry.view, selection };
        this.refresh(entry, false);
        void this.switchMode(entry.id, 'source');
      },
      scrollChanged: (mode, position) => {
        if (entry.view.mode !== mode || this.active !== entry.id) return;
        if (mode === 'visual') entry.visualScroll = position;
        else entry.sourceScroll = position;
      },
    };
  }
  mount(id: string, element: HTMLElement): void {
    const entry = this.entry(id);
    if (!entry) return;
    this.detach(id);
    entry.element = element;
    entry.container = this.modeContainer(element, entry.view.mode);
    entry.instance = (entry.view.mode === 'visual' ? this.visualFactory : this.factory).mount(
      entry.container ?? element,
      this.host(entry),
      this.frame(entry),
    );
    if (entry.view.mode === 'visual' && entry.visualScroll)
      entry.instance.setScroll?.(entry.visualScroll);
    if (entry.view.mode === 'source' && entry.sourceScroll)
      entry.instance.setScroll?.(entry.sourceScroll);
  }
  private modeContainer(element: HTMLElement, mode: EditorMode): HTMLElement | null {
    if (!element.ownerDocument) return null;
    element.style.position = 'relative';
    const container = element.ownerDocument.createElement('div');
    container.className = 'editor-mode-cache';
    container.dataset['mode'] = mode;
    element.appendChild(container);
    return container;
  }
  private showContainer(container: HTMLElement, visible: boolean): void {
    container.inert = !visible;
    container.style.visibility = visible ? '' : 'hidden';
    container.style.position = visible ? '' : 'absolute';
    container.style.inset = visible ? '' : '0';
    container.style.width = visible ? '' : '100%';
    if (visible) container.removeAttribute('aria-hidden');
    else container.setAttribute('aria-hidden', 'true');
  }
  private setMode(entry: Entry, mode: EditorMode): void {
    if (entry.view.mode === mode || !entry.view.markdown) return;
    if (entry.view.mode === 'source')
      entry.sourceScroll = entry.instance?.getScroll?.() ?? entry.sourceScroll;
    this.generation++;
    if (mode === 'visual') this.parse(entry); // Подготовка до уничтожения старого движка.
    const element = entry.element;
    const restored = entry.inactive?.mode === mode ? entry.inactive : null;
    entry.inactive = null;
    if (entry.container && entry.instance) {
      entry.instance.setVisible?.(false);
      this.showContainer(entry.container, false);
      entry.inactive = {
        mode: entry.view.mode,
        instance: entry.instance,
        container: entry.container,
      };
    } else entry.instance?.destroy();
    entry.instance = null;
    entry.container = null;
    entry.view = { ...entry.view, mode };
    try {
      if (element && restored) {
        this.showContainer(restored.container, true);
        entry.container = restored.container;
        entry.instance = restored.instance;
        entry.instance.render(this.frame(entry));
        entry.instance.setVisible?.(true);
      } else if (element) {
        entry.container = this.modeContainer(element, mode);
        entry.instance = (mode === 'visual' ? this.visualFactory : this.factory).mount(
          entry.container ?? element,
          this.host(entry),
          this.frame(entry),
        );
      }
    } catch {
      entry.view = {
        ...entry.view,
        mode: 'source',
        error: 'Не удалось подготовить визуальный режим; исходник сохранён',
      };
      if (element)
        if (entry.inactive?.mode === 'source') {
          entry.container?.remove();
          entry.container = entry.inactive.container;
          this.showContainer(entry.container, true);
          entry.instance = entry.inactive.instance;
          entry.inactive = null;
          entry.instance.render(this.frame(entry));
        } else entry.instance = this.factory.mount(element, this.host(entry), this.frame(entry));
    }
    this.refresh(entry, false);
  }
  private switchViewport(entry: Entry, mode: EditorMode): void {
    const anchor = entry.view.mode !== mode ? entry.instance?.getScrollAnchor?.() : undefined;
    this.setMode(entry, mode);
    entry.instance?.focus();
    if (anchor !== undefined) entry.instance?.setScrollAnchor?.(anchor);
  }
  switchMode(id: string, mode: EditorMode): Promise<void> {
    if (mode === 'source') return this.run(id, (entry) => this.switchViewport(entry, mode));
    return this.run(id, async (entry) => {
      if (mode === 'visual') {
        const document = this.app.getSnapshot(id)!.edit.document;
        if (
          entry.parsed?.sourceRevision !== document.sourceRevision ||
          entry.parsed.text !== document.text
        ) {
          const generation = this.generation;
          const preparation = this.preparer(
            document.text,
            document.sourceRevision,
            id + ':' + generation + ':' + document.sourceRevision,
          );
          entry.preparation = preparation;
          entry.view = { ...entry.view, preparing: true };
          this.refresh(entry, false);
          try {
            const parsed = await preparation.result;
            const current = this.app.getSnapshot(id)?.edit.document;
            if (
              entry.preparation !== preparation ||
              generation !== this.generation ||
              this.active !== id ||
              !current ||
              current.text !== document.text ||
              current.sourceRevision !== document.sourceRevision
            )
              return;
            entry.parsed = parsed;
          } catch (error) {
            if (entry.preparation !== preparation || generation !== this.generation) return;
            throw error;
          } finally {
            if (entry.preparation === preparation) entry.preparation = null;
            entry.view = { ...entry.view, preparing: false };
          }
        }
      }
      this.switchViewport(entry, mode);
    });
  }
  cancelPreparation(id: string): void {
    const entry = this.entries.get(id);
    const preparation = entry?.preparation;
    if (!entry || !preparation) return;
    entry.preparation = null;
    preparation.cancel();
    entry.view = { ...entry.view, preparing: false, error: null };
    this.refresh(entry, false);
  }
  format(
    id: string,
    action:
      | BasicMarkdownAction
      | ContainerAction
      | TableAction
      | CodeAction
      | LinkAction
      | { readonly kind: 'toggle-inline'; readonly style: InlineStyle },
    expectedRevision?: number,
  ): Promise<void> {
    const requested = { ...action };
    return this.run(id, (entry) => {
      if (!entry.view.markdown) return;
      const parsed = this.parse(entry),
        frame = this.frame(entry);
      if (expectedRevision !== undefined && parsed.sourceRevision !== expectedRevision) {
        this.report(id, 'Документ изменился, откройте диалог таблицы заново');
        return;
      }
      const chosen: BasicMarkdownAction | ContainerAction | TableAction | CodeAction | LinkAction =
        requested.kind === 'toggle-inline'
          ? {
              kind: 'inline',
              style: requested.style,
              enabled: markdownStyleState(parsed, frame.selection, requested.style) !== true,
            }
          : requested;
      const codeBody = parsed.tree.children.some(
        (node) =>
          node.type === 'code' &&
          sourceRange(node).from <= Math.min(frame.selection.anchor, frame.selection.head) &&
          sourceRange(node).to >= Math.max(frame.selection.anchor, frame.selection.head),
      );
      const plan = ['set-link', 'remove-link', 'set-image', 'remove-image'].includes(chosen.kind)
        ? planLinkEdit(parsed, frame.selection, chosen as LinkAction)
        : chosen.kind === 'inline' || chosen.kind === 'heading'
          ? planBasicMarkdown(parsed, frame.selection, chosen, entry.view.mode === 'visual')
          : ((chosen.kind === 'replace-text' || chosen.kind === 'insert-text') && codeBody) ||
              [
                'insert-code-block',
                'remove-code-block',
                'set-code-language',
                'thematic-break-insert',
                'thematic-break-remove',
              ].includes(chosen.kind)
            ? planCodeEdit(parsed, frame.selection, chosen as CodeAction)
            : chosen.kind.startsWith('table-') || chosen.kind === 'replace-text'
              ? planTableEdit(parsed, frame.selection, chosen as TableAction)
              : planContainerEdit(parsed, frame.selection, chosen as ContainerAction);
      if (!plan.ok) {
        this.report(id, plan.error.message);
        return;
      }
      const tx = edit(frame, plan.value.body.changes, plan.value.selection);
      const result = tx.ok ? this.command(entry, () => this.app.apply(id, tx.value)) : tx;
      if (result.ok) {
        entry.instance?.render(result.value);
        entry.instance?.focus();
      } else this.report(id, result.error.message);
    });
  }
  detach(id: string): void {
    const entry = this.entries.get(id);
    if (entry) {
      const visual =
        entry.view.mode === 'visual'
          ? entry.instance
          : entry.inactive?.mode === 'visual'
            ? entry.inactive.instance
            : null;
      if (entry.element?.isConnected)
        entry.visualScroll = visual?.getScroll?.() ?? entry.visualScroll;
      entry.inactive?.instance.destroy();
      entry.inactive?.container.remove();
      entry.container?.remove();
      entry.container = null;
      entry.inactive = null;
      entry.instance?.destroy();
      entry.instance = null;
      entry.element = null;
    }
  }
  async flush(id: string): Promise<Result<void, CommandError>> {
    const entry = this.entry(id);
    if (!entry) return cancelled();
    const result = await entry.instance?.flush();
    if (this.entries.get(id) !== entry || !this.app.getSnapshot(id)) return cancelled();
    if (result && !result.ok) {
      entry.view = { ...entry.view, error: result.error.message };
      this.refresh(entry, false);
      return result;
    }
    if (entry.view.pending !== null)
      return {
        ok: false,
        error: {
          code: 'busy',
          message: 'Сначала разрешите неподтверждённый ввод',
          retryable: false,
        },
      };
    this.app.breakUndoGroup(id);
    return { ok: true, value: undefined };
  }
  hasPending(): boolean {
    return [...this.entries.values()].some(
      (entry) => entry.view.composing || entry.view.pending !== null,
    );
  }
  report(id: string, message: string): void {
    const entry = this.entry(id);
    if (entry) {
      entry.view = { ...entry.view, error: message };
      this.refresh(entry, false);
    }
  }
  discardPending(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const element = entry.element;
    this.detach(id);
    entry.view = { ...entry.view, composing: false, error: null, pending: null };
    this.app.breakUndoGroup(id);
    this.refresh(entry, false);
    if (element) this.mount(id, element);
  }
  dismissError(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.view.pending !== null) return;
    entry.view = { ...entry.view, error: null };
    this.refresh(entry, false);
  }
  setSearch(
    id: string,
    changes: Partial<
      Pick<SourceView, 'searchOpen' | 'replaceOpen' | 'query' | 'replacement' | 'matchCase'>
    >,
  ): void {
    const entry = this.entry(id);
    if (!entry) return;
    entry.view = { ...entry.view, ...changes };
    this.app.breakUndoGroup(id);
    this.refresh(entry, false);
  }
  private async run(id: string, action: (entry: Entry) => void | Promise<void>): Promise<void> {
    const entry = this.entry(id);
    if (!entry || entry.view.busy || this.locked.has(id)) return;
    const generation = this.generation;
    entry.view = { ...entry.view, busy: true };
    this.refresh(entry, false);
    try {
      const flushed = await this.flush(id);
      if (
        !flushed.ok ||
        this.active !== id ||
        this.generation !== generation ||
        this.locked.has(id)
      )
        return;
      const completion = action(entry);
      if (completion) await completion;
    } catch {
      this.report(id, 'Не удалось выполнить команду редактора; исходный текст сохранён');
    } finally {
      if (this.entries.get(id) === entry) {
        entry.view = { ...entry.view, busy: false };
        this.refresh(entry, false);
      }
    }
  }
  history(id: string, redo = false): Promise<void> {
    return this.run(id, (entry) => {
      const result = this.command(entry, () => (redo ? this.app.redo(id) : this.app.undo(id)));
      if (result.ok) entry.instance?.render(result.value);
      else this.report(id, result.error.message);
    });
  }
  async restoreSnapshot(
    id: string,
    snapshot: DocumentSnapshot,
    expectedRevision: number,
    stillCurrent: () => boolean,
  ): Promise<void> {
    const entry = this.entry(id);
    if (!entry || entry.view.busy || this.locked.has(id)) return;
    const generation = this.generation;
    const location = JSON.stringify(this.app.getSnapshot(id)?.edit.document.location);
    entry.view = { ...entry.view, busy: true };
    this.refresh(entry, false);
    try {
      const flushed = await this.flush(id);
      const state = this.app.getSnapshot(id)?.edit;
      if (
        !flushed.ok ||
        !state ||
        this.active !== id ||
        generation !== this.generation ||
        this.locked.has(id) ||
        state.stateRevision !== expectedRevision ||
        JSON.stringify(state.document.location) !== location ||
        !stillCurrent()
      ) {
        if (flushed.ok) this.report(id, 'Документ или выбор изменился; повторите восстановление');
        return;
      }
      const frame = this.frame(entry);
      const result = this.command(entry, () =>
        this.app.apply(id, {
          documentId: state.document.id,
          baseStateRevision: state.stateRevision,
          body: {
            changes: [{ from: 0, to: state.document.text.length, insert: snapshot.text }],
            fileMetadata: snapshot.fileMetadata,
          },
          selectionBefore: frame.selection,
          selectionAfter: boundedSelection(snapshot.text, frame.selection),
          groupId: null,
        }),
      );
      if (result.ok) entry.instance?.render(result.value);
      else this.report(id, result.error.message);
    } finally {
      if (this.entries.get(id) === entry) {
        entry.view = { ...entry.view, busy: false };
        this.refresh(entry, false);
      }
    }
  }
  changeMetadata(id: string, metadata: FileMetadata): Promise<void> {
    const value = { encoding: metadata.encoding, bom: metadata.bom };
    return this.run(id, (entry) => {
      const frame = this.frame(entry);
      const result = this.command(entry, () =>
        this.app.apply(id, {
          documentId: frame.state.document.id,
          baseStateRevision: frame.state.stateRevision,
          body: { changes: [], fileMetadata: value },
          selectionBefore: frame.selection,
          selectionAfter: frame.selection,
          groupId: null,
        }),
      );
      if (result.ok) entry.instance?.render(result.value);
      else this.report(id, result.error.message);
    });
  }
  selectAll(id: string): Promise<void> {
    return this.run(id, (entry) =>
      this.select(entry, { anchor: 0, head: this.app.getSnapshot(id)!.edit.document.text.length }),
    );
  }
  private select(entry: Entry, selection: SourceSelection): void {
    if (entry.view.mode === 'visual' && !markdownVisibleSelection(this.parse(entry), selection))
      this.setMode(entry, 'source');
    this.app.setSelection(entry.id, selection);
    entry.view = { ...entry.view, selection };
    this.refresh(entry);
    entry.instance?.focus();
  }
  private next(entry: Entry, backwards: boolean): void {
    if (!entry.matches.length) return;
    const selected = entry.view.current - 1,
      selection = entry.view.selection;
    let index =
      selected >= 0
        ? (selected + (backwards ? -1 : 1) + entry.matches.length) % entry.matches.length
        : backwards
          ? entry.matches
              .map((match) => match.to <= Math.min(selection.anchor, selection.head))
              .lastIndexOf(true)
          : entry.matches.findIndex(
              (match) => match.from >= Math.max(selection.anchor, selection.head),
            );
    if (index < 0) index = backwards ? entry.matches.length - 1 : 0;
    const match = entry.matches[index]!;
    this.select(entry, { anchor: match.from, head: match.to });
    entry.instance?.revealSelection?.();
  }
  find(id: string, backwards = false): Promise<void> {
    return this.run(id, (entry) => this.next(entry, backwards));
  }
  replace(id: string, all = false): Promise<void> {
    return this.run(id, (entry) => {
      this.setMode(entry, 'source');
      const selected = entry.view.current - 1;
      if (!all && selected < 0) {
        this.next(entry, false);
        return;
      }
      const matches = all ? entry.matches : entry.matches.slice(selected, selected + 1);
      if (!matches.length) return;
      const frame = this.frame(entry),
        changes = replacementChanges(frame.state.document.text, matches, entry.view.replacement);
      const last = changes[changes.length - 1]!,
        end =
          last.from +
          changes
            .slice(0, -1)
            .reduce(
              (delta, change) => delta + change.insert.length - (change.to - change.from),
              0,
            ) +
          last.insert.length;
      const tx = edit(frame, changes, { anchor: end, head: end });
      const result = tx.ok ? this.command(entry, () => this.app.apply(id, tx.value)) : tx;
      if (result.ok) {
        entry.instance?.render(result.value);
        entry.instance?.focus();
      } else this.report(id, result.error.message);
    });
  }
  destroy(): void {
    this.synchronize([], null);
  }
}
