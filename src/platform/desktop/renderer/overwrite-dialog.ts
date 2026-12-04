import type { DesktopApi } from '../shared/contracts';

export function installOverwriteDialog(root: HTMLElement, api: DesktopApi): () => void {
  let active: HTMLDialogElement | null = null;
  const stop = api.onOverwriteRequested(({ id, displayName }) => {
    if (active) {
      void api.resolveOverwrite({ id, replace: false });
      return;
    }
    const previousFocus = document.activeElement;
    const dialog = document.createElement('dialog');
    const form = document.createElement('form');
    const heading = document.createElement('h2');
    const detail = document.createElement('p');
    const cancel = document.createElement('button');
    const replace = document.createElement('button');
    heading.id = 'overwrite-file-title';
    heading.textContent = `Заменить файл «${displayName}»?`;
    dialog.setAttribute('aria-labelledby', heading.id);
    detail.textContent =
      'Существующее содержимое будет сохранено в истории. Если файл изменится после подтверждения, запись будет отклонена.';
    form.method = 'dialog';
    cancel.value = 'cancel';
    cancel.textContent = 'Отмена';
    replace.value = 'replace';
    replace.textContent = 'Заменить';
    form.append(heading, detail, cancel, replace);
    dialog.append(form);
    (root.querySelector('.workspace') ?? root).append(dialog);
    active = dialog;
    const finish = () => {
      if (active !== dialog) return;
      active = null;
      dialog.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
      void api.resolveOverwrite({ id, replace: dialog.returnValue === 'replace' });
    };
    dialog.addEventListener('close', finish, { once: true });
    try {
      dialog.showModal();
      cancel.focus();
    } catch {
      finish();
    }
  });
  return () => {
    stop();
    active?.close('cancel');
  };
}
