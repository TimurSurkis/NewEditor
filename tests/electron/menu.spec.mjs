import { test, expect, _electron as electron } from '@playwright/test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { clickCommand, createDocument, openCommandMenu } from './commands.mjs';

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), 'neweditor-menu-'));
  const executablePath = process.env.NEWEDITOR_EXECUTABLE;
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
  });
  const page = await app.firstWindow();
  const close = async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].destroy());
    await app.close();
    await rm(folder, { recursive: true, force: true });
  };
  return { app, page, folder, close };
}

test('Стартовый экран: открытие файла и меню создания TXT или Markdown', async () => {
  const { page, close } = await fixture();
  try {
    const actions = page.locator('.workspace-empty-actions');
    await expect(actions.getByRole('button', { name: 'Открыть файл…' })).toBeVisible();
    const menu = actions.locator('details');
    const toggle = menu.locator('summary');
    await expect(toggle).toHaveText('Новый документ');
    await toggle.click();
    await expect(menu.getByRole('button', { name: 'Новый TXT' })).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Новый Markdown' })).toBeVisible();
    await toggle.press('Escape');
    await expect(toggle).toBeFocused();
    await expect(menu).not.toHaveAttribute('open', '');
    await toggle.click();
    await menu.getByRole('button', { name: 'Новый TXT' }).click();
    await expect(page.getByRole('tab', { selected: true })).toContainText('.txt');
    await page.getByRole('button', { name: /Закрыть Без имени.*\.txt/ }).click();
    await expect(actions).toBeVisible();
    await toggle.click();
    await menu.getByRole('button', { name: 'Новый Markdown' }).click();
    await expect(page.getByRole('tab', { selected: true })).toContainText('.md');
  } finally {
    await close();
  }
});

test('Меню файла и вида выполняют сценарии и закрываются с клавиатуры', async () => {
  const { page, close } = await fixture();
  try {
    const menu = page.getByRole('navigation', { name: 'Меню приложения' });
    const file = menu.getByText('Файл', { exact: true });
    await file.click();
    await expect(menu.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
    await file.press('Escape');
    await expect(file).toBeFocused();
    await expect(menu.getByRole('button', { name: 'Новый Markdown' })).toBeHidden();
    await file.click();
    await page.getByRole('heading', { name: 'Нет открытых документов' }).click();
    await expect(menu.getByRole('button', { name: 'Новый Markdown' })).toBeHidden();
    await file.click();
    await menu.getByRole('button', { name: 'Восстановление черновиков…' }).click();
    const recovery = page.getByRole('dialog', { name: 'Восстановление черновиков' });
    await expect(recovery).toBeVisible();
    await recovery.press('Escape');
    await file.click();
    await menu.getByRole('button', { name: 'Новый Markdown' }).click();
    await expect(page.getByRole('tab', { selected: true })).toContainText('.md');
    const source = page.locator('.workspace-source-editor .cm-content');
    await source.click();
    await page.keyboard.insertText('Тест');
    await menu.getByText('Правка', { exact: true }).click();
    await expect(menu.getByRole('button', { name: 'Вставить', exact: true })).toBeEnabled();
    await menu.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(source).toHaveText('');
    await menu.getByText('Правка', { exact: true }).click();
    await menu.getByRole('button', { name: 'Найти…', exact: true }).click();
    await expect(page.getByRole('textbox', { name: 'Найти', exact: true })).toBeFocused();
    await expect(page.getByRole('textbox', { name: 'Заменить на', exact: true })).toHaveCount(0);
    await page.getByRole('textbox', { name: 'Найти', exact: true }).press('Escape');
    await menu.getByText('Вид', { exact: true }).click();
    await menu.getByRole('button', { name: 'Визуальный', exact: true }).click();
    await expect(page.locator('.workspace-visual-editor .ProseMirror')).toBeVisible();
    await file.click();
    await menu.getByRole('button', { name: 'История версий…' }).click();
    await expect(page.getByRole('dialog', { name: 'История версий' })).toBeVisible();
    await page.getByRole('dialog', { name: 'История версий' }).press('Escape');
  } finally {
    await close();
  }
});

test('Команды буфера обмена используют активный редактор, plain text, PNG и общую отмену', async () => {
  test.skip(
    process.platform !== 'linux' || process.env.NEWEDITOR_TEST_CLIPBOARD !== '1',
    'Требуется изолированный X11-буфер и xclip',
  );
  const { app, page, folder, close } = await fixture();
  try {
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows()[0];
          if (window.isVisible()) window.focus();
          return window.isFocused();
        }),
      )
      .toBe(true);
    const edit = (name) => clickCommand(page, 'Правка', name);
    await createDocument(page, 'TXT');
    const source = page.locator('.workspace-source-editor .cm-content');
    await source.click();
    await page.keyboard.insertText('Текст');
    const menu = await openCommandMenu(page, 'Правка');
    await expect(menu.getByRole('button', { name: 'Копировать', exact: true })).toBeDisabled();
    await edit('Выделить всё');
    await edit('Копировать');
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('Текст');
    await expect(source).toHaveText('Текст');
    await edit('Вырезать');
    await expect(source).toHaveText('');
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('Текст');
    await edit('Вставить');
    await expect(source).toHaveText('Текст');
    await edit('Отменить');
    await expect(source).toHaveText('');
    await edit('Отменить');
    await expect(source).toHaveText('Текст');

    await createDocument(page, 'Markdown');
    await page.getByRole('button', { name: 'Визуальный режим', exact: true }).click();
    const visual = page.locator('.workspace-visual-editor .ProseMirror');
    await expect(visual).toBeVisible();
    await app.evaluate(({ clipboard, ClipboardItem }) =>
      clipboard.write([
        new ClipboardItem({ 'text/plain': '<b>текст</b>', 'text/html': '<b>HTML</b>' }),
      ]),
    );
    await edit('Вставить');
    await expect(visual).toHaveText('<b>текст</b>');
    await expect(visual.locator('b, strong')).toHaveCount(0);
    await edit('Выделить всё');
    await edit('Копировать');
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toBe(String.raw`\<b\>текст\<\/b\>`);
    await edit('Вырезать');
    await expect(source).toHaveText('');
    await edit('Отменить');
    await expect(source).toHaveText(String.raw`\<b\>текст\<\/b\>`);
    await page.getByRole('button', { name: 'Визуальный режим', exact: true }).click();
    await expect(visual).toHaveText('<b>текст</b>');

    const path = join(folder, 'Clipboard.md');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, path);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQiN0EAAHoAThqL12CAAAAAElFTkSuQmCC',
      'base64',
    );
    const clipboardImage = join(folder, 'system-clipboard.png');
    await writeFile(clipboardImage, png);
    execFileSync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-i', clipboardImage], {
      stdio: 'ignore',
    });
    await visual.press('End');
    await edit('Вставить');
    const image = visual.getByRole('img', { name: 'Изображение', exact: true });
    await expect(image).toBeVisible();
    const assets = await readdir(path + '.assets');
    expect(assets).toHaveLength(1);
    await clickCommand(page, 'Файл', 'Сохранить');
    await expect(page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(path, 'utf8')).toContain(`Clipboard.md.assets/${assets[0]}`);
    await edit('Отменить');
    await expect(image).toHaveCount(0);
  } finally {
    await close();
  }
});
