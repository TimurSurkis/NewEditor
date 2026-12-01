import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { localImagePath } from '../../../../formats';
import { MAX_ASSET_BYTES } from '../../../../ports';
import type { AssetPayload } from '../../../../ports';
import { fileFailure, localFailure } from './errors';
import { rasterHeader } from './raster-header';

const invalid = (message: string) => localFailure('invalid-input', message);
const denied = () => localFailure('permission-denied', 'Недоступный путь изображения');
const unsupported = () =>
  localFailure('unsupported', 'Требуется PNG, JPEG, GIF или WebP допустимого размера');

async function documentRoot(documentPath: string): Promise<string | null> {
  if (!/\.(md|markdown)$/i.test(documentPath)) return null;
  if (!(await lstat(documentPath)).isFile() || (await realpath(documentPath)) !== documentPath)
    return null;
  return dirname(documentPath);
}

// Linux pins the directory even if its name is replaced between async operations.
export async function pinDirectory(path: string) {
  const before = await lstat(path, { bigint: true });
  if (!before.isDirectory() || (await realpath(path)) !== path) return null;
  if (process.platform !== 'linux') {
    const valid = async () => {
      const current = await lstat(path, { bigint: true });
      return (
        current.isDirectory() &&
        before.ino === current.ino &&
        before.dev === current.dev &&
        (await realpath(path)) === path
      );
    };
    return { path, stamp: `${before.dev}:${before.ino}`, valid, close: async () => {} };
  }
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const anchored = `/proc/self/fd/${handle.fd}`;
  try {
    const current = await handle.stat({ bigint: true });
    if (
      before.ino === current.ino &&
      before.dev === current.dev &&
      (await realpath(anchored)) === path
    )
      return {
        path: anchored,
        stamp: `${current.dev}:${current.ino}`,
        valid: async () => (await realpath(anchored)) === path,
        close: () => handle.close(),
      };
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return null;
}

export async function addLocalAsset(
  documentPath: string,
  payload: AssetPayload,
  active: () => boolean,
) {
  const { base64, mimeType, fileName } = payload;
  if (
    typeof fileName !== 'string' ||
    fileName.length > 512 ||
    typeof mimeType !== 'string' ||
    mimeType.length > 64 ||
    typeof base64 !== 'string' ||
    !base64.length ||
    base64.length > 4 * Math.ceil(MAX_ASSET_BYTES / 3) ||
    /[^a-z0-9+/=]/i.test(base64)
  )
    return invalid('Недопустимый формат или размер данных изображения');
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_ASSET_BYTES || bytes.toString('base64') !== base64)
    return invalid('Некорректные данные изображения');
  const raster = rasterHeader(bytes);
  if (
    !raster ||
    (mimeType && mimeType !== 'application/octet-stream' && mimeType !== raster.mimeType)
  )
    return unsupported();
  try {
    const root = await documentRoot(documentPath);
    if (!root || !active()) return denied();
    const parent = await pinDirectory(root);
    if (!parent) return denied();
    try {
      const folder = basename(documentPath) + '.assets';
      const directory = join(root, folder);
      const segment = encodeURIComponent(folder);
      if (!localImagePath(segment + '/image.png'))
        return invalid('Неподдерживаемое имя каталога вложений');
      try {
        await mkdir(join(parent.path, folder));
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST'))
          throw error;
      }
      const pinned = await pinDirectory(directory);
      if (!pinned) return denied();
      try {
        if (!(await parent.valid()) || !(await pinned.valid()) || !active()) return denied();
        const id = randomUUID();
        const temporary = join(pinned.path, `.neweditor-${id}.tmp`);
        const name = `image-${id}.${raster.extension}`;
        const handle = await open(temporary, 'wx', 0o600);
        try {
          try {
            if (!(await pinned.valid())) return denied();
            await handle.writeFile(bytes);
            await handle.sync();
          } finally {
            await handle.close();
          }
          if (!active() || !(await pinned.valid())) return denied();
          await link(temporary, join(pinned.path, name));
          return { ok: true as const, value: { relativeUrl: `${segment}/${name}` } };
        } finally {
          if (process.platform === 'linux' || (await pinned.valid().catch(() => false)))
            await unlink(temporary).catch(() => undefined);
        }
      } finally {
        await pinned.close();
      }
    } finally {
      await parent.close();
    }
  } catch (error) {
    return fileFailure(error);
  }
}

export function imageParts(url: string) {
  const parts = localImagePath(url);
  if (
    !parts ||
    (process.platform === 'win32' &&
      parts.some((part) =>
        /[<>*"|]|^(?:con|nul|prn|aux|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
      ))
  )
    return null;
  return parts;
}

export async function readRasterAsset(
  root: string,
  parts: readonly string[],
  active: () => boolean,
) {
  try {
    if (!active()) return denied();
    let path = root;
    for (const part of parts.slice(0, -1)) {
      path = join(path, part);
      if (!(await lstat(path)).isDirectory()) return denied();
    }
    const parent = await pinDirectory(path);
    if (!parent) return denied();
    try {
      const name = parts.at(-1)!;
      const candidate = join(parent.path, name);
      const before = await lstat(candidate, { bigint: true });
      if (!before.isFile()) return denied();
      if (before.size <= 0n || before.size > BigInt(MAX_ASSET_BYTES)) return unsupported();
      const handle = await open(
        candidate,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      try {
        const actual = await handle.stat({ bigint: true });
        if (
          !actual.isFile() ||
          before.ino !== actual.ino ||
          before.dev !== actual.dev ||
          before.ctimeNs !== actual.ctimeNs ||
          !(await parent.valid()) ||
          (await realpath(candidate)) !== join(path, name)
        )
          return denied();
        const size = Number(before.size);
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        if (
          offset !== size ||
          after.ctimeNs !== actual.ctimeNs ||
          !(await parent.valid()) ||
          (await realpath(candidate)) !== join(path, name) ||
          !active()
        )
          return denied();
        const raster = rasterHeader(bytes);
        if (!raster) return unsupported();
        return {
          ok: true as const,
          value: { fileName: name, mimeType: raster.mimeType, bytes },
        };
      } finally {
        await handle.close();
      }
    } finally {
      await parent.close();
    }
  } catch (error) {
    return fileFailure(error);
  }
}

export async function resolveLocalAsset(documentPath: string, url: string, active: () => boolean) {
  const parts = imageParts(url);
  if (!parts) return invalid('Требуется допустимый относительный адрес изображения');
  try {
    const root = await documentRoot(documentPath);
    if (!root) return denied();
    const raster = await readRasterAsset(root, parts, active);
    if (!raster.ok) return raster;
    const { bytes, ...metadata } = raster.value;
    return { ok: true as const, value: { ...metadata, base64: bytes.toString('base64') } };
  } catch (error) {
    return fileFailure(error);
  }
}
