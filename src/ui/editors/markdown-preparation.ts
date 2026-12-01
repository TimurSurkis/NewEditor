import { parseMarkdown } from '../../formats';
import type { ParsedMarkdown } from '../../formats';
export function prepareMarkdown(
  text: string,
  revision: number,
  request: string,
): { readonly result: Promise<ParsedMarkdown>; readonly cancel: () => void } {
  if (typeof Worker === 'undefined')
    return { result: Promise.resolve(parseMarkdown(text, revision)), cancel() {} };
  const worker = new Worker(new URL('./markdown-worker.ts', import.meta.url), { type: 'module' });
  let cancel = () => {};
  const result = new Promise<ParsedMarkdown>((resolve, reject) => {
    cancel = () => {
      worker.terminate();
      reject(new Error('Подготовка отменена'));
    };
    worker.onmessage = (
      event: MessageEvent<{ request: string; parsed?: ParsedMarkdown; error?: string }>,
    ) => {
      if (event.data.request !== request) return;
      worker.terminate();
      if (event.data.parsed?.sourceRevision === revision && event.data.parsed.text === text)
        resolve(event.data.parsed);
      else reject(new Error(event.data.error ?? 'Устаревший результат разбора'));
    };
    worker.onerror = () => {
      worker.terminate();
      reject(new Error('Не удалось подготовить Markdown'));
    };
    worker.postMessage({ text, revision, request });
  });
  return { result, cancel: () => cancel() };
}
