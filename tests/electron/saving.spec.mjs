import { test, expect, _electron as electron } from '@playwright/test';
import { clickCommand, commandMenu, createDocument, openDocument } from './commands.mjs';
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

async function fixture(profile) {
  const folder = profile ?? (await mkdtemp(join(tmpdir(), 'neweditor-saving-'))),
    executablePath = process.env.NEWEDITOR_EXECUTABLE;
  const env = {
    ...process.env,
    NEWEDITOR_USER_DATA: folder,
    ELECTRON_RENDERER_URL: process.env.NEWEDITOR_TEST_DEV === '1' ? 'http://127.0.0.1:5173/' : '',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
      ...(executablePath ? { executablePath } : {}),
      args: executablePath ? [] : [resolve('.')],
      env,
    }),
    page = await app.firstWindow();
  await expect(page.getByRole('navigation', { name: 'Меню приложения' })).toBeVisible();
  let settings = {
    openPaths: [],
    savePaths: [],
    decision: 2,
    overwrite: false,
    mutateOnOverwrite: null,
  };
  const configure = async (changes) => {
    settings = { ...settings, ...changes };
    await app.evaluate(({ dialog }, config) => {
      const paths = [...config.savePaths];
      dialog.showOpenDialog = async () => ({
        canceled: config.openPaths.length === 0,
        filePaths: config.openPaths,
      });
      dialog.showSaveDialog = async () => {
        const filePath = paths.shift();
        return { canceled: !filePath, filePath };
      };
      dialog.showMessageBox = async (_window, options) => {
        if (options.buttons.length === 2) {
          if (config.mutateOnOverwrite)
            process
              .getBuiltinModule('fs')
              .writeFileSync(config.mutateOnOverwrite, 'external during confirmation');
          return { response: config.overwrite ? 0 : 1, checkboxChecked: false };
        }
        return { response: config.decision, checkboxChecked: false };
      };
    }, settings);
  };
  await configure({});
  const content = () => page.locator('.workspace-source-editor .cm-content');
  const append = async (text) => {
    await content().click();
    await content().press('ControlOrMeta+End');
    await page.keyboard.insertText(text);
  };
  const cleanup = async () => {
    await app
      .evaluate(({ BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) window.destroy();
      })
      .catch(() => {});
    await app.close().catch(() => {});
    await rm(folder, { recursive: true, force: true });
  };
  const drafts = () =>
    app.evaluate(({ app }) => {
      const require = process
        .getBuiltinModule('module')
        .createRequire(`${app.getAppPath()}/package.json`);
      const Database = require('better-sqlite3');
      const db = new Database(
        process.getBuiltinModule('path').join(app.getPath('userData'), 'service.sqlite'),
        { readonly: true },
      );
      try {
        return db
          .prepare('SELECT record_json FROM draft_records')
          .all()
          .map(({ record_json }) => JSON.parse(record_json).record.snapshot.text);
      } finally {
        db.close();
      }
    });
  const crash = async () => {
    const process = app.process();
    const exited = once(process, 'exit');
    process.kill('SIGKILL');
    await exited;
    await app.close().catch(() => {});
  };
  return { folder, app, page, configure, content, append, cleanup, drafts, crash };
}

test('Диалог черновиков открывается без документов и закрывается по Escape', async () => {
  const f = await fixture();
  try {
    await clickCommand(f.page, 'Файл', 'Восстановление черновиков…');
    const dialog = f.page.getByRole('dialog', { name: 'Восстановление черновиков' });
    await expect(dialog).toContainText('Нет доступных черновиков.');
    await dialog.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(commandMenu(f.page, 'Файл')).toBeFocused();
    await expect(f.page.getByRole('tab')).toHaveCount(0);
  } finally {
    await f.cleanup();
  }
});

