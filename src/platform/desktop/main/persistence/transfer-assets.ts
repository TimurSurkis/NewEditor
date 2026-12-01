import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { markdownImageInventory, parseMarkdown } from '../../../../formats';
import type { PortError } from '../../../../ports';
import { fileFailure, localFailure } from './errors';
import type { FileWriteIO } from './file-writer';
import { imageParts, pinDirectory, readRasterAsset } from './local-assets';

type Directory = NonNullable<Awaited<ReturnType<typeof pinDirectory>>>;
type Temp = { name: string; identity: string };
type Staged = {
  url: string;
  parts: string[];
  parent: string;
  hash: string;
  temp?: Temp;
};

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const identity = (stat: { dev: bigint; ino: bigint }) => `${stat.dev}:${stat.ino}`;
const hasCode = (error: unknown, code: string) =>
  error !== null && typeof error === 'object' && 'code' in error && error.code === code;
const unsafe = () => Object.assign(new Error('Недоступный путь вложения'), { code: 'ELOOP' });
const collision = () => localFailure('busy', 'Путь вложения занят другим файлом', true).error;

function failure(url: string, error: PortError) {
  const address = JSON.stringify(url.length > 240 ? `${url.slice(0, 237)}…` : url);
  return Object.assign(new Error('Ошибка переноса изображения'), {
    portError: { ...error, message: `Изображение ${address}: ${error.message}` },
  });
}

async function checkedDirectory(path: string): Promise<Directory> {
  const directory = await pinDirectory(path);
  if (!directory) throw unsafe();
  return directory;
}

