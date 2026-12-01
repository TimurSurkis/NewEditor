import { decodeString } from 'micromark-util-decode-string';

export interface TextMap {
  readonly text: string;
  readonly boundaries: readonly (number | null)[];
}

export function mapText(raw: string, decode = false): TextMap {
  if (!decode) {
    const text = raw.replace(/\r\n|\r/g, '\n');
    const boundaries: (number | null)[] = new Array(text.length + 1);
    boundaries[0] = 0;
    let visible = 0;
    for (let source = 0; source < raw.length;) {
      const code = raw.charCodeAt(source);
      if (code === 13 && raw.charCodeAt(source + 1) === 10) source += 2;
      else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        raw.charCodeAt(source + 1) >= 0xdc00 &&
        raw.charCodeAt(source + 1) <= 0xdfff
      ) {
        boundaries[++visible] = null;
        source += 2;
      } else source++;
      boundaries[++visible] = source;
    }
    return { text, boundaries };
  }
  let text = '';
  const boundaries: (number | null)[] = [0];
  for (let i = 0; i < raw.length;) {
    let size = raw.codePointAt(i)! > 0xffff ? 2 : 1;
    let value = raw.slice(i, i + size);
    if (value === '\r') {
      size = raw[i + 1] === '\n' ? 2 : 1;
      value = '\n';
    } else if (decode && raw[i] === '\\' && raw[i + 1] && /[!-/:-@[-`{-~]/.test(raw[i + 1]!)) {
      size = 2;
      value = raw[i + 1]!;
    } else if (decode && raw[i] === '&') {
      const entity = /^&(?:#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/.exec(
        raw.slice(i, i + 64),
      )?.[0];
      if (entity && decodeString(entity) !== entity) {
        size = entity.length;
        value = decodeString(entity);
      }
    }
    text += value;
    for (let j = 1; j < value.length; j++) boundaries.push(null);
    boundaries.push(i + size);
    i += size;
  }
  return { text, boundaries };
}

export function sourceToText(map: TextMap, position: number): number {
  let nearest = 0,
    distance = Infinity;
  let low = 0,
    high = map.boundaries.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    let at = middle;
    while (at >= low && map.boundaries[at] == null) at--;
    if (at < low) {
      low = middle + 1;
      continue;
    }
    const source = map.boundaries[at]!;
    const delta = Math.abs(source - position);
    if (delta < distance || (delta === distance && at < nearest)) {
      nearest = at;
      distance = delta;
    }
    if (source === position) return at;
    if (source < position) low = middle + 1;
    else high = at - 1;
  }
  return nearest;
}
