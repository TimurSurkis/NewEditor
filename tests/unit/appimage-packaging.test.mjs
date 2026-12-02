import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import verifyAppImage from '../../scripts/verify-appimage.mjs';

const folders = [];
const launcher = resolve('scripts/linux-apprun.sh');
const desktopName = 'org.neweditor.desktop.desktop';
const desktop = 'Exec=AppRun %U\nStartupWMClass=org.neweditor.desktop\n';

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), 'neweditor-appimage-test-'));
  folders.push(folder);
  copyFileSync(launcher, join(folder, 'AppRun'));
  writeFileSync(join(folder, desktopName), desktop);
  const image = join(folder, 'test.AppImage');
  writeFileSync(
    image,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
fs.mkdirSync('squashfs-root', { recursive: true });
fs.copyFileSync(path.join(${JSON.stringify(folder)}, process.argv[3]), path.join('squashfs-root', process.argv[3]));
`,
  );
  chmodSync(image, 0o755);
  return { folder, image };
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

it('проверяет launcher и desktop entry в собранном AppImage', async () => {
  const f = fixture();
  await expect(verifyAppImage({ file: f.image })).resolves.toBeUndefined();
  writeFileSync(join(f.folder, 'AppRun'), '#!/bin/sh\nexec neweditor --no-sandbox "$@"\n');
  await expect(verifyAppImage({ file: f.image })).rejects.toThrow('AppRun');
});

it('отклоняет desktop entry с отключённым sandbox', async () => {
  const f = fixture();
  writeFileSync(
    join(f.folder, desktopName),
    desktop.replace('AppRun %U', 'AppRun --no-sandbox %U'),
  );
  await expect(verifyAppImage({ file: f.image })).rejects.toThrow('Exec');
});

it('AppRun передаёт аргументы без автоматического отключения sandbox', () => {
  const f = fixture();
  const binary = join(f.folder, 'neweditor');
  writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  chmodSync(binary, 0o755);
  const output = execFileSync('bash', [launcher, 'example argument'], {
    env: { ...process.env, APPDIR: f.folder },
    encoding: 'utf8',
  });
  expect(output).toBe('example argument\n');
});
