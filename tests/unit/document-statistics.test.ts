import { describe, expect, it } from 'vitest';
import { documentStatistics } from '../../src/ui/document-statistics';

describe('documentStatistics', () => {
  it('counts an empty document', () => {
    expect(documentStatistics('')).toEqual({ words: 0, characters: 0 });
  });

  it('counts source syntax, whitespace and CRLF without normalizing', () => {
    expect(documentStatistics('# Привет\r\nмир!')).toEqual({ words: 2, characters: 14 });
  });

  it('counts Unicode code points and keeps compound words together', () => {
    expect(documentStatistics('l’été ёж-кот 👩‍💻')).toEqual({ words: 2, characters: 16 });
    expect(documentStatistics('e\u0301')).toEqual({ words: 1, characters: 2 });
  });
});