test('Уведомление о черновиках скрывается до перезапуска, восстановление остаётся в меню', async () => {
  let f = await fixture();
  try {
    await createDocument(f.page, 'Markdown');
    await f.append('Сохранить черновик');
    await expect.poll(f.drafts).toEqual(['Сохранить черновик']);
    await f.crash();
    f = await fixture(f.folder);
    let notice = f.page.getByRole('button', { name: 'Посмотреть черновики' });
    await expect(notice).toBeVisible();
    const close = f.page.getByRole('button', { name: 'Скрыть уведомление о черновиках' });
    const bounds = await close.evaluate((button) => ({
      right: button.getBoundingClientRect().right,
      containerRight: button.parentElement.getBoundingClientRect().right,
    }));
    expect(bounds.containerRight - bounds.right).toBeLessThan(20);
    await close.click();
    await expect(notice).toHaveCount(0);
    await expect(commandMenu(f.page, 'Файл')).toBeFocused();
    await clickCommand(f.page, 'Файл', 'Восстановление черновиков…');
    const dialog = f.page.getByRole('dialog', { name: 'Восстановление черновиков' });
    await expect(dialog).toContainText('Без имени.md');
    await dialog.press('Escape');
    await expect(notice).toHaveCount(0);
    await f.crash();
    f = await fixture(f.folder);
    notice = f.page.getByRole('button', { name: 'Посмотреть черновики' });
    await expect(notice).toBeVisible();
    await notice.click();
    await f.page.getByRole('button', { name: 'Восстановить черновик' }).click();
    await expect(f.content()).toHaveText('Сохранить черновик');
  } finally {
    await f.cleanup();
  }
});

test('P7.3: новый Markdown восстанавливается после повторных сбоев, включая правку и BOM', async () => {
  let f = await fixture();
  try {
    const target = join(f.folder, 'recovered.md');
    const openDraft = async () => {
      const notice = f.page.getByRole('button', { name: 'Посмотреть черновики' });
      await notice.click();
      const panel = f.page.getByRole('dialog', { name: 'Восстановление черновиков' });
      await panel.press('Escape');
      await expect(notice).toBeFocused();
      await notice.click();
      await expect(panel).toContainText('Без имени.md');
      await panel.getByRole('button', { name: 'Восстановить черновик' }).click();
      await expect(panel).toHaveCount(0);
      await expect(f.page.getByLabel('UTF-8 BOM')).toBeChecked();
      await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    };
    await createDocument(f.page, 'Markdown');
    await f.append('# Черновик');
    await f.page.getByLabel('Настроить кодировку').click();
    await f.page.getByLabel('UTF-8 BOM').check();
    await expect.poll(f.drafts).toEqual(['# Черновик']);
    await f.crash();
    f = await fixture(f.folder);
    await openDraft();
    await expect(f.content()).toHaveText('# Черновик');
    await f.crash();
    f = await fixture(f.folder);
    await openDraft();
    await expect(f.content()).toHaveText('# Черновик');
    await f.append('!');
    await expect.poll(f.drafts).toEqual(['# Черновик!']);
    await f.crash();
    f = await fixture(f.folder);
    await openDraft();
    await expect(f.content()).toHaveText('# Черновик!');
    expect(existsSync(target)).toBe(false);
    await f.configure({ savePaths: [target] });
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(target, 'utf8')).toBe('\uFEFF# Черновик!');
  } finally {
    await f.cleanup();
  }
});

