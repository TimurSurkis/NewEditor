import type { Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';
import type { StorageRef } from '../../core';
import type { EditorHost } from './contracts';

interface Preview {
  readonly dom: HTMLElement;
  readonly url: string;
  readonly alt: string;
  readonly remote: boolean;
  visible: boolean;
  requested: boolean;
  token: number;
  blob: string | null;
}

export class ImagePreviews {
  private readonly items = new Map<Element, Preview>();
  private readonly observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const item = this.items.get(entry.target);
      if (!item || item.visible === entry.isIntersecting) continue;
      item.visible = entry.isIntersecting;
      if (!item.visible) this.reset(item);
    }
    this.loadVisible();
  });
  private active = true;
  private running = 0;
  private owner: StorageRef | null = null;
  private ownerKey = '';
  private revision = -1;

  constructor(private readonly resolve: NonNullable<EditorHost['resolveImage']>) {}

  nodeView(node: PMNode, document: Document): NodeView {
    const alt = String(node.attrs['alt'] ?? '');
    const url = String(node.attrs['url'] ?? '');
    const dom = document.createElement('span');
    dom.dataset['imageAlt'] = alt;
    dom.contentEditable = 'false';
    dom.setAttribute('role', 'img');
    dom.setAttribute('aria-label', `Изображение: ${alt}`);
    const item = {
      dom,
      url,
      alt,
      remote: node.attrs['remote'] === true,
      visible: false,
      requested: false,
      token: 0,
      blob: null,
    };
    this.reset(item);
    if (url) {
      this.items.set(dom, item);
      this.observer.observe(dom);
    }
    return {
      dom,
      update: (next) =>
        next.type === node.type &&
        next.attrs['alt'] === node.attrs['alt'] &&
        next.attrs['url'] === node.attrs['url'] &&
        next.attrs['remote'] === node.attrs['remote'],
      ignoreMutation: () => true,
      destroy: () => {
        this.observer.unobserve(dom);
        this.items.delete(dom);
        this.reset(item);
      },
    };
  }

  setDocument(owner: StorageRef | null, revision: number): void {
    const key = JSON.stringify(owner);
    const ownerChanged = key !== this.ownerKey;
    if (!ownerChanged && revision === this.revision) return;
    this.ownerKey = key;
    this.revision = revision;
    this.owner = owner;
    for (const item of this.items.values()) if (ownerChanged || !item.blob) this.reset(item);
    this.loadVisible();
  }

  setVisible(visible: boolean): void {
    this.active = visible;
    if (visible) this.loadVisible();
    else for (const item of this.items.values()) this.reset(item);
  }

  destroy(): void {
    this.setVisible(false);
    this.observer.disconnect();
    this.items.clear();
  }

  private placeholder(item: Preview, status: string): void {
    item.dom.textContent = `▧ ${item.alt}`;
    item.dom.title = status;
  }

  private reset(item: Preview): void {
    item.token++;
    item.requested = false;
    if (item.blob) URL.revokeObjectURL(item.blob);
    item.blob = null;
    this.placeholder(
      item,
      item.remote ? 'Внешнее изображение не загружается' : 'Предпросмотр изображения недоступен',
    );
  }

  private loadVisible(): void {
    if (!this.active || !this.owner || this.running >= 2) return;
    for (const item of this.items.values()) {
      if (item.visible && !item.requested) {
        void this.load(item, this.owner);
        if (this.running >= 2) break;
      }
    }
  }

  private async load(item: Preview, owner: StorageRef): Promise<void> {
    item.requested = true;
    this.running++;
    const token = item.token;
    try {
      const result = await this.resolve(owner, item.url);
      if (token !== item.token) return;
      if (!result.ok) {
        this.placeholder(item, result.error.message);
        return;
      }
      const binary = atob(result.value.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const image = item.dom.ownerDocument.createElement('img');
      image.alt = item.alt;
      image.draggable = false;
      const blob = URL.createObjectURL(new Blob([bytes], { type: result.value.mimeType }));
      item.blob = blob;
      image.onerror = () => {
        if (token !== item.token) return;
        URL.revokeObjectURL(blob);
        item.blob = null;
        this.placeholder(item, 'Изображение повреждено или не поддерживается');
      };
      image.src = blob;
      item.dom.title = '';
      item.dom.replaceChildren(image);
    } catch {
      if (token === item.token) this.placeholder(item, 'Не удалось прочитать изображение');
    } finally {
      this.running--;
      this.loadVisible();
    }
  }
}
