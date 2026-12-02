import type { DocumentApplication, WorkspaceApplication, WorkspaceTab } from '../../../application';

const idleDelay = 1_000;
const maxDelay = 5_000;

interface Schedule {
  revision: number;
  dirty: boolean;
  since: number;
  due: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  writing: boolean;
}

export function scheduleDrafts(
  workspace: Pick<WorkspaceApplication, 'getSnapshot' | 'subscribe'>,
  documents: Pick<DocumentApplication, 'flushDraft'>,
): () => void {
  const schedules = new Map<string, Schedule>();
  const cancel = (entry: Schedule) => {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
  };
  const arm = (id: string, entry: Schedule) => {
    cancel(entry);
    if (entry.writing || entry.due === null) return;
    entry.timer = setTimeout(
      async () => {
        entry.timer = null;
        entry.due = null;
        entry.writing = true;
        const result = await documents.flushDraft(id);
        entry.writing = false;
        if (schedules.get(id) !== entry) return;
        if (!result.ok && entry.due === null) {
          entry.since = performance.now();
          entry.due = entry.since + maxDelay;
        }
        arm(id, entry);
      },
      Math.max(0, entry.due - performance.now()),
    );
  };
  const observe = ({ id, view }: WorkspaceTab) => {
    const revision = view.edit.stateRevision;
    const dirty = view.isDirty;
    const now = performance.now();
    let entry = schedules.get(id);
    if (!entry) {
      entry = { revision, dirty: false, since: now, due: null, timer: null, writing: false };
      schedules.set(id, entry);
    }
    if (entry.revision === revision && entry.dirty === dirty) return;
    const wasDirty = entry.dirty;
    entry.revision = revision;
    entry.dirty = dirty;
    if (entry.due === null || wasDirty !== dirty) entry.since = now;
    if (dirty || wasDirty || view.draftError) {
      entry.due = Math.min(now + idleDelay, entry.since + maxDelay);
      arm(id, entry);
    }
  };
  const synchronize = () => {
    const tabs = workspace.getSnapshot().tabs.filter((tab) => !tab.closing);
    const ids = new Set(tabs.map((tab) => tab.id));
    for (const [id, entry] of schedules) {
      if (!ids.has(id)) {
        cancel(entry);
        schedules.delete(id);
      }
    }
    for (const tab of tabs) observe(tab);
  };
  const stop = workspace.subscribe(synchronize);
  synchronize();
  return () => {
    stop();
    for (const entry of schedules.values()) cancel(entry);
    schedules.clear();
  };
}