test('P7.3: файловые черновики проверяют неизменный, изменённый и удалённый исходник', async () => {
  let f = await fixture();
  try {
    const names = ['same.txt', 'changed.txt', 'deleted.txt'];
    const paths = names.map((name) => join(f.folder, name));
    for (const [index, path] of paths.entries()) {
      await writeFile(path, 'База\r\n');
      await f.configure({ openPaths: [path] });
      await openDocument(f.page);
      await expect(f.page.getByRole('tab', { name: names[index], exact: true })).toBeVisible();
      await f.append(names[index]);
    }
    await expect
      .poll(async () => (await f.drafts()).sort())
      .toEqual(names.map((name) => 'База\r\n' + name).sort());
    for (const path of paths) expect(await readFile(path, 'utf8')).toBe('База\r\n');
    await f.crash();
    await writeFile(paths[1], 'Внешняя правка');
    await rm(paths[2]);
    f = await fixture(f.folder);
    const panel = f.page.getByRole('dialog', { name: 'Восстановление черновиков' });
    const restore = async (name) => {
      await clickCommand(f.page, 'Файл', 'Восстановление черновиков…');
      await panel.getByRole('listitem').filter({ hasText: name }).getByRole('button').click();
    };
    await f.configure({ openPaths: [paths[0]] });
    await openDocument(f.page);
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    await restore(names[0]);
    await expect(panel.getByRole('alert')).toContainText('Не удалось восстановить черновик');
    await panel.getByRole('button', { name: 'Закрыть восстановление' }).click();
    await expect(
      f.page.getByText('Документ уже открыт или открывается.', { exact: false }),
    ).toBeVisible();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    await f.page.getByRole('button', { name: `Закрыть ${names[0]}` }).click();
    await expect(f.page.getByRole('tab', { name: names[0] })).toHaveCount(0);
    await restore(names[0]);
    await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    expect(await readFile(paths[0], 'utf8')).toBe('База\r\n');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(paths[0], 'utf8')).toBe('База\r\nsame.txt');
    await restore(names[1]);
    await expect(f.page.getByLabel('Внешний файл')).toHaveText('Внешняя правка');
    await expect(f.page.getByLabel('Рабочая копия')).toHaveText('База\r\nchanged.txt');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    expect(await readFile(paths[1], 'utf8')).toBe('Внешняя правка');
    const copy = join(f.folder, 'copy.txt');
    await f.configure({ savePaths: [copy] });
    await f.page.getByRole('button', { name: 'Сохранить копию…', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(copy, 'utf8')).toBe('База\r\nchanged.txt');
    expect(await readFile(paths[1], 'utf8')).toBe('Внешняя правка');
    await restore(names[2]);
    await expect(f.page.getByRole('heading', { name: /Файл удалён/ })).toBeVisible();
    await expect(f.page.getByLabel('Рабочая копия')).toHaveText('База\r\ndeleted.txt');
    expect(existsSync(paths[2])).toBe(false);
  } finally {
    await f.cleanup();
  }
});

test('P7.5: лимит истории, авточерновики, восстановление версии и перезапуск после сбоя', async () => {
  let f = await fixture();
  try {
    const path = join(f.folder, 'acceptance.txt');
    await writeFile(path, 'A');
    await f.configure({ openPaths: [path] });
    await openDocument(f.page);
    const versions = () =>
      f.page.getByRole('list', { name: 'Сохранённые версии' }).getByRole('button');
    const readHistory = async () => {
      await clickCommand(f.page, 'Файл', 'История версий…');
      await expect(versions()).toHaveCount(5);
      const texts = [];
      for (let i = 0; i < 5; i++) {
        await versions().nth(i).click();
        const selected = f.page.getByLabel('Сохранённая версия', { exact: true });
        await expect(selected).toBeVisible();
        texts.push(await selected.textContent());
      }
      await f.page.getByRole('button', { name: 'Закрыть историю' }).click();
      return texts;
    };
    for (const [i, text] of ['B', 'C', 'D', 'E', 'F', 'G'].entries()) {
      await f.append(text);
      await clickCommand(f.page, 'Файл', 'Сохранить');
      await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
      await clickCommand(f.page, 'Файл', 'История версий…');
      await expect(versions()).toHaveCount(Math.min(i + 2, 5));
      await f.page.getByRole('button', { name: 'Закрыть историю' }).click();
      expect(await readFile(path, 'utf8')).toBe('A' + 'BCDEFG'.slice(0, i + 1));
    }
    const expected = ['ABCDEFG', 'ABCDEF', 'ABCDE', 'ABCD', 'ABC'];
    expect(await readHistory()).toEqual(expected);
    await f.append(' draft1');
    await expect.poll(f.drafts).toEqual(['ABCDEFG draft1']);
    await f.append(' draft2');
    await expect.poll(f.drafts).toEqual(['ABCDEFG draft1 draft2']);
    expect(await readFile(path, 'utf8')).toBe('ABCDEFG');
    expect(await readHistory()).toEqual(expected);
    await clickCommand(f.page, 'Файл', 'История версий…');
    await versions().nth(4).click();
    await expect(f.page.getByLabel('Сохранённая версия', { exact: true })).toHaveText('ABC');
    await f.page.getByRole('button', { name: 'Восстановить версию', exact: true }).click();
    await expect(f.page.getByLabel('Текущий документ', { exact: true })).toHaveText('ABC');
    await f.page.getByRole('button', { name: 'Закрыть историю' }).click();
    await expect(f.content()).toHaveText('ABC');
    expect(await readFile(path, 'utf8')).toBe('ABCDEFG');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path, 'utf8')).toBe('ABC');
    const restoredHistory = ['ABC', 'ABCDEFG', 'ABCDEF', 'ABCDE', 'ABCD'];
    await expect.poll(readHistory).toEqual(restoredHistory);
    await f.append(' after crash');
    await expect.poll(f.drafts).toEqual(['ABC after crash']);
    expect(await readHistory()).toEqual(restoredHistory);
    await f.crash();
    f = await fixture(f.folder);
    await f.page.getByRole('button', { name: 'Посмотреть черновики' }).click();
    const panel = f.page.getByRole('dialog', { name: 'Восстановление черновиков' });
    await panel
      .getByRole('listitem')
      .filter({ hasText: 'acceptance.txt' })
      .getByRole('button')
      .click();
    await expect(f.content()).toHaveText('ABC after crash');
    await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    expect(await readFile(path, 'utf8')).toBe('ABC');
    expect(await readHistory()).toEqual(restoredHistory);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path, 'utf8')).toBe('ABC after crash');
    await expect
      .poll(readHistory)
      .toEqual(['ABC after crash', 'ABC', 'ABCDEFG', 'ABCDEF', 'ABCDE']);
  } finally {
    await f.cleanup();
  }
});

