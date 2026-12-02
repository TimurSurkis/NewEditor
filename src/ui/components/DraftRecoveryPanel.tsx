import { useEffect, useRef, useState } from 'react';
import type { DraftRecoveryBrowser, WorkspaceApplication } from '../../application';

export function DraftRecoveryPanel({
  recovery,
  workspace,
  disabled,
}: {
  readonly recovery: DraftRecoveryBrowser;
  readonly workspace: WorkspaceApplication;
  readonly disabled: boolean;
}) {
  const [choices, setChoices] = useState<readonly { id: string; displayName: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [requested, setRequested] = useState<boolean | null>(null);
  const [refresh, setRefresh] = useState(0);
  const restored = useRef(new Set<string>());
  const open = requested ?? choices.length > 0;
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
  }, [recovery, refresh]);

  return (
    <div className="workspace-recovery">
      <button
        aria-expanded={open}
        onClick={() => {
          setRequested(!open);
          if (!open) setRefresh((value) => value + 1);
        }}
      >
        Восстановление черновиков
      </button>
      {open && (
        <section aria-label="Восстановление черновиков">
          <h2>Восстановление черновиков</h2>
          <button disabled={disabled} onClick={() => setRefresh((value) => value + 1)}>
            Обновить список
          </button>
          {error ? (
            <p role="alert">{error}</p>
          ) : choices.length === 0 ? (
            <p>Нет доступных черновиков.</p>
          ) : (
            <ul>
              {choices.map(({ id, displayName }) => (
                <li key={id}>
                  {displayName}{' '}
                  <button
                    disabled={disabled}
                    onClick={() => {
                      void workspace
                        .recoverDraft(() => recovery.read(id))
                        .then((opened) => {
                          if (!opened) return;
                          restored.current.add(id);
                          setChoices((list) => list.filter((choice) => choice.id !== id));
                        });
                    }}
                  >
                    Восстановить черновик
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
