import { parseMarkdown } from '../../formats';
self.onmessage = (event: MessageEvent<{ text: string; revision: number; request: string }>) => {
  const { text, revision, request } = event.data;
  try {
    self.postMessage({ request, parsed: parseMarkdown(text, revision) });
  } catch {
    self.postMessage({ request, error: 'Не удалось разобрать Markdown' });
  }
};
