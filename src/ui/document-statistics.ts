export interface DocumentStatistics {
  readonly words: number;
  readonly characters: number;
}

/** Counts the actual source, including line endings and Markdown syntax. */
export function documentStatistics(text: string): DocumentStatistics {
  const word = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:['’-][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*/gu;
  let words = 0;
  let characters = 0;
  for (let index = 0; index < text.length; characters++) {
    const point = text.codePointAt(index)!;
    index += point > 0xffff ? 2 : 1;
  }
  while (word.exec(text) !== null) words++;
  return { words, characters };
}