test('P7.1: новый документ и Save As показывают историю текущего ресурса', async () => {
  const f = await fixture();
  try {
    const source = join(f.folder, 'source.txt');
    const target = join(f.folder, 'copy.txt');
    await writeFile(source, 'исходный');
    await createDocument(f.page, 'TXT');
    await clickCommand(f.page, 'Файл', 'История версий…');
    const dialog = f.page.getByRole('dialog', { name: 'История версий' });
    await expect(dialog).toBeVisible();
    await dialog.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(commandMenu(f.page, 'Файл')).toBeFocused();
    await clickCommand(f.page, 'Файл', 'История версий…');
    await expect(f.page.getByText('История появится после сохранения документа.')).toBeVisible();
    await f.page.getByRole('button', { name: 'Закрыть историю' }).click();
    await f.configure({ openPaths: [source], savePaths: [target] });
    await openDocument(f.page);
    const versions = f.page.getByRole('list', { name: 'Сохранённые версии' }).getByRole('button');
    await clickCommand(f.page, 'Файл', 'История версий…');
    await expect(versions).toHaveCount(1);
    await f.page.getByRole('button', { name: 'Закрыть историю' }).click();
    await f.append(' изменён');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await clickCommand(f.page, 'Файл', 'История версий…');
    await expect(versions).toHaveCount(2);
    await f.page.getByRole('button', { name: 'Закрыть историю' }).click();
    await clickCommand(f.page, 'Файл', 'Сохранить как…');
    await expect(f.page.getByRole('tab', { name: 'copy.txt', exact: true })).toBeVisible();
    await clickCommand(f.page, 'Файл', 'История версий…');
    await expect(versions).toHaveCount(1);
    await versions.first().click();
    await expect(f.page.getByLabel('Сохранённая версия', { exact: true })).toHaveText(
      'исходный изменён',
    );
    expect(await readFile(source, 'utf8')).toBe('исходный изменён');
  } finally {
    await f.cleanup();
  }
});

test('P7.1: история сравнивает и восстанавливает точный снимок одной undo без записи', async () => {
  const f = await fixture();
  try {
    const path = join(f.folder, 'history.txt');
    const original = 'Старый\r\nтекст\r';
    await writeFile(path, original);
    await f.configure({ openPaths: [path] });
    await openDocument(f.page);
    await f.append('новый');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path, 'utf8')).toBe(original + 'новый');
    await clickCommand(f.page, 'Файл', 'История версий…');
    const versions = f.page.getByRole('list', { name: 'Сохранённые версии' }).getByRole('button');
    await expect(versions).toHaveCount(2);
    await versions.nth(1).click();
    await expect(f.page.getByLabel('Сохранённая версия', { exact: true })).toHaveText(original);
    await f.page.getByRole('button', { name: 'Восстановить версию', exact: true }).click();
    await expect(f.page.getByLabel('Текущий документ', { exact: true })).toHaveText(original);
    await f.page.getByRole('button', { name: 'Закрыть историю' }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    expect(await readFile(path, 'utf8')).toBe(original + 'новый');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    await clickCommand(f.page, 'Правка', 'Повторить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path, 'utf8')).toBe(original);
  } finally {
    await f.cleanup();
  }
});

