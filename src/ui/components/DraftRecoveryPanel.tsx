import { useEffect, useRef, useState } from 'react';
import { LuX } from 'react-icons/lu';
import type { DraftRecoveryBrowser, WorkspaceApplication } from '../../application';

export function DraftRecoveryPanel({
  recovery,
  workspace,
  disabled,
  open,
  setOpen,
  returnFocus,
  storageFailed,
}: {
  readonly recovery: DraftRecoveryBrowser;
  readonly workspace: WorkspaceApplication;
  readonly disabled: boolean;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly returnFocus: () => void;
  readonly storageFailed: boolean;
}) {
  const [choices, setChoices] = useState<readonly { id: string; displayName: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [noticeHidden, setNoticeHidden] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const restored = useRef(new Set<string>());
  const dialog = useRef<HTMLDialogElement>(null);
  const noticeButton = useRef<HTMLButtonElement>(null);
  const fromNotice = useRef(false);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  useEffect(() => {
    let active = true;
    void recovery
      .list()
      .then((result) => {
        if (!active) return;
        if (result.ok) {
          setChoices(result.value.filter(({ id }) => !restored.current.has(id)));
          setError(null);
        } else setError(result.error.message);
      })
      .catch(() => {
        if (active) setError('Не удалось получить список черновиков');
      });
    return () => {
      active = false;
    };
  }, [recovery, refresh, open]);

  const close = () => {
    if (restoring) return;
    setOpen(false);
    requestAnimationFrame(() => {
      if (fromNotice.current && noticeButton.current) noticeButton.current.focus();
      else returnFocus();
      fromNotice.current = false;
    });
  };

  return (
    <>
      {choices.length > 0 && !open && !noticeHidden && (
        <div className="workspace-notice draft-recovery-notice" aria-live="polite">
          <span>
            Найдены черновики.{' '}
            <button
              ref={noticeButton}
              onClick={() => {
                fromNotice.current = true;
                setOpen(true);
              }}
            >
              Посмотреть черновики
            </button>
          </span>
          <button
            aria-label="Скрыть уведомление о черновиках"
            onClick={() => {
              setNoticeHidden(true);
              returnFocus();
            }}
          >
            <LuX aria-hidden="true" focusable="false" />
          </button>
        </div>
      )}
      {error && !open && !storageFailed && (
        <p className="workspace-notice" role="alert">
          Черновики: {error}
        </p>
      )}
      {open && (
        <dialog
          ref={dialog}
          aria-label="Восстановление черновиков"
          className="workspace-recovery-dialog"
          onCancel={(event) => {
            event.preventDefault();
            close();
          }}
        >
          <h2>Восстановление черновиков</h2>
          <button disabled={restoring} onClick={close} autoFocus>
            Закрыть восстановление
          </button>
          <button disabled={disabled || restoring} onClick={() => setRefresh((value) => value + 1)}>
            Обновить список
          </button>
          {error && <p role="alert">{error}</p>}
          {!error && choices.length === 0 && <p>Нет доступных черновиков.</p>}
          {choices.length > 0 && (
            <ul>
              {choices.map(({ id, displayName }) => (
                <li key={id}>
                  {displayName}{' '}
                  <button
                    disabled={disabled || restoring}
                    onClick={() => {
                      setRestoring(true);
                      void workspace
                        .recoverDraft(() => recovery.read(id))
                        .then((opened) => {
                          if (!opened) {
                            setError(
                              'Не удалось восстановить черновик. Проверьте сообщение об ошибке.',
                            );
                            return;
                          }
                          restored.current.add(id);
                          setChoices((list) => list.filter((choice) => choice.id !== id));
                          fromNotice.current = false;
                          setOpen(false);
                        })
                        .catch(() => setError('Не удалось восстановить черновик'))
                        .finally(() => setRestoring(false));
                    }}
                  >
                    Восстановить черновик
                  </button>
                </li>
              ))}
            </ul>
          )}
        </dialog>
      )}
    </>
  );
}
