import { test, expect, _electron as electron } from '@playwright/test';
import { createDocument } from './commands.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('Системная тема меняет фон рабочего окна и редактора', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'neweditor-theme-'));
  const executablePath = process.env['NEWEDITOR_EXECUTABLE'];
  const env = {
    ...process.env,
    NEWEDITOR_USER_DATA: folder,
    ELECTRON_RENDERER_URL:
      process.env['NEWEDITOR_TEST_DEV'] === '1' ? 'http://127.0.0.1:5173/' : '',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: executablePath ? [] : [resolve('.')],
    env,
  });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ colorScheme: 'light' });
    await createDocument(page, 'TXT');
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(640, 480),
    );
    await expect
      .poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]))
      .toEqual([640, 480]);
    const panel = page.locator('.workspace-source-editor');
    const background = () =>
      panel.evaluate(
        (element) => element.ownerDocument.defaultView.getComputedStyle(element).backgroundColor,
      );
    await expect.poll(background).toBe('rgb(255, 255, 255)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(background).toBe('rgb(32, 36, 44)');
    const source = page.locator('.workspace-source-editor .cm-content');
    await expect(source).toBeVisible();
    await expect
      .poll(() =>
        source.evaluate(
          (element) => element.ownerDocument.defaultView.getComputedStyle(element).color,
        ),
      )
      .toBe('rgb(229, 233, 240)');
    await createDocument(page, 'Markdown');
    const toolbar = page.getByRole('group', { name: 'Панель Markdown' });
    await expect(toolbar).toBeVisible();
    await expect(toolbar.getByRole('button', { name: 'Жирный' }).locator('svg')).toHaveCount(1);
    await expect(
      toolbar.getByRole('button', { name: 'Маркированный список' }).locator('svg'),
    ).toHaveCount(1);
    expect((await toolbar.boundingBox()).height).toBeLessThan(48);
    await expect(page.getByText('Прототип Markdown', { exact: true })).toHaveCount(0);
    await expect(page.getByText(/SQLite готова/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Вставить таблицу…' })).toBeHidden();
    await toolbar.getByText('Таблица', { exact: true }).click();
    await expect(page.getByRole('button', { name: 'Вставить таблицу…' })).toBeInViewport();
    for (const name of [
      'Добавить строку',
      'Добавить столбец',
      'Удалить строку',
      'Удалить столбец',
      'Удалить таблицу',
    ]) {
      await expect(toolbar.getByRole('button', { name, exact: true }).locator('svg')).toHaveCount(
        1,
      );
    }
    await toolbar.getByText('Таблица', { exact: true }).press('Escape');
    await page
      .getByRole('navigation', { name: 'Меню приложения' })
      .getByText('Правка', { exact: true })
      .click();
    await page.getByRole('button', { name: 'Найти…', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Предыдущее' }).locator('svg')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Следующее' }).locator('svg')).toHaveCount(1);
    await page.getByRole('button', { name: 'Закрыть поиск' }).click();
    await page.getByRole('button', { name: 'Визуальный режим', exact: true }).click();
    const visual = page.locator('.workspace-visual-editor .ProseMirror');
    await expect(visual).toBeVisible();
    await expect
      .poll(() =>
        visual.evaluate(
          (element) => element.ownerDocument.defaultView.getComputedStyle(element).color,
        ),
      )
      .toBe('rgb(229, 233, 240)');
    await page.emulateMedia({ colorScheme: 'light' });
    const visualBackground = () =>
      page
        .locator('.workspace-visual-editor')
        .evaluate(
          (element) => element.ownerDocument.defaultView.getComputedStyle(element).backgroundColor,
        );
    await expect.poll(visualBackground).toBe('rgb(255, 255, 255)');
    const editor = await visual.boundingBox();
    expect(editor.height).toBeGreaterThan(300);
    const footer = await page.getByLabel('Состояние документа').boundingBox();
    expect(Math.abs(editor.y + editor.height - footer.y)).toBeLessThanOrEqual(1);
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.destroy());
    await app.close();
    await rm(folder, { recursive: true, force: true });
  }
});