test('P5.3: пустой новый файл, Ctrl+S, имя и повторное открытие точного снимка', async () => {
  const f = await fixture();
  try {
    const path = join(f.folder, 'Новый файл.txt');
    await f.configure({ savePaths: [path] });
    await createDocument(f.page, 'TXT');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByRole('tab', { name: 'Новый файл.txt', exact: true })).toBeVisible();
    expect(await readFile(path, 'utf8')).toBe('');
    await f.append('Привет😀');
    await f.configure({ savePaths: [] });
    await f.content().press('ControlOrMeta+s');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path, 'utf8')).toBe('Привет😀');
    await f.page.getByRole('button', { name: 'Закрыть Новый файл.txt', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(0);
    await f.configure({ openPaths: [path] });
    await openDocument(f.page);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(['Привет😀']);
  } finally {
    await f.cleanup();
  }
});

test('P5.3: отмена/подтверждение Save As, точные переводы и неизменность старого файла', async () => {
  const f = await fixture();
  try {
    const source = join(f.folder, 'source.txt'),
      target = join(f.folder, 'target.txt'),
      text = 'A\r\nB\rC\n';
    await writeFile(source, text);
    await writeFile(target, 'preimage');
    await f.configure({ openPaths: [source], savePaths: [target], overwrite: false });
    await openDocument(f.page);
    await f.append('Z');
    await clickCommand(f.page, 'Файл', 'Сохранить как…');
    const overwrite = f.page.getByRole('dialog', { name: 'Заменить файл «target.txt»?' });
    if (process.platform === 'linux') {
      const cancel = overwrite.getByRole('button', { name: 'Отмена' });
      await expect(cancel).toBeFocused();
      await cancel.press('Escape');
      await expect(overwrite).toHaveCount(0);
    }
    await expect(f.page.getByRole('tab', { name: /^source.txt/ })).toContainText('*');
    expect(await readFile(target, 'utf8')).toBe('preimage');
    await f.configure({ savePaths: [target], overwrite: true });
    await f.content().press('ControlOrMeta+Shift+s');
    if (process.platform === 'linux')
      await overwrite.getByRole('button', { name: 'Заменить' }).click();
    await expect(f.page.getByRole('tab', { name: 'target.txt', exact: true })).toBeVisible();
    expect(await readFile(target, 'utf8')).toBe(text + 'Z');
    expect(await readFile(source, 'utf8')).toBe(text);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.getByRole('tab', { name: /^target.txt/ })).toContainText('*');
  } finally {
    await f.cleanup();
  }
});

test('P5.3: изменение цели во время подтверждения не перезаписывается', async () => {
  const f = await fixture();
  try {
    const path = join(f.folder, 'target.txt');
    await writeFile(path, 'before');
    await f.configure({ savePaths: [path], overwrite: true, mutateOnOverwrite: path });
    await createDocument(f.page, 'TXT');
    await f.append('ours');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    if (process.platform === 'linux') {
      const overwrite = f.page.getByRole('dialog', { name: 'Заменить файл «target.txt»?' });
      await expect(overwrite).toBeVisible();
      await writeFile(path, 'external during confirmation');
      await overwrite.getByRole('button', { name: 'Заменить' }).click();
    }
    await expect(f.page.getByRole('alert')).toContainText('Цель изменилась');
    expect(await readFile(path, 'utf8')).toBe('external during confirmation');
    await expect(f.page.getByRole('tab', { name: /^Без имени 1.txt/ })).toContainText('*');
  } finally {
    await f.cleanup();
  }
});

