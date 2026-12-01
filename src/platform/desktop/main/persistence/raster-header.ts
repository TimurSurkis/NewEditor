const headerLimit = 256 * 1024;

function jpegSize(bytes: Buffer): readonly [number, number] | null {
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (!marker || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return null;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return size >= 8 && size === 8 + 3 * bytes[offset + 7]!
        ? [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)]
        : null;
    offset += size;
  }
  return null;
}

function webpSize(bytes: Buffer, fileSize: number): readonly [number, number] | null {
  if (bytes.length < 25 || bytes.toString('latin1', 8, 12) !== 'WEBP') return null;
  const end = bytes.readUInt32LE(4) + 8;
  const length = bytes.readUInt32LE(16);
  if (end !== fileSize || 20 + length + (length % 2) > end) return null;
  switch (bytes.toString('latin1', 12, 16)) {
    case 'VP8X':
      return length === 10 && bytes.length >= 30
        ? [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)]
        : null;
    case 'VP8L': {
      if (length < 5 || bytes[20] !== 0x2f) return null;
      const bits = bytes.readUInt32LE(21);
      return bits >>> 29 === 0 ? [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)] : null;
    }
    case 'VP8 ':
      return length >= 10 &&
        bytes.length >= 30 &&
        (bytes[20]! & 1) === 0 &&
        bytes.readUIntLE(23, 3) === 0x2a019d
        ? [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
        : null;
    default:
      return null;
  }
}

export function rasterHeader(file: Buffer) {
  const bytes = file.subarray(0, headerLimit);
  let type: 'png' | 'jpeg' | 'gif' | 'webp';
  let size: readonly [number, number] | null;
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    type = 'png';
    size =
      bytes.length >= 33 &&
      bytes.readUInt32BE(8) === 13 &&
      bytes.toString('latin1', 12, 16) === 'IHDR'
        ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
        : null;
  } else if (bytes.subarray(0, 2).toString('hex') === 'ffd8') {
    type = 'jpeg';
    size = jpegSize(bytes);
  } else if (['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) {
    type = 'gif';
    size = bytes.length >= 13 ? [bytes.readUInt16LE(6), bytes.readUInt16LE(8)] : null;
  } else if (bytes.toString('latin1', 0, 4) === 'RIFF') {
    type = 'webp';
    size = webpSize(bytes, file.length);
  } else return null;
  if (!size) return null;
  const [width, height] = size;
  if (!width || !height || width > 8192 || height > 8192 || width * height > 40_000_000)
    return null;
  return { mimeType: `image/${type}`, extension: type === 'jpeg' ? 'jpg' : type };
}
