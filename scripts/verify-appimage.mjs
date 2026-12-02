import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export default async function verifyAppImage(event) {
  if (!event.file?.endsWith('.AppImage')) return;
  const folder = mkdtempSync(join(tmpdir(), 'neweditor-appimage-verify-'));
  try {
    const image = resolve(event.file);
    for (const entry of ['AppRun', 'org.neweditor.desktop.desktop']) {
      execFileSync(image, ['--appimage-extract', entry], { cwd: folder, stdio: 'pipe' });
    }
    const root = join(folder, 'squashfs-root');
    const actual = readFileSync(join(root, 'AppRun'));
    const expected = readFileSync(fileURLToPath(new URL('./linux-apprun.sh', import.meta.url)));
    if (!actual.equals(expected))
      throw new Error('AppImage AppRun не совпадает с безопасным launcher');
    const desktop = readFileSync(join(root, 'org.neweditor.desktop.desktop'), 'utf8');
    if (
      !/^Exec=AppRun %U$/m.test(desktop) ||
      !/^StartupWMClass=org\.neweditor\.desktop$/m.test(desktop)
    ) {
      throw new Error('Неверные Exec или StartupWMClass в AppImage desktop entry');
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