test('P5.3: CP1251/UTF-8 BOM и ошибка непредставимого текста без потери Unicode', async () => {
  const f = await fixture();
  try {
    const path = join(f.folder, 'cp.txt'),
      bytes = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 13, 10]);
    await writeFile(path, bytes);
    await f.configure({ openPaths: [path] });
    await openDocument(f.page);
    await expect(f.page.getByLabel('Кодировка', { exact: true })).toHaveValue('windows-1251');
    await f.append('!');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path)).toEqual(Buffer.concat([bytes, Buffer.from('!')]));
    await f.page.getByLabel('Настроить кодировку').click();
    await f.page.getByLabel('Кодировка', { exact: true }).selectOption('utf-8');
    await f.page.getByLabel('UTF-8 BOM', { exact: true }).check();
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path)).toEqual(
      Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from('Привет\r\n!')]),
    );
    const emoji = join(f.folder, 'emoji.txt');
    await f.configure({ savePaths: [emoji] });
    await createDocument(f.page, 'TXT');
    await f.append('😀');
    await f.page.getByLabel('Настроить кодировку').click();
    await f.page.getByLabel('Кодировка', { exact: true }).selectOption('windows-1251');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toContainText('нельзя точно сохранить');
    expect(existsSync(emoji)).toBe(false);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(['😀']);
    await f.configure({ savePaths: [emoji] });
    await f.page.getByLabel('Кодировка', { exact: true }).selectOption('utf-8');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByRole('tab', { name: 'emoji.txt', exact: true })).toBeVisible();
    expect(await readFile(emoji, 'utf8')).toBe('😀');
  } finally {
    await f.cleanup();
  }
});