export async function prepareAssetTransfer(
  text: string,
  sourcePath: string,
  targetPath: string,
  active: () => boolean,
  syncDirectory: FileWriteIO['syncDirectory'],
) {
  const sourceRoot = dirname(sourcePath);
  const targetRoot = dirname(targetPath);
  if (sourceRoot === targetRoot) return null;
  const { local } = markdownImageInventory(parseMarkdown(text));
  if (!local.length) return null;

  const staged: Staged[] = [];
  const directoriesToSync = new Map<string, { url: string; stamp: string }>();
  const visited = new Set<string>();
  let sourceStamp: string | undefined;
  let targetStamp: string | undefined;

  function rememberDirectory(canonical: string, directory: Directory, url: string) {
    const previous = directoriesToSync.get(canonical);
    if (previous && previous.stamp !== directory.stamp) throw unsafe();
    directoriesToSync.set(canonical, { url, stamp: directory.stamp });
  }

  async function inTarget<T>(
    parts: readonly string[],
    creatingFor: string | null,
    action: (directory: Directory, canonical: string) => Promise<T>,
  ): Promise<T> {
    let canonical = targetRoot;
    let directory = await checkedDirectory(canonical);
    try {
      if (targetStamp !== undefined && directory.stamp !== targetStamp) throw unsafe();
      targetStamp = directory.stamp;
      for (const part of parts.slice(0, -1)) {
        if (!(await directory.valid())) throw unsafe();
        const next = join(canonical, part);
        const child = await checkedDirectory(next).catch(async (error: unknown) => {
          if (creatingFor === null || !active() || !hasCode(error, 'ENOENT')) throw error;
          if (!(await directory.valid())) throw unsafe();
          try {
            await mkdir(join(directory.path, part));
          } catch (error) {
            if (!hasCode(error, 'EEXIST')) throw error;
          }
          return checkedDirectory(next);
        });
        const parent = directory;
        directory = child;
        try {
          if (!(await parent.valid())) throw unsafe();
          if (creatingFor !== null) rememberDirectory(canonical, parent, creatingFor);
        } finally {
          await parent.close();
        }
        canonical = next;
      }
      if (!(await directory.valid())) throw unsafe();
      if (creatingFor !== null) rememberDirectory(canonical, directory, creatingFor);
      return await action(directory, canonical);
    } finally {
      await directory.close();
    }
  }

  async function readTarget(canonical: string, name: string, url: string) {
    const result = await readRasterAsset(canonical, [name], active);
    if (result.ok) return result.value.bytes;
    if (result.error.code === 'not-found') return null;
    throw failure(url, result.error);
  }

  async function forFile<T>(url: string, action: () => Promise<T>): Promise<T> {
    try {
      if (!active()) throw failure(url, localFailure('permission-denied', 'Доступ отозван').error);
      return await action();
    } catch (error) {
      if (error instanceof Error && 'portError' in error) throw error;
      throw failure(url, fileFailure(error).error);
    }
  }

  async function close() {
    for (const entry of staged) {
      const temp = entry.temp;
      if (!temp) continue;
      await inTarget(entry.parts, null, async (directory) => {
        if (directory.stamp !== entry.parent) return;
        const path = join(directory.path, temp.name);
        const stat = await lstat(path, { bigint: true });
        if (stat.isFile() && identity(stat) === temp.identity) await unlink(path);
      }).catch(() => undefined);
    }
  }

  try {
    for (const url of local) {
      await forFile(url, async () => {
        const parts = imageParts(url);
        if (!parts) throw unsafe();
        // Never create a directory where either Markdown document belongs.
        const pathKey = (path: string) =>
          process.platform === 'darwin' ? path.normalize('NFC').toLowerCase() : path;
        let destination = targetRoot;
        for (const part of parts) {
          destination = join(destination, part);
          if (
            [sourcePath, targetPath].some((path) => !relative(pathKey(destination), pathKey(path)))
          )
            throw failure(url, collision());
        }
        const key = JSON.stringify(parts);
        if (visited.has(key)) return;
        visited.add(key);
        const source = await checkedDirectory(sourceRoot);
        const raster = await (async () => {
          try {
            if (sourceStamp !== undefined && source.stamp !== sourceStamp) throw unsafe();
            sourceStamp = source.stamp;
            const result = await readRasterAsset(sourceRoot, parts, active);
            if (!(await source.valid())) throw unsafe();
            return result;
          } finally {
            await source.close();
          }
        })();
        if (!raster.ok) throw failure(url, raster.error);
        const bytes = raster.value.bytes;
        await inTarget(parts, url, async (directory, canonical) => {
          const existing = await readTarget(canonical, parts.at(-1)!, url);
          if (existing && !existing.equals(bytes)) throw failure(url, collision());
          if (!(await directory.valid()) || !active()) throw unsafe();
          const entry: Staged = { url, parts, parent: directory.stamp, hash: hash(bytes) };
          staged.push(entry);
          if (existing) return;
          const name = `.neweditor-${randomUUID()}.tmp`;
          const handle = await open(join(directory.path, name), 'wx', 0o600);
          try {
            const stat = await handle.stat({ bigint: true });
            if (!stat.isFile() || stat.ino <= 0n) throw unsafe();
            entry.temp = { name, identity: identity(stat) };
            if (!(await directory.valid()) || !active()) throw unsafe();
            await handle.writeFile(bytes);
            await handle.sync();
          } finally {
            await handle.close();
          }
        });
      });
    }
  } catch (error) {
    await close();
    throw error;
  }

  return {
    async publish() {
      for (const entry of staged) {
        const temp = entry.temp;
        if (!temp) continue;
        await forFile(entry.url, () =>
          inTarget(entry.parts, null, async (directory, canonical) => {
            if (directory.stamp !== entry.parent) throw unsafe();
            const path = join(directory.path, temp.name);
            const stat = await lstat(path, { bigint: true });
            const bytes = await readTarget(canonical, temp.name, entry.url);
            const current = await lstat(path, { bigint: true });
            if (
              !stat.isFile() ||
              identity(stat) !== temp.identity ||
              identity(current) !== temp.identity ||
              current.ctimeNs !== stat.ctimeNs ||
              !bytes ||
              hash(bytes) !== entry.hash ||
              !(await directory.valid()) ||
              !active()
            )
              throw unsafe();
            const name = entry.parts.at(-1)!;
            try {
              await link(path, join(directory.path, name));
            } catch (error) {
              if (!hasCode(error, 'EEXIST')) throw error;
              const existing = await readTarget(canonical, name, entry.url);
              if (!existing?.equals(bytes)) throw failure(entry.url, collision());
            }
            if (!(await directory.valid())) throw unsafe();
          }),
        );
      }
      for (const [canonical, { url, stamp }] of [...directoriesToSync].sort(
        ([a], [b]) => b.length - a.length,
      ))
        await forFile(url, async () => {
          const directory = await checkedDirectory(canonical);
          try {
            if (directory.stamp !== stamp || !(await directory.valid())) throw unsafe();
            await syncDirectory(join(directory.path, '.neweditor-sync'));
            if (!(await directory.valid())) throw unsafe();
          } finally {
            await directory.close();
          }
        });
    },
    async verify() {
      for (const entry of staged)
        await forFile(entry.url, () =>
          inTarget(entry.parts, null, async (directory, canonical) => {
            if (directory.stamp !== entry.parent) throw unsafe();
            const bytes = await readTarget(canonical, entry.parts.at(-1)!, entry.url);
            if (!bytes || hash(bytes) !== entry.hash || !(await directory.valid()))
              throw failure(entry.url, collision());
          }),
        );
    },
    close,
  };
}
