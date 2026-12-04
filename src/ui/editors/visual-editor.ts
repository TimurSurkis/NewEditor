import {
  EditorState,
  Selection,
  TextSelection,
  NodeSelection,
  AllSelection,
} from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import {
  planCodeEdit,
  planParagraphEdit,
  parseMarkdown,
  planLinkEdit,
  planContainerEdit,
  planTableEdit,
  visualInsert,
} from '../../formats';
import type { StructuralAction } from '../../formats';
import type { CommandError } from '../../application';
import type { Result, TextChange } from '../../core';
import { preferredLineEnding } from '../../core';
import type { EditorFactory, EditorFrame, EditorHost, EditorInstance } from './contracts';
import { Composition } from './composition';
import { boundedSelection, edit } from './transaction';
import { toSource, toVisual, visualProjection, incrementalProjection } from './visual-projection';
import type { Projection } from './visual-projection';
import { ImagePreviews } from './image-previews';

class VisualEditor implements EditorInstance {
  private frame: EditorFrame;
  private projection: Projection;
  private readonly view: EditorView;
  private readonly composition: Composition;
  private readonly previews: ImagePreviews | null;
  private compositionProjection: Projection | null = null;
  private ended = false;
  private animation = 0;
  private endPending = false;
  constructor(
    element: HTMLElement,
    private readonly host: EditorHost,
    initial: EditorFrame,
  ) {
    this.frame = initial;
    this.projection = visualProjection(
      initial.state.document.text,
      initial.state.document.sourceRevision,
      initial.markdown,
    );
    this.composition = new Composition(host);
    this.previews = host.resolveImage ? new ImagePreviews(host.resolveImage) : null;
    this.view = new EditorView(element, {
      state: EditorState.create({ doc: this.projection.doc }),
      attributes: {
        'aria-label': 'Визуальный редактор',
        role: 'textbox',
        'aria-multiline': 'true',
      },
      editable: () => this.frame.editable,
      ...(this.previews
        ? {
            nodeViews: { image: (node) => this.previews!.nodeView(node, element.ownerDocument) },
          }
        : {}),
      handleTextInput: (_view, from, to, text) => {
        if (this.composition.error) return true;
        if (this.composition.active) return false;
        this.insertText(from, to, text);
        return true;
      },
      handleKeyDown: (_view, event) => {
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          !event.shiftKey &&
          !event.isComposing &&
          (event.key.toLowerCase() === 'x' || event.code === 'KeyX') &&
          this.cutSelectedImage()
        )
          return true;
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          (event.key.toLowerCase() === 'a' || event.code === 'KeyA')
        ) {
          if (!this.composition.active && !this.composition.error)
            this.view.dispatch(
              this.view.state.tr.setSelection(new AllSelection(this.view.state.doc)),
            );
          return true;
        }
        if (
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          (['z', 'y'].includes(event.key.toLowerCase()) || ['KeyZ', 'KeyY'].includes(event.code))
        ) {
          if (!this.composition.active && !this.composition.error) {
            const result =
              event.key.toLowerCase() === 'y' || event.code === 'KeyY' || event.shiftKey
                ? host.redo()
                : host.undo();
            if (result.ok) this.render(result.value);
            else host.reportError(result.error, null);
          }
          return true;
        }
        if (
          this.composition.error &&
          [
            'Enter',
            'Backspace',
            'Delete',
            'Tab',
            'ArrowLeft',
            'ArrowRight',
            'ArrowUp',
            'ArrowDown',
          ].includes(event.key)
        )
          return true;
        if (
          event.key === 'Enter' &&
          !this.composition.active &&
          !event.isComposing &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          const selection = this.view.state.selection;
          if (this.tableNavigation(false)) return true;
          if (this.codeSelection(selection.from, selection.to))
            this.replace(selection.from, selection.to, '\n');
          else this.paragraph({ kind: event.shiftKey ? 'hard-break' : 'split-block' });
          return true;
        }
        const selection = this.view.state.selection;
        if (
          !this.composition.active &&
          !event.isComposing &&
          ['Backspace', 'Delete'].includes(event.key) &&
          selection instanceof NodeSelection &&
          ['rule', 'image'].includes(selection.node.type.name)
        ) {
          const at = toSource(this.projection, selection.from);
          const sourceSelection = { anchor: at, head: at };
          const plan =
            selection.node.type.name === 'image'
              ? planLinkEdit(this.projection.parsed, sourceSelection, { kind: 'remove-image' })
              : planCodeEdit(this.projection.parsed, sourceSelection, {
                  kind: 'thematic-break-remove',
                });
          if (plan.ok) {
            const tx = edit(this.frame, plan.value.body.changes, plan.value.selection, null);
            const result = tx.ok ? this.host.dispatch(tx.value) : tx;
            if (result.ok) this.render(result.value);
            else this.host.reportError(result.error, null);
          } else this.host.reportError({ ...plan.error, retryable: false }, null);
          return true;
        }
        if (
          !this.composition.active &&
          !event.isComposing &&
          !selection.empty &&
          ['Backspace', 'Delete'].includes(event.key)
        ) {
          this.replace(selection.from, selection.to, '');
          return true;
        }
        if (
          event.key === 'Tab' &&
          !this.composition.active &&
          !event.isComposing &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          if (this.tableNavigation(event.shiftKey)) return true;
          if (this.codeSelection(selection.from, selection.to))
            this.replace(selection.from, selection.to, '  ');
          else this.paragraph({ kind: event.shiftKey ? 'outdent-list' : 'indent-list' });
          return true;
        }
        if (
          !this.composition.active &&
          !event.isComposing &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          selection.empty &&
          ((event.key === 'Backspace' && selection.$from.parentOffset === 0) ||
            (event.key === 'Delete' &&
              selection.$from.parentOffset === selection.$from.parent.content.size))
        ) {
          const backward = event.key === 'Backspace';
          const caret = selection.$from;
          if (
            caret.depth !== 1 ||
            caret.index(0) !== (backward ? 0 : this.view.state.doc.childCount - 1)
          )
            this.paragraph({ kind: backward ? 'join-backward' : 'join-forward' });
          return true;
        }
        return false;
      },
      handleDoubleClickOn: (_view, _position, node, _nodePosition, event) => {
        if (node.type.name === 'opaque' || node.type.name === 'opaque_inline') {
          event.preventDefault();
          const from = Number(node.attrs['from']);
          host.requestSource({ anchor: from, head: from });
          return true;
        }
        return false;
      },
      handleDOMEvents: {
        paste: (_view, event) => {
          event.preventDefault();
          this.transferText(event.clipboardData);
          return true;
        },
        drop: (_view, event) => {
          event.preventDefault();
          this.transferText(event.dataTransfer, event);
          return true;
        },
        cut: (_view, event) => {
          if (this.composition.error) {
            event.preventDefault();
            return true;
          }
          if (this.composition.active) {
            event.preventDefault();
            return true;
          }
          const selection = this.view.state.selection;
          if (this.cutSelectedImage()) {
            event.preventDefault();
            return true;
          }
          let opaque = false;
          let image = false;
          this.view.state.doc.nodesBetween(selection.from, selection.to, (node) => {
            if (node.type.name.startsWith('opaque')) opaque = true;
            if (node.type.name === 'image') image = true;
          });
          if (!opaque && !this.composition.error) {
            if (
              selection.from === 0 &&
              selection.to === this.view.state.doc.content.size &&
              event.clipboardData
            ) {
              event.preventDefault();
              event.clipboardData.setData(
                'text/plain',
                this.view.state.doc.textBetween(
                  0,
                  this.view.state.doc.content.size,
                  '\n\n',
                  (node) =>
                    node.type.name === 'image'
                      ? String(node.attrs['alt'] ?? '')
                      : node.type.name === 'rule'
                        ? '---'
                        : '',
                ),
              );
              this.replace(selection.from, selection.to, '');
              return true;
            }
            if (image) {
              event.preventDefault();
              this.host.reportError(
                {
                  code: 'unsupported',
                  message: 'Для вырезания изображения выделите его отдельно',
                  retryable: false,
                },
                null,
              );
              return true;
            }
            return false;
          }
          event.preventDefault();
          this.host.reportError(
            {
              code: 'unsupported',
              message: 'Вырезание защищённой разметки требует исходный режим',
              retryable: false,
            },
            null,
          );
          return true;
        },
        mousedown: (_view, event) => {
          const target =
            event.target instanceof Element
              ? event.target.closest<HTMLElement>('[data-opaque]')
              : null;
          if (!target) return false;
          event.preventDefault();
          if (this.composition.active || this.composition.error) return true;
          const span = this.projection.spans.find(
            (item) => !item.map && item.from === Number(target.dataset['sourceFrom']),
          );
          if (!span) return true;
          if (event.detail >= 2) this.host.requestSource({ anchor: span.from, head: span.from });
          else {
            this.view.dispatch(
              this.view.state.tr.setSelection(
                NodeSelection.create(this.projection.doc, span.pmFrom),
              ),
            );
            this.view.focus();
          }
          return true;
        },
        beforeinput: (_view, event) => {
          if (this.composition.error) {
            event.preventDefault();
            return true;
          }
          if (
            event instanceof InputEvent &&
            event.inputType.startsWith('delete') &&
            !event.isComposing &&
            !this.composition.active &&
            !this.view.state.selection.empty
          ) {
            event.preventDefault();
            this.replace(this.view.state.selection.from, this.view.state.selection.to, '');
            return true;
          }
          if (
            event instanceof InputEvent &&
            !event.isComposing &&
            !this.composition.active &&
            ['insertParagraph', 'insertLineBreak'].includes(event.inputType)
          ) {
            event.preventDefault();
            const selection = this.view.state.selection;
            if (this.tableNavigation(false)) return true;
            if (this.codeSelection(selection.from, selection.to))
              this.replace(selection.from, selection.to, '\n');
            else
              this.paragraph({
                kind: event.inputType === 'insertParagraph' ? 'split-block' : 'hard-break',
              });
            return true;
          }
          if (
            event instanceof InputEvent &&
            event.inputType === 'insertText' &&
            event.data !== null &&
            !event.isComposing &&
            !this.composition.active &&
            !this.composition.error
          ) {
            event.preventDefault();
            this.insertText(
              this.view.state.selection.from,
              this.view.state.selection.to,
              event.data,
            );
            return true;
          }
          return false;
        },
        compositionstart: (_view, event) => {
          if (this.endPending) {
            cancelAnimationFrame(this.animation);
            this.commitComposition();
          }
          if (this.composition.error) {
            event.preventDefault();
            return true;
          }
          this.composition.begin(this.frame);
          this.compositionProjection ??= this.projection;
          return false;
        },
        compositionend: () => {
          if (this.composition.error) return true;
          this.endPending = true;
          this.animation = requestAnimationFrame(() => {
            this.animation = requestAnimationFrame(() => this.commitComposition());
          });
          return false;
        },
        click: (_view, event) => {
          const target = event.target;
          const image = target instanceof Element ? target.closest('[data-image-alt]') : null;
          if (image && !this.composition.active && !this.composition.error) {
            const at = this.view.posAtDOM(image, 0, -1);
            if (this.view.state.doc.nodeAt(at)?.type.name === 'image') {
              event.preventDefault();
              this.view.focus();
              this.view.dispatch(
                this.view.state.tr.setSelection(NodeSelection.create(this.view.state.doc, at)),
              );
              return true;
            }
          }
          if (target instanceof HTMLInputElement && target.dataset['taskKey'] !== undefined) {
            event.preventDefault();
            if (this.composition.active || this.composition.error) return true;
            const from = this.projection.tasks[Number(target.dataset['taskKey'])];
            if (from === undefined) return true;
            const plan = planContainerEdit(
              this.projection.parsed,
              { anchor: from, head: from },
              { kind: 'set-task', checked: target.checked },
            );
            const tx = plan.ok
              ? edit(this.frame, plan.value.body.changes, this.frame.selection)
              : { ok: false as const, error: { ...plan.error, retryable: false } };
            const result = tx.ok ? this.host.dispatch(tx.value) : tx;
            if (result.ok) this.render(result.value);
            else host.reportError(result.error, null);
            return true;
          }
          if (target instanceof Element && target.closest('a')) {
            event.preventDefault();
            return true;
          }
          return false;
        },
      },
      dispatchTransaction: (transaction) => {
        if (this.composition.error) {
          return;
        }
        if (this.composition.active) {
          this.view.updateState(this.view.state.apply(transaction));
          return;
        }
        if (transaction.docChanged) {
          const result = this.commitDocument(this.frame, this.projection, transaction.doc);
          this.view.updateState(this.view.state.apply(transaction));
          if (result.ok) this.render(result.value);
          else {
            this.composition.error = result.error;
            host.reportError(result.error, transaction.doc.textContent);
          }
        } else {
          this.view.updateState(this.view.state.apply(transaction));
          const selection = transaction.selection;
          const selected =
            selection instanceof AllSelection
              ? { anchor: 0, head: this.frame.state.document.text.length }
              : selection instanceof NodeSelection && selection.node.type.name === 'image'
                ? {
                    anchor: Number(selection.node.attrs['from']),
                    head: Number(selection.node.attrs['to']),
                  }
                : boundedSelection(this.frame.state.document.text, {
                    anchor: toSource(
                      this.projection,
                      transaction.selection.anchor,
                      transaction.selection.anchor <= transaction.selection.head ? 1 : -1,
                    ),
                    head: toSource(
                      this.projection,
                      transaction.selection.head,
                      transaction.selection.empty
                        ? 1
                        : transaction.selection.anchor <= transaction.selection.head
                          ? -1
                          : 1,
                    ),
                  });
          this.frame = { ...this.frame, selection: selected };
          host.selectionChanged(selected);
        }
      },
    });
    this.view.dom.addEventListener('scroll', this.onScroll);
    this.render(initial);
  }
  private transferText(data: DataTransfer | null, drop?: DragEvent): void {
    if (!this.frame.editable || this.composition.active || this.composition.error) return;
    if (data?.files.length) {
      if (this.host.importImage) {
        if (!drop) {
          this.host.importImage(data.files, this.frame.selection);
          return;
        }
        const lastBlock = this.view.dom.lastElementChild;
        if (lastBlock && drop.clientY > lastBlock.getBoundingClientRect().bottom) {
          const end = this.frame.state.document.text.length;
          this.host.importImage(data.files, { anchor: end, head: end }, true);
          return;
        }
        const hit = this.view.posAtCoords({ left: drop.clientX, top: drop.clientY });
        const target = drop.target;
        if (target instanceof Element && target.closest('[data-opaque], pre')) {
          this.host.reportError(
            {
              code: 'unsupported',
              message: 'В код или защищённую разметку нельзя вставить изображение',
              retryable: false,
            },
            null,
          );
          return;
        }
        const span =
          hit &&
          this.projection.spans.find(
            (span) => span.editable && span.pmFrom <= hit.pos && hit.pos <= span.pmTo,
          );
        const offset = hit && span ? toSource(this.projection, hit.pos) : null;
        if (offset === null)
          this.host.reportError(
            {
              code: 'unsupported',
              message: 'Перетащите изображение на текст, пустую строку или под последний блок',
              retryable: false,
            },
            null,
          );
        else this.host.importImage(data.files, { anchor: offset, head: offset });
        return;
      }
      const error: CommandError = {
        code: 'unsupported',
        message: 'Вставка файлов недоступна на стенде',
        retryable: false,
      };
      this.composition.error = error;
      this.host.reportError(error, Array.from(data.files, (file) => file.name).join('\n'));
      return;
    }
    if (!data?.types.includes('text/plain')) {
      const error: CommandError = {
        code: 'unsupported',
        message: 'HTML не вставляется без безопасного текстового представления',
        retryable: false,
      };
      this.composition.error = error;
      this.host.reportError(error, data?.getData('text/html') ?? '');
      return;
    }
    const text = data.getData('text/plain');
    if (!text) return;
    const selection = this.view.state.selection;
    this.insertText(selection.from, selection.to, text);
  }
  private codeSelection(from: number, to: number): boolean {
    return this.projection.spans.some(
      (span) => span.context === 'code' && span.pmFrom <= from && span.pmTo >= to,
    );
  }
  private tableNavigation(backwards: boolean): boolean {
    const selection = this.view.state.selection;
    if (selection.$from.parent.type.name !== 'table_cell') return false;
    if (!this.frame.editable || this.composition.active || this.composition.error) return true;
    const cells: number[] = [];
    let tableStart = 0;
    for (let depth = selection.$from.depth; depth > 0; depth--)
      if (selection.$from.node(depth).type.name === 'table')
        tableStart = selection.$from.before(depth);
    const table = this.view.state.doc.nodeAt(tableStart)!;
    table.descendants((node, pos) => {
      if (node.type.name === 'table_cell') cells.push(tableStart + pos + 2);
    });
    const current = cells.indexOf(selection.$from.start());
    const next = cells[current + (backwards ? -1 : 1)];
    if (next !== undefined) {
      this.view.dispatch(
        this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, next)),
      );
    } else if (backwards) {
      if (tableStart > 0)
        this.view.dispatch(
          this.view.state.tr.setSelection(
            TextSelection.near(this.view.state.doc.resolve(tableStart), -1),
          ),
        );
    } else {
      const source = {
        anchor: toSource(this.projection, selection.from),
        head: toSource(this.projection, selection.from),
      };
      const plan = planTableEdit(this.projection.parsed, source, {
        kind: 'table-add-row',
        firstCell: true,
      });
      const tx = plan.ok
        ? edit(this.frame, plan.value.body.changes, plan.value.selection, null)
        : { ok: false as const, error: { ...plan.error, retryable: false } };
      const result = tx.ok ? this.host.dispatch(tx.value) : tx;
      if (result.ok) this.render(result.value);
      else this.host.reportError(result.error, null);
    }
    return true;
  }
  private insertText(from: number, to: number, text: string): void {
    if (this.view.state.doc.resolve(from).parent.type.name === 'table_cell')
      this.replace(from, to, text);
    else if (/[\r\n]/.test(text) && !this.codeSelection(from, to))
      this.paragraph({ kind: 'insert-text', text }, from, to);
    else this.replace(from, to, text);
  }
  private paragraph(
    action: StructuralAction,
    from = this.view.state.selection.from,
    to = this.view.state.selection.to,
  ): void {
    if (!this.frame.editable || this.composition.active || this.composition.error) return;
    const selection = boundedSelection(this.frame.state.document.text, {
      anchor: toSource(this.projection, from, 1),
      head: toSource(this.projection, to, from === to ? 1 : -1),
    });
    const plan = planContainerEdit(this.projection.parsed, selection, action);
    const tx = plan.ok
      ? edit(this.frame, plan.value.body.changes, plan.value.selection, null)
      : { ok: false as const, error: { ...plan.error, retryable: false } };
    const result = tx.ok ? this.host.dispatch(tx.value) : tx;
    if (result.ok) this.render(result.value);
    else {
      const error: CommandError = result.error;
      const pending = action.kind === 'insert-text' ? action.text : null;
      if (pending !== null) this.composition.error = error;
      this.host.reportError(error, pending);
    }
  }
  private change(
    projection: Projection,
    from: number,
    to: number,
    inserted: string,
  ): Result<
    TextChange & { readonly selection?: { readonly anchor: number; readonly head: number } },
    CommandError
  > {
    if (from === 0 && to === projection.doc.content.size) {
      let protectedNode = false;
      projection.doc.descendants((node) => {
        if (node.type.name.startsWith('opaque')) protectedNode = true;
      });
      if (!protectedNode) {
        const plan = planParagraphEdit(
          parseMarkdown(''),
          { anchor: 0, head: 0 },
          { kind: 'insert-text', text: inserted },
          preferredLineEnding(projection.parsed.text),
        );
        if (!plan.ok) return { ok: false, error: { ...plan.error, retryable: false } };
        return {
          ok: true,
          value: {
            from: 0,
            to: projection.parsed.text.length,
            insert: plan.value.body.changes[0]?.insert ?? '',
            selection: plan.value.selection,
          },
        };
      }
    }
    const selection = {
      anchor: toSource(projection, from, 1),
      head: toSource(projection, to, from === to ? 1 : -1),
    };
    if (
      projection.spans.some(
        (span) => span.context === 'code' && span.pmFrom <= from && span.pmTo >= to,
      )
    ) {
      const plan = planCodeEdit(projection.parsed, selection, {
        kind: 'replace-text',
        insert: inserted,
      });
      if (!plan.ok) return { ok: false, error: { ...plan.error, retryable: false } };
      return {
        ok: true,
        value: {
          ...(plan.value.body.changes[0] ?? {
            from: selection.anchor,
            to: selection.head,
            insert: inserted,
          }),
          selection: plan.value.selection,
        },
      };
    }
    if (projection.doc.resolve(from).parent.type.name === 'table_cell') {
      const plan = planTableEdit(projection.parsed, selection, {
        kind: 'replace-text',
        insert: inserted,
      });
      if (!plan.ok) return { ok: false, error: { ...plan.error, retryable: false } };
      return {
        ok: true,
        value: plan.value.body.changes[0] ?? {
          from: selection.anchor,
          to: selection.head,
          insert: inserted,
        },
      };
    }
    const span = projection.spans.find(
      (item) =>
        item.editable &&
        item.pmFrom <= from &&
        item.pmTo >= to &&
        (from !== to || (item.from <= selection.anchor && item.to >= selection.anchor)) &&
        item.map?.boundaries[from - item.pmFrom] != null &&
        item.map.boundaries[to - item.pmFrom] != null,
    );
    if (!span || !span.map || (span.context === 'inlineCode' && inserted.includes('`'))) {
      if (!span) {
        const plan = planContainerEdit(projection.parsed, selection, {
          kind: 'insert-text',
          text: inserted,
        });
        if (plan.ok && plan.value.body.changes.length === 1)
          return {
            ok: true,
            value: { ...plan.value.body.changes[0]!, selection: plan.value.selection },
          };
      }
      return {
        ok: false,
        error: {
          code: 'unsupported',
          message: 'Структурная правка доступна в исходном режиме',
          retryable: false,
        },
      };
    }
    return {
      ok: true,
      value: {
        from: span.from + span.map.boundaries[from - span.pmFrom]!,
        to: span.from + span.map.boundaries[to - span.pmFrom]!,
        insert: visualInsert(projection.parsed.text, inserted, span.context),
      },
    };
  }
  private replace(from: number, to: number, inserted: string): void {
    if (this.composition.active || this.composition.error) return;
    const change = this.change(this.projection, from, to, inserted);
    const tx = change.ok
      ? edit(
          this.frame,
          [change.value],
          change.value.selection ?? {
            anchor: change.value.from + change.value.insert.length,
            head: change.value.from + change.value.insert.length,
          },
          'visual-input',
        )
      : change;
    const result = tx.ok ? this.host.dispatch(tx.value) : tx;
    if (result.ok) this.render(result.value);
    else {
      if (inserted) this.composition.error = result.error;
      this.host.reportError(result.error, inserted || null);
    }
  }
  private commitDocument(
    frame: EditorFrame,
    projection: Projection,
    doc: PMNode,
  ): Result<EditorFrame, CommandError> {
    const start = projection.doc.content.findDiffStart(doc.content);
    const end = projection.doc.content.findDiffEnd(doc.content);
    if (start === null || end === null) return { ok: true, value: this.frame };
    const overlap = Math.max(0, start - Math.min(end.a, end.b));
    const change = this.change(
      projection,
      start,
      end.a + overlap,
      doc.textBetween(start, end.b + overlap, '\n', '\n'),
    );
    const tx = change.ok
      ? edit(
          frame,
          [change.value],
          change.value.selection ?? {
            anchor: change.value.from + change.value.insert.length,
            head: change.value.from + change.value.insert.length,
          },
          null,
        )
      : change;
    return tx.ok ? this.host.dispatch(tx.value) : tx;
  }
  private commitComposition(): void {
    this.endPending = false;
    if (
      this.ended ||
      !this.composition.active ||
      !this.composition.base ||
      !this.compositionProjection
    )
      return;
    const result = this.commitDocument(
      this.composition.base,
      this.compositionProjection,
      this.view.state.doc,
    );
    this.composition.end(
      result.ok ? { ok: true, value: undefined } : result,
      this.view.state.doc.textContent,
    );
    this.compositionProjection = null;
    if (result.ok) this.render(result.value);
  }
  render(frame: EditorFrame): void {
    this.frame = frame;
    if (this.composition.active || this.composition.error) return;
    if (
      frame.state.document.sourceRevision !== this.projection.parsed.sourceRevision ||
      frame.state.document.text !== this.projection.parsed.text
    )
      this.projection =
        (frame.markdown && incrementalProjection(this.projection, frame.markdown)) ||
        visualProjection(
          frame.state.document.text,
          frame.state.document.sourceRevision,
          frame.markdown,
        );
    const anchor = toVisual(this.projection, frame.selection.anchor),
      head = toVisual(this.projection, frame.selection.head);
    const atom = this.projection.spans.find(
      (span) =>
        !span.map &&
        span.from <= Math.min(frame.selection.anchor, frame.selection.head) &&
        span.to >= Math.max(frame.selection.anchor, frame.selection.head) &&
        NodeSelection.isSelectable(this.projection.doc.nodeAt(span.pmFrom)!),
    );
    const all =
      frame.selection.anchor !== frame.selection.head &&
      Math.min(frame.selection.anchor, frame.selection.head) === 0 &&
      Math.max(frame.selection.anchor, frame.selection.head) === frame.state.document.text.length;
    const selection = all
      ? new AllSelection(this.projection.doc)
      : atom
        ? NodeSelection.create(this.projection.doc, atom.pmFrom)
        : TextSelection.between(
            this.projection.doc.resolve(anchor),
            this.projection.doc.resolve(head),
          );
    let transaction = this.view.state.tr;
    if (!transaction.doc.eq(this.projection.doc))
      transaction = transaction.replaceWith(
        0,
        transaction.doc.content.size,
        this.projection.doc.content,
      );
    transaction = transaction.setSelection(Selection.fromJSON(transaction.doc, selection.toJSON()));
    this.view.updateState(this.view.state.apply(transaction));
    this.previews?.setDocument(frame.state.document.location, frame.state.document.sourceRevision);
  }
  flush() {
    return this.composition.flush();
  }
  focus(): void {
    this.view.focus();
  }
  cutSelectedImage(): boolean {
    const selection = this.view.state.selection;
    if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image') return false;
    if (!this.frame.editable || this.composition.active || this.composition.error) return true;
    const { url, from, to } = selection.node.attrs;
    if (typeof url === 'string' && this.host.cutImage)
      this.host.cutImage(url, { anchor: Number(from), head: Number(to) });
    else
      this.host.reportError(
        {
          code: 'unsupported',
          message:
            'Изображение недоступно для копирования. Его разметку можно удалить клавишей Delete.',
          retryable: false,
        },
        null,
      );
    return true;
  }
  revealSelection(): void {
    this.view.dispatch(this.view.state.tr.scrollIntoView());
  }
  private readonly onScroll = () => {
    if (this.view.dom.isConnected) this.host.scrollChanged?.('visual', this.getScroll());
  };
  getScroll() {
    return { top: this.view.dom.scrollTop, left: this.view.dom.scrollLeft };
  }
  setScroll(position: { readonly top: number; readonly left: number }): void {
    this.view.dom.scrollTop = position.top;
    this.view.dom.scrollLeft = position.left;
  }
  getScrollAnchor(): number {
    const scroller = this.view.dom;
    if (scroller.scrollTop === 0) return 0;
    const rect = scroller.getBoundingClientRect();
    const left = rect.left + parseFloat(getComputedStyle(scroller).paddingLeft) + 1;
    const hit = this.view.posAtCoords({ left, top: rect.top + 1 });
    return hit ? toSource(this.projection, hit.pos) : 0;
  }
  setScrollAnchor(offset: number): void {
    const scroller = this.view.dom;
    if (offset === 0) {
      scroller.scrollTop = 0;
      return;
    }
    const coords = this.view.coordsAtPos(toVisual(this.projection, offset));
    scroller.scrollTop += coords.top - scroller.getBoundingClientRect().top;
  }
  setVisible(visible: boolean): void {
    this.previews?.setVisible(visible);
  }
  destroy(): void {
    this.view.dom.removeEventListener('scroll', this.onScroll);
    this.ended = true;
    cancelAnimationFrame(this.animation);
    this.composition.cancel();
    this.previews?.destroy();
    this.view.destroy();
  }
}
export const visualEditor: EditorFactory = {
  mode: 'visual',
  mount: (element, host, initial) => new VisualEditor(element, host, initial),
};