test('P5.3/P7.4: Save/Discard/Cancel вкладки, очистка черновика и отмена выбора цели', async () => {
  const f = await fixture();
  try {
    await createDocument(f.page, 'TXT');
    await f.append('keep');
    await expect.poll(f.drafts).toEqual(['keep']);
    await f.page.getByRole('button', { name: 'Закрыть Без имени 1.txt', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(1);
    expect(await f.drafts()).toEqual(['keep']);
    await f.configure({ decision: 0, savePaths: [] });
    await f.page.getByRole('button', { name: 'Закрыть Без имени 1.txt', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(1);
    const path = join(f.folder, 'closed.txt');
    await f.configure({ decision: 0, savePaths: [path] });
    await f.page.getByRole('button', { name: 'Закрыть Без имени 1.txt', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(0);
    expect(await readFile(path, 'utf8')).toBe('keep');
    expect(await f.drafts()).toEqual([]);
    await createDocument(f.page, 'TXT');
    await f.append('discard');
    await expect.poll(f.drafts).toEqual(['discard']);
    await f.configure({ decision: 1 });
    await f.page.getByRole('button', { name: 'Закрыть Без имени 2.txt', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(0);
    expect(await f.drafts()).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test('P5.3: native quit отменяется, затем сохраняет несколько вкладок через handshake', async () => {
  const f = await fixture();
  try {
    await createDocument(f.page, 'TXT');
    await f.append('one');
    await createDocument(f.page, 'TXT');
    await f.append('two');
    await f.app.evaluate(({ app }) => app.quit());
    await expect(f.page.getByRole('alert')).toContainText('Закрытие отменено');
    await expect(f.page.getByRole('tab')).toHaveCount(2);
    expect(await f.page.evaluate(() => window.desktop.getStorageHealth())).toMatchObject({
      ok: true,
    });
    const one = join(f.folder, 'one.txt'),
      two = join(f.folder, 'two.txt');
    await f.configure({ decision: 0, savePaths: [one, two] });
    await f.app.close();
    expect(await readFile(one, 'utf8')).toBe('one');
    expect(await readFile(two, 'utf8')).toBe('two');
  } finally {
    await f.cleanup();
  }
});

test('P5.3: новый ввод в диалоге не подпадает под старое разрешение discard', async () => {
  const f = await fixture();
  try {
    await createDocument(f.page, 'TXT');
    await f.append('A');
    await f.app.evaluate(({ dialog }) => {
      dialog.showMessageBox = () =>
        new Promise((resolve) => {
          dialog.showMessageBox.resolve = resolve;
        });
    });
    await f.page.getByRole('button', { name: 'Закрыть Без имени 1.txt', exact: true }).click();
    await expect
      .poll(() => f.app.evaluate(({ dialog }) => typeof dialog.showMessageBox.resolve))
      .toBe('function');
    await f.append('B');
    await f.app.evaluate(({ dialog }) =>
      dialog.showMessageBox.resolve({ response: 1, checkboxChecked: false }),
    );
    await expect(f.page.getByRole('alert')).toContainText('новые правки');
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(['AB']);
    await expect(f.page.getByRole('tab')).toHaveCount(1);
  } finally {
    await f.cleanup();
  }
});

test('P5.3: beforeunload повторно проверяет одобренное закрытие без постоянного bypass', async () => {
  const f = await fixture();
  try {
    await f.page.evaluate(() => {
      window.addEventListener(
        'beforeunload',
        (event) => {
          event.preventDefault();
          event.returnValue = '';
        },
        { once: true },
      );
    });
    await f.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.once('will-prevent-unload', () => {
        window.setTitle('Unload prevented');
      });
      window.close();
    });
    await expect
      .poll(() =>
        f.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()),
      )
      .toBe('Unload prevented');
    expect(await f.page.evaluate(() => window.desktop.getStorageHealth())).toMatchObject({
      ok: true,
    });
    await createDocument(f.page, 'TXT');
    await f.append('new after prevented unload');
    await f.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect(f.page.getByRole('alert')).toContainText('Закрытие отменено');
    await expect(f.page.getByRole('tab')).toHaveCount(1);
    await f.configure({ decision: 1 });
    await f.app.close();
  } finally {
    await f.cleanup();
  }
});

test('P5.3: ошибка записи оставляет текст; после устранения причины save успешен', async () => {
  const f = await fixture();
  const directory = join(f.folder, 'documents');
  try {
    await mkdir(directory);
    const path = join(directory, 'readonly.txt');
    await writeFile(path, 'old');
    await f.configure({ openPaths: [path] });
    await openDocument(f.page);
    await f.append('new');
    await chmod(directory, 0o500);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toContainText('Файл не записан');
    expect(await readFile(path, 'utf8')).toBe('old');
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(['oldnew']);
    await chmod(directory, 0o700);
    await f.content().press('ControlOrMeta+s');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path, 'utf8')).toBe('oldnew');
  } finally {
    await chmod(directory, 0o700).catch(() => {});
    await f.cleanup();
  }
});

test('P5.3/P7.4: history-pending блокирует выход, reconcile не затирает внешний файл', async () => {
  const f = await fixture();
  try {
    const path = join(f.folder, 'pending.txt');
    await writeFile(path, 'old');
    await f.configure({ openPaths: [path] });
    await openDocument(f.page);
    await f.append('ours');
    await expect.poll(f.drafts).toEqual(['oldours']);
    const trigger = async (create) =>
      f.app.evaluate(({ app }, create) => {
        const require = process
            .getBuiltinModule('module')
            .createRequire(`${app.getAppPath()}/package.json`),
          Database = require('better-sqlite3');
        const db = new Database(
          process.getBuiltinModule('path').join(app.getPath('userData'), 'service.sqlite'),
        );
        try {
          db.exec(
            create
              ? "CREATE TRIGGER fail_gui_history BEFORE INSERT ON saved_versions BEGIN SELECT RAISE(ABORT, 'test'); END;"
              : 'DROP TRIGGER fail_gui_history',
          );
        } finally {
          db.close();
        }
      }, create);
    await trigger(true);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toContainText('история ожидает');
    expect(await readFile(path, 'utf8')).toBe('oldours');
    await expect.poll(f.drafts).toEqual([]);
    await f.app.evaluate(({ app }) => app.quit());
    await expect(f.page.getByText('Сначала проверьте незавершённое сохранение.')).toBeVisible();
    await expect(f.page.getByRole('tab', { name: 'pending.txt' })).toBeVisible();
    expect(await f.page.evaluate(() => window.desktop.getStorageHealth())).toMatchObject({
      ok: true,
    });
    await writeFile(path, 'external');
    await trigger(false);
    await f.page.getByRole('button', { name: 'Проверить сохранение', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path, 'utf8')).toBe('external');
  } finally {
    await f.cleanup();
  }
});
