import { test, expect, _electron as electron } from '@playwright/test';
import { clickCommand, createDocument, openCommandMenu, openDocument } from './commands.mjs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import iconv from 'iconv-lite';

async function fixture(source, bom = false) {
  const folder = await mkdtemp(join(tmpdir(), 'neweditor-md-workspace-')),
    path = join(folder, 'Заметки.md');
  const original = Buffer.concat([
    bom ? Buffer.from([239, 187, 191]) : Buffer.alloc(0),
    Buffer.from(source),
  ]);
  await writeFile(path, original);
  const executablePath = process.env.NEWEDITOR_EXECUTABLE,
    env = {
      ...process.env,
      NEWEDITOR_USER_DATA: join(folder, 'profile'),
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
  const choose = async (openPath = path, savePath = null, close = 2) =>
    app.evaluate(
      ({ dialog }, input) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.openPath] });
        dialog.showSaveDialog = async () => ({
          canceled: !input.savePath,
          filePath: input.savePath,
        });
        dialog.showMessageBox = async () => {
          dialog.showMessageBox.calls++;
          return { response: input.close, checkboxChecked: false };
        };
        dialog.showMessageBox.calls = 0;
      },
      { openPath, savePath, close },
    );
  await choose();
  await openDocument(page);
  await expect(page.getByRole('tab')).toHaveCount(1);
  const mode = async (visual) => {
    await page
      .getByRole('button', { name: visual ? 'Визуальный режим' : 'Исходный режим', exact: true })
      .click();
    await expect(
      page.locator(
        visual ? '.workspace-visual-editor .ProseMirror' : '.workspace-source-editor .cm-content',
      ),
    ).toBeVisible();
  };
  const search = async (query, replacement) => {
    if (!(await page.getByRole('textbox', { name: 'Найти', exact: true }).count()))
      await clickCommand(page, 'Правка', 'Заменить…');
    await page.getByRole('textbox', { name: 'Найти', exact: true }).fill(query);
    if (replacement !== undefined)
      await page.getByRole('textbox', { name: 'Заменить на', exact: true }).fill(replacement);
  };
  const appendVisual = async (text) => {
    const paragraph = page.locator('.workspace-visual-editor .ProseMirror p').last();
    await paragraph.evaluate((element) => {
      element.closest('[contenteditable="true"]').focus();
      const end = document.createRange();
      end.selectNodeContents(element);
      end.collapse(false);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(end);
    });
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
  return { folder, path, app, page, choose, mode, search, appendVisual, cleanup, original };
}

test('Visual: четыре пробела перед абзацем создают блок кода по CommonMark', async () => {
  const f = await fixture('Текст');
  try {
    await f.mode(true);
    const visual = f.page.getByRole('textbox', { name: 'Визуальный редактор' });
    await visual.locator('p').evaluate((p) => {
      p.closest('[contenteditable="true"]').focus();
      window.getSelection().collapse(p.firstChild, 0);
    });
    for (let i = 0; i < 4; i++) await f.page.keyboard.press('Space');
    await expect(visual.locator('pre code')).toHaveText('Текст');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect.poll(() => readFile(f.path, 'utf8')).toBe('    Текст');
  } finally {
    await f.cleanup();
  }
});

for (const mode of ['Исходник', 'Визуальный']) {
  test(`${mode}: блочные команды и вставка без выделения в пустом документе`, async () => {
    const f = await fixture('');
    try {
      await f.mode(mode === 'Визуальный');
      const input = f.page.locator(
        mode === 'Визуальный'
          ? '.workspace-visual-editor .ProseMirror'
          : '.workspace-source-editor .cm-content',
      );
      const saveAndClear = async (expected) => {
        await clickCommand(f.page, 'Файл', 'Сохранить');
        await expect.poll(() => readFile(f.path, 'utf8')).toBe(expected);
        await input.press('ControlOrMeta+a');
        await input.press('Backspace');
      };
      for (const [label, marker, menu] of [
        ['Цитата', '> ', 'Ещё'],
        ['Список задач', '- [ ] ', 'Ещё'],
        ['Маркированный список', '- ', null],
        ['Нумерованный список', '1. ', null],
      ]) {
        if (menu) await clickCommand(f.page, menu, label);
        else await f.page.getByRole('button', { name: label, exact: true }).click();
        await f.page.keyboard.insertText('Текст');
        await saveAndClear(`${marker}Текст`);
      }

      await expect(f.page.getByRole('button', { name: 'Жирный', exact: true })).toBeDisabled();
      await f.page.getByLabel('Стиль блока Markdown').selectOption('2');
      await f.page.keyboard.insertText('Заголовок');
      await saveAndClear('## Заголовок');

      await clickCommand(f.page, 'Ещё', 'Код');
      await f.page.keyboard.insertText('code');
      await saveAndClear('```\ncode\n```');
      await clickCommand(f.page, 'Ещё', 'Разделитель');
      await saveAndClear('---');

      await clickCommand(f.page, 'Таблица', 'Вставить таблицу…');
      await f.page.getByRole('button', { name: 'Создать таблицу', exact: true }).click();
      await saveAndClear('|  |\n| --- |\n|  |');

      const url = 'https://example.test/';
      for (const [command, label, prefix] of [
        ['Ссылка…', 'Подпись ссылки', ''],
        ['Изображение…', 'Alt', '!'],
      ]) {
        await clickCommand(f.page, 'Вставка', command);
        await f.page.getByLabel(label, { exact: true }).fill('Текст');
        await f.page.getByLabel('Адрес', { exact: true }).fill(url);
        await f.page.getByRole('button', { name: 'Применить', exact: true }).click();
        await expect(f.page.getByRole('dialog')).toHaveCount(0);
        await saveAndClear(`${prefix}[Текст](${url})`);
      }

      await f.page.keyboard.insertText('Первый');
      await input.press('Enter');
      await clickCommand(f.page, 'Ещё', 'Цитата');
      await f.page.keyboard.insertText('Второй');
      await saveAndClear('Первый\n\n> Второй');
    } finally {
      await f.cleanup();
    }
  });
}

test('Visual: конечные пробелы двигают каретку и остаются в исходнике', async () => {
  const f = await fixture('Текст');
  try {
    await f.mode(true);
    const paragraph = f.page.locator('.workspace-visual-editor .ProseMirror p').first();
    await paragraph.click();
    await f.page.keyboard.press('End');
    const caretX = () =>
      paragraph.evaluate(() => window.getSelection().getRangeAt(0).getBoundingClientRect().x);
    const expectCaretAtEnd = (text) =>
      expect
        .poll(() =>
          paragraph.evaluate((p) => {
            const caret = window.getSelection();
            return { text: p.textContent, offset: caret.focusOffset };
          }),
        )
        .toEqual({ text, offset: text.length });

    const before = await caretX();
    await f.page.keyboard.press('Space');
    await f.page.keyboard.press('Space');
    await expectCaretAtEnd('Текст  ');
    expect(await caretX()).toBeGreaterThan(before);
    await expect(f.page.getByText('7 символов', { exact: true })).toBeVisible();
    await f.page.keyboard.press('Backspace');
    await expectCaretAtEnd('Текст ');
    await f.page.keyboard.press('Space');
    await f.page.keyboard.insertText('дальше');
    await expectCaretAtEnd('Текст  дальше');

    await f.page.keyboard.press('Space');
    await f.page.keyboard.press('Enter');
    await f.page.keyboard.insertText('Новый абзац');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect.poll(() => readFile(f.path, 'utf8')).toBe('Текст  дальше \n\nНовый абзац');
  } finally {
    await f.cleanup();
  }
});

test('Visual: пробелы после форматирования редактируются, явный перенос остаётся переносом', async () => {
  const f = await fixture('**Текст** \r\n\r\nПервая  \r\nВторая\r\n');
  try {
    await f.mode(true);
    const paragraphs = f.page.locator('.workspace-visual-editor .ProseMirror p');
    const formatted = paragraphs.first();
    await expect(formatted.locator('strong')).toHaveText('Текст');
    await expect(paragraphs.last().locator('br:not(.ProseMirror-trailingBreak)')).toHaveCount(1);
    await formatted.click();
    await f.page.keyboard.press('End');
    await f.page.keyboard.press('Space');
    await f.page.keyboard.insertText('дальше');
    await expect(formatted.locator('strong')).toHaveText('Текст');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect
      .poll(() => readFile(f.path, 'utf8'))
      .toBe('**Текст**  дальше\r\n\r\nПервая  \r\nВторая\r\n');
  } finally {
    await f.cleanup();
  }
});

test('P7.1: visual восстанавливает Markdown и BOM с общей undo/redo', async () => {
  const source = '# История\r\n\r\n_текст_\r\n';
  const f = await fixture(source, true);
  try {
    await f.mode(true);
    await f.appendVisual('!');
    await f.page.getByLabel('Настроить кодировку').click();
    await f.page.getByLabel('UTF-8 BOM').uncheck();
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const saved = await readFile(f.path);
    expect(saved.subarray(0, 3).equals(Buffer.from([239, 187, 191]))).toBe(false);
    await clickCommand(f.page, 'Файл', 'История версий…');
    const versions = f.page.getByRole('list', { name: 'Сохранённые версии' }).getByRole('button');
    await expect(versions).toHaveCount(2);
    await versions.nth(1).click();
    await expect(f.page.getByLabel('Сохранённая версия', { exact: true })).toHaveText(source);
    await f.page.getByRole('button', { name: 'Восстановить версию', exact: true }).click();
    await expect(f.page.getByLabel('Текущий документ', { exact: true })).toHaveText(source);
    await f.page.getByRole('button', { name: 'Закрыть историю' }).click();
    await expect(f.page.getByLabel('UTF-8 BOM')).toBeChecked();
    expect(await readFile(f.path)).toEqual(saved);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.getByLabel('UTF-8 BOM')).not.toBeChecked();
    await clickCommand(f.page, 'Правка', 'Повторить');
    await expect(f.page.getByLabel('UTF-8 BOM')).toBeChecked();
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path)).toEqual(f.original);
  } finally {
    await f.cleanup();
  }
});

test('P6.2 increment: mode/format/undo/save/reopen используют файловую сессию и точные CRLF/BOM', async () => {
  const source = '# Title\r\n\r\n_before_ word e\u0301😀\r\n',
    f = await fixture(source, true);
  try {
    const tabId = await f.page.getByRole('tab').getAttribute('id');
    const versions = () =>
      f.app.evaluate(({ app }) => {
        const require = process
            .getBuiltinModule('module')
            .createRequire(`${app.getAppPath()}/package.json`),
          Database = require('better-sqlite3');
        const db = new Database(
          process.getBuiltinModule('path').join(app.getPath('userData'), 'service.sqlite'),
        );
        try {
          return db.prepare('SELECT COUNT(*) AS n FROM saved_versions').get().n;
        } finally {
          db.close();
        }
      });
    const initialVersions = await versions();
    await f.mode(true);
    await f.mode(false);
    await f.mode(true);
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await versions()).toBe(initialVersions);
    expect(await readFile(f.path)).toEqual(f.original);
    await f.search('word');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await f.page.getByRole('button', { name: 'Закрыть поиск', exact: true }).click();
    await f.page.getByRole('button', { name: 'Жирный', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor strong')).toHaveText('word');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const expected = source.replace('word', '**word**');
    expect(await readFile(f.path)).toEqual(
      Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(expected)]),
    );
    await f.mode(false);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    await f.mode(true);
    await expect(f.page.locator('.workspace-visual-editor strong')).toHaveCount(0);
    await clickCommand(f.page, 'Правка', 'Повторить');
    await expect(f.page.locator('.workspace-visual-editor strong')).toHaveText('word');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await versions()).toBe(initialVersions + 1);
    expect(await f.page.getByRole('tab').getAttribute('id')).toBe(tabId);
    await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(0);
    await openDocument(f.page);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
      expected.split('\r\n'),
    );
    await expect(f.page.getByLabel('UTF-8 BOM', { exact: true })).toBeChecked();
  } finally {
    await f.cleanup();
  }
});

test('P6.2 increment: режимы/история двух MD изолированы, TXT не получает visual', async () => {
  const f = await fixture('# First\n\nA\n');
  try {
    await f.mode(true);
    const second = join(f.folder, 'Second.md');
    await writeFile(second, '# Second\n\nB\n');
    await f.choose(second);
    await openDocument(f.page);
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toBeVisible();
    await f.mode(true);
    await f.appendVisual('!');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    await f.page.getByRole('tab', { name: 'Заметки.md', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor h1')).toHaveText('First');
    await f.appendVisual('?');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('A');
    await f.page.getByRole('tab', { name: 'Second.md', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('B!');
    expect(await readFile(f.path, 'utf8')).toBe('# First\n\nA\n');
    expect(await readFile(second, 'utf8')).toBe('# Second\n\nB\\!\n');
    await createDocument(f.page, 'TXT');
    await expect(f.page.getByRole('button', { name: 'Визуальный режим', exact: true })).toHaveCount(
      0,
    );
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toBeVisible();
  } finally {
    await f.cleanup();
  }
});

test('P6.5: прокрутка visual сохраняется по вкладкам, поиск видит дальний блок', async () => {
  const source = Array.from({ length: 180 }, (_, i) => `Абзац ${i} marker${i}`).join('\n\n');
  const f = await fixture(source);
  const visual = f.page.locator('.workspace-visual-editor .ProseMirror');
  try {
    await f.mode(true);
    await visual.evaluate((element) => (element.scrollTop = 1000));
    const first = await visual.evaluate((element) => element.scrollTop);
    expect(first).toBeGreaterThan(900);
    const other = join(f.folder, 'Second.md');
    await writeFile(other, source);
    await f.choose(other);
    await openDocument(f.page);
    await f.mode(true);
    await visual.evaluate((element) => (element.scrollTop = 1600));
    const second = await visual.evaluate((element) => element.scrollTop);
    await f.page.getByRole('tab', { name: 'Заметки.md', exact: true }).click();
    await expect.poll(() => visual.evaluate((element) => element.scrollTop)).toBe(first);
    await f.page.getByRole('tab', { name: 'Second.md', exact: true }).click();
    await expect.poll(() => visual.evaluate((element) => element.scrollTop)).toBe(second);
    await f.search('marker170');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await expect(visual.locator('p', { hasText: 'marker170' })).toBeInViewport();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(source);
  } finally {
    await f.cleanup();
  }
});

test('Visual: Enter и заголовок сохраняют прокрутку длинного документа', async () => {
  const source = Array.from({ length: 180 }, (_, i) => `Абзац ${i} marker${i}`).join('\n\n');
  const f = await fixture(source);
  try {
    await f.mode(true);
    const visual = f.page.locator('.workspace-visual-editor .ProseMirror');
    await visual.locator('p').nth(140).click();
    await visual.press('End');
    const before = await visual.evaluate((element) => element.scrollTop);
    expect(before).toBeGreaterThan(1000);
    await visual.press('Enter');
    await expect.poll(() => visual.evaluate((element) => element.scrollTop)).toBeGreaterThan(1000);
    await f.page.keyboard.insertText('Новый раздел');
    await f.page.getByRole('combobox', { name: 'Стиль блока Markdown' }).selectOption('2');
    await expect(visual.locator('h2', { hasText: 'Новый раздел' })).toBeVisible();
    await expect.poll(() => visual.evaluate((element) => element.scrollTop)).toBeGreaterThan(1000);
    const withinEditor = await visual
      .locator('h2', { hasText: 'Новый раздел' })
      .evaluate((heading) => {
        const bounds = heading.getBoundingClientRect();
        const editor = heading.closest('.ProseMirror').getBoundingClientRect();
        return bounds.top >= editor.top && bounds.bottom <= editor.bottom;
      });
    expect(withinEditor).toBe(true);
  } finally {
    await f.cleanup();
  }
});

test('P6.5: исходная прокрутка независима по вкладкам', async () => {
  const source = Array.from({ length: 240 }, (_, i) => `Абзац ${i} marker${i}`).join('\n\n');
  const f = await fixture(source);
  try {
    const scroller = f.page.locator('.workspace-source-editor .cm-scroller');
    const scrollTop = () => scroller.evaluate((element) => element.scrollTop);
    await scroller.evaluate((element) => element.scrollTo(0, 1000));
    await f.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const first = await scrollTop();
    expect(first).toBeGreaterThan(900);
    const other = join(f.folder, 'Second.md');
    await writeFile(other, source);
    await f.choose(other);
    await openDocument(f.page);
    await expect(f.page.getByRole('tab', { name: 'Second.md', exact: true })).toBeVisible();
    await scroller.evaluate((element) => element.scrollTo(0, 1600));
    await f.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const second = await scrollTop();
    await f.page.getByRole('tab', { name: 'Заметки.md', exact: true }).evaluate((el) => el.click());
    await expect.poll(async () => Math.abs((await scrollTop()) - first)).toBeLessThan(50);
    await f.page.getByRole('tab', { name: 'Second.md', exact: true }).evaluate((el) => el.click());
    await expect.poll(async () => Math.abs((await scrollTop()) - second)).toBeLessThan(50);
    await f.search('marker220');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await expect(f.page.locator('.cm-line', { hasText: 'marker220' })).toBeInViewport();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(source);
  } finally {
    await f.cleanup();
  }
});

test('Markdown: переключение режимов переносит видимый фрагмент, а не число пикселей', async () => {
  const source = Array.from({ length: 180 }, (_, i) => `# Раздел ${i}\n\nТекст ${i}.`).join('\n\n');
  const f = await fixture(source);
  const visual = f.page.locator('.workspace-visual-editor .ProseMirror');
  const scroller = f.page.locator('.workspace-source-editor .cm-scroller');
  const nearTop = (line, selector) =>
    line.evaluate((element, selector) => {
      const top = element.getBoundingClientRect().top;
      const edge = element.closest(selector).getBoundingClientRect().top;
      return Math.abs(top - edge) < 70;
    }, selector);
  try {
    await f.mode(true);
    await visual.getByRole('heading', { name: 'Раздел 55', exact: true }).evaluate((heading) => {
      const editor = heading.closest('.ProseMirror');
      editor.scrollTop += heading.getBoundingClientRect().top - editor.getBoundingClientRect().top;
    });
    await f.mode(false);
    await expect
      .poll(() => nearTop(scroller.getByText('# Раздел 55', { exact: true }), '.cm-scroller'))
      .toBe(true);
    const heading = scroller.getByText('# Раздел 60', { exact: true });
    await heading.evaluate((line) => {
      const editor = line.closest('.cm-scroller');
      editor.scrollTop += line.getBoundingClientRect().top - editor.getBoundingClientRect().top;
    });
    await f.mode(true);
    await expect
      .poll(() =>
        nearTop(visual.getByRole('heading', { name: 'Раздел 60', exact: true }), '.ProseMirror'),
      )
      .toBe(true);
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
  } finally {
    await f.cleanup();
  }
});

test('P6.5 MG-02: Markdown Windows-1251 сохраняет CRLF и нетронутые фрагменты после visual undo/reopen', async () => {
  const source = '# Заголовок\r\n\r\nТекст *важно* и [ссылка](путь.md).\r\n';
  const f = await fixture(iconv.encode(source, 'windows-1251'));
  try {
    await expect(f.page.getByLabel('Кодировка', { exact: true })).toHaveValue('windows-1251');
    await f.mode(true);
    await f.search('важно');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await f.page.getByRole('button', { name: 'Закрыть поиск', exact: true }).click();
    await f.page.getByRole('button', { name: 'Жирный', exact: true }).click();
    await f.mode(false);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await clickCommand(f.page, 'Правка', 'Повторить');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const expected = source.replace('*важно*', '***важно***');
    expect(await readFile(f.path)).toEqual(iconv.encode(expected, 'windows-1251'));
    await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
    await openDocument(f.page);
    await expect(f.page.getByLabel('Кодировка', { exact: true })).toHaveValue('windows-1251');
    await f.mode(true);
    await expect(f.page.locator('.workspace-visual-editor strong')).toHaveText('важно');
    expect(await readFile(f.path)).toEqual(iconv.encode(expected, 'windows-1251'));
  } finally {
    await f.cleanup();
  }
});

test('P6.5 MG-04: многострочная замена различает NFD и NFC и отменяется одной транзакцией', async () => {
  const source = 'NFD e\u0301\nnext NFD e\u0301\nnext\n\nNFC é\nnext\n';
  const f = await fixture(source);
  try {
    await f.mode(true);
    await f.search('e\u0301\nnext', 'замена');
    await f.page.getByRole('button', { name: 'Заменить всё', exact: true }).click();
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toContainText('замена');
    const expected = source.replaceAll('e\u0301\nnext', 'замена');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(expected);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(source);
  } finally {
    await f.cleanup();
  }
});

test('P6.5 MG-03: visual history-pending и reconcile сохраняют новый ввод и внешнее изменение', async () => {
  const source = '# Документ\n\nТекст\n';
  const f = await fixture(source);
  try {
    await f.mode(true);
    await f.appendVisual(' до');
    const trigger = (create) =>
      f.app.evaluate(({ app }, create) => {
        const require = process
          .getBuiltinModule('module')
          .createRequire(`${app.getAppPath()}/package.json`);
        const Database = require('better-sqlite3');
        const db = new Database(
          process.getBuiltinModule('path').join(app.getPath('userData'), 'service.sqlite'),
        );
        try {
          db.exec(
            create
              ? "CREATE TRIGGER fail_md_history BEFORE INSERT ON saved_versions BEGIN SELECT RAISE(ABORT, 'test'); END;"
              : 'DROP TRIGGER fail_md_history',
          );
        } finally {
          db.close();
        }
      }, create);
    await trigger(true);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toContainText('история ожидает');
    expect(await readFile(f.path, 'utf8')).toBe('# Документ\n\nТекст до\n');
    await f.appendVisual(' после');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('Текст до после');
    await writeFile(f.path, 'Внешний текст\n');
    await trigger(false);
    await f.page.getByRole('button', { name: 'Проверить сохранение', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toContainText('Конфликт');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('Текст до после');
    expect(await readFile(f.path, 'utf8')).toBe('Внешний текст\n');
  } finally {
    await f.cleanup();
  }
});

test('P6.2 increment: видимый find остаётся visual, URL/replace-all открывают source и общую undo', async () => {
  const source = 'Visible word [label](https://example.test/path).\n',
    f = await fixture(source);
  try {
    await f.mode(true);
    await f.search('word', '$1');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await expect(
      f.page.getByRole('button', { name: 'Визуальный режим', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await f.search('example');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toBeVisible();
    await f.search('word');
    await f.mode(true);
    await f.page.getByRole('button', { name: 'Заменить всё', exact: true }).click();
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText([
      'Visible $1 [label](https://example.test/path).',
      '',
    ]);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
      source.split('\n'),
    );
    expect(await readFile(f.path)).toEqual(f.original);
  } finally {
    await f.cleanup();
  }
});

test('P6.2 increment: HTML/remote images не исполняются, paste только plain text, отказ сохраняет payload', async () => {
  const f = await fixture(
    '<script>globalThis.mdExecuted=true</script>\n\n![pixel](https://remote.test/pixel.png)\n\nParagraph.\n',
  );
  const remote = [];
  f.page.on('request', (request) => {
    if (/remote\.test/.test(request.url())) remote.push(request.url());
  });
  try {
    await f.mode(true);
    await expect(
      f.page.locator(
        '.workspace-visual-editor script, .workspace-visual-editor img:not(.ProseMirror-separator), .workspace-visual-editor img[src], .workspace-visual-editor img[srcset], .workspace-visual-editor iframe, .workspace-visual-editor [href]',
      ),
    ).toHaveCount(0);
    expect(await f.page.evaluate(() => globalThis.mdExecuted)).toBeUndefined();
    await f.page.locator('.workspace-visual-editor [data-opaque]').dblclick();
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toBeVisible();
    await f.mode(true);
    const paragraph = f.page.locator('.workspace-visual-editor p').last();
    await paragraph.click();
    await paragraph.press('End');
    const paste = (plain, html) =>
      f.page.evaluate(
        ({ plain, html }) => {
          const data = new window.DataTransfer();
          if (plain !== null) data.setData('text/plain', plain);
          data.setData('text/html', html);
          document.querySelector('.workspace-visual-editor .ProseMirror').dispatchEvent(
            new window.ClipboardEvent('paste', {
              clipboardData: data,
              bubbles: true,
              cancelable: true,
            }),
          );
        },
        { plain, html },
      );
    await paste(
      '*literal*',
      '<img src="https://remote.test/evil" onerror="globalThis.mdExecuted=true">',
    );
    await expect(paragraph).toHaveText('Paragraph.*literal*');
    await expect(
      f.page.locator(
        '.workspace-visual-editor em, .workspace-visual-editor strong, .workspace-visual-editor img:not(.ProseMirror-separator), .workspace-visual-editor img[src]',
      ),
    ).toHaveCount(0);
    await paste(null, '<script>globalThis.mdExecuted=true</script>');
    await expect(f.page.getByRole('alert')).toContainText('HTML не вставляется');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      '<script>globalThis.mdExecuted=true</script>',
    );
    await paste('replacement', '<b>ignored</b>');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      '<script>globalThis.mdExecuted=true</script>',
    );
    await f.page
      .getByRole('button', { name: 'Отбросить неподтверждённый ввод', exact: true })
      .click();
    await paste('line1\n\n', '<b>ignored</b>');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      'line1\n\n',
    );
    await expect(
      f.page.getByRole('button', { name: 'Исходный режим', exact: true }),
    ).toBeDisabled();
    await f.page
      .getByRole('button', { name: 'Отбросить неподтверждённый ввод', exact: true })
      .click();
    await f.mode(false);
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toContainText(
      'Paragraph.\\*literal\\*',
    );
    expect(remote).toEqual([]);
    expect(await f.page.evaluate(() => globalThis.mdExecuted)).toBeUndefined();
    expect(await readFile(f.path)).toEqual(f.original);
  } finally {
    await f.cleanup();
  }
});

test('P6.2 increment: source→visual и save/close ждут настоящий CDP-IME', async () => {
  const source = '# Doc\n\nA\n',
    f = await fixture(source);
  try {
    const cdp = await f.app.context().newCDPSession(f.page),
      content = f.page.locator('.workspace-source-editor .cm-content');
    await content.click();
    await content.press('ControlOrMeta+End');
    await cdp.send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
    await f.page
      .getByRole('button', { name: 'Визуальный режим', exact: true })
      .evaluate((button) => button.click());
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toBeVisible();
    await cdp.send('Input.insertText', { text: '日本' });
    await expect(f.page.locator('.workspace-visual-editor .ProseMirror')).toBeVisible();
    const paragraph = f.page.locator('.workspace-visual-editor p').last();
    await paragraph.click();
    await f.page.locator('.workspace-visual-editor .ProseMirror').press('ControlOrMeta+End');
    await cdp.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
    await expect(f.page.getByText('Завершите ввод для перехода', { exact: true })).toBeVisible();
    await f.page.evaluate(() =>
      [...document.querySelectorAll('button')]
        .find((button) => button.textContent === 'Сохранить')
        .click(),
    );
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранение…');
    expect(await readFile(f.path, 'utf8')).toBe(source);
    await cdp.send('Input.insertText', { text: '中' });
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(source + '日本中');
    await paragraph.click();
    await f.page.locator('.workspace-visual-editor .ProseMirror').press('ControlOrMeta+End');
    await expect
      .poll(() =>
        paragraph.evaluate((element) => {
          const selection = window.getSelection(),
            range = document.createRange();
          range.selectNodeContents(element);
          range.setEnd(selection.anchorNode, selection.anchorOffset);
          return selection.isCollapsed && range.toString().length === element.textContent.length;
        }),
      )
      .toBe(true);
    await cdp.send('Input.imeSetComposition', { text: '文', selectionStart: 1, selectionEnd: 1 });
    await expect(f.page.getByText('Завершите ввод для перехода', { exact: true })).toBeVisible();
    await f.page.evaluate(() =>
      document.querySelector('button[aria-label="Закрыть Заметки.md"]').click(),
    );
    expect(await f.app.evaluate(({ dialog }) => dialog.showMessageBox.calls)).toBe(0);
    await cdp.send('Input.insertText', { text: '文' });
    await expect(f.page.getByRole('alert').last()).toContainText('Закрытие отменено');
    await expect(f.page.getByRole('tab')).toHaveCount(1);
    expect(await readFile(f.path, 'utf8')).toBe(source + '日本中');
    await f.choose(f.path, null, 0);
    await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(0);
    expect(await readFile(f.path, 'utf8')).toBe(source + '日本中文');
  } finally {
    await f.cleanup();
  }
});

test('P6.2 increment: visual перечитывает clean; dirty-конфликт сохраняет рабочую копию через Save As', async () => {
  const f = await fixture('# Doc\n\nOriginal.\n');
  try {
    await f.mode(true);
    await writeFile(f.path, '# Doc\n\nExternal.\n');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('External.');
    await f.appendVisual('ours');
    await writeFile(f.path, '# Doc\n\nOther.\n');
    await expect(f.page.getByLabel('Внешний файл', { exact: true })).toHaveText(
      '# Doc\n\nOther.\n',
    );
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('External.ours');
    const copy = join(f.folder, 'Copy.md');
    await f.choose(f.path, copy);
    await f.page.getByRole('button', { name: 'Сохранить копию…', exact: true }).click();
    await expect(f.page.getByRole('tab', { name: 'Copy.md', exact: true })).toBeVisible();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(copy, 'utf8')).toBe('# Doc\n\nExternal.ours\n');
    expect(await readFile(f.path, 'utf8')).toBe('# Doc\n\nOther.\n');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('External.ours');
  } finally {
    await f.cleanup();
  }
});

test('P6.2 increment: IME внутри inert-ссылки сохраняет mark, URL/title и соседние байты', async () => {
  const source = '# Doc\r\n\r\n[слово](https://example.test/path "Title") tail\r\n',
    f = await fixture(source);
  try {
    await f.mode(true);
    const link = f.page.locator('.workspace-visual-editor [data-markdown-link]');
    await expect(link).toHaveText('слово');
    await expect(link).toHaveAttribute('data-markdown-link', '0');
    await expect(f.page.locator('.workspace-visual-editor [href]')).toHaveCount(0);
    await f.search('ов');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await f.page.getByRole('button', { name: 'Закрыть поиск', exact: true }).click();
    await f.page.locator('.workspace-visual-editor .ProseMirror').focus();
    const cdp = await f.app.context().newCDPSession(f.page);
    await cdp.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '中' });
    await expect(link).toHaveText('сл中о');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveCount(0);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(source.replace('слово', 'сл中о'));
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(link).toHaveText('слово');
  } finally {
    await f.cleanup();
  }
});

async function visualSelection(f, needle, edge) {
  await f.search(needle);
  await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
  await f.page.getByRole('button', { name: 'Закрыть поиск', exact: true }).click();
  const editor = f.page.locator('.workspace-visual-editor .ProseMirror');
  await editor.focus();
  if (edge) await editor.press(edge === 'start' ? 'ArrowLeft' : 'ArrowRight');
  return editor;
}
async function plainPaste(page, text) {
  await page.evaluate((text) => {
    const data = new window.DataTransfer();
    data.setData('text/plain', text);
    document.querySelector('.workspace-visual-editor .ProseMirror').dispatchEvent(
      new window.ClipboardEvent('paste', {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
}

for (const id of ['MV-03', 'MV-04']) {
  test(`P6.2 completion: ${id}, reference-ссылка и общие undo/save`, async () => {
    const cases = JSON.parse(
        await readFile('docs/specifications/fixtures/spec-markdown-v1-cases.json', 'utf8'),
      ).cases,
      c = cases.find((c) => c.id === id),
      f = await fixture(c.source);
    try {
      await f.mode(true);
      await visualSelection(f, c.selection.select);
      if (id === 'MV-03') await clickCommand(f.page, 'Вставка', 'Снять ссылку');
      else {
        await clickCommand(f.page, 'Вставка', 'Ссылка…');
        await f.page.getByLabel('Адрес', { exact: true }).fill(c.action.url);
        await f.page.getByLabel('Заголовок ссылки', { exact: true }).fill(c.action.title);
        await f.page
          .getByRole('checkbox', { name: 'Преобразовать это reference-употребление в inline' })
          .check();
        await f.page.getByRole('button', { name: 'Применить', exact: true }).click();
        await expect(f.page.getByRole('dialog')).toHaveCount(0);
      }
      await clickCommand(f.page, 'Файл', 'Сохранить');
      await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
      expect(await readFile(f.path, 'utf8')).toBe(c.expected);
      await clickCommand(f.page, 'Правка', 'Отменить');
      await clickCommand(f.page, 'Файл', 'Сохранить');
      await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
      expect(await readFile(f.path, 'utf8')).toBe(c.source);
    } finally {
      await f.cleanup();
    }
  });
}
test('P6.2 completion: Ctrl+K, unsafe/alt-only, явное подтверждение и fragment', async () => {
  const f = await fixture('# Target\n\nold and [jump](#target).\n\n![old alt](javascript:bad)\n');
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'old');
    await editor.press('ControlOrMeta+k');
    await f.page.getByLabel('Адрес', { exact: true }).fill('https://example.test/');
    await f.page.getByRole('button', { name: 'Применить', exact: true }).click();
    await expect(f.page.getByRole('dialog')).toHaveCount(0);
    await visualSelection(f, 'old');
    await f.app.evaluate(({ dialog, shell }) => {
      globalThis.linkOpened = [];
      globalThis.linkConfirm = [];
      dialog.showMessageBox = async (_window, options) => {
        globalThis.linkConfirm.push(options.detail);
        return { response: 0 };
      };
      shell.openExternal = async (url) => {
        globalThis.linkOpened.push(url);
      };
    });
    await clickCommand(f.page, 'Вставка', 'Открыть ссылку');
    await expect
      .poll(() => f.app.evaluate(() => globalThis.linkOpened))
      .toEqual(['https://example.test/']);
    expect(await f.app.evaluate(() => globalThis.linkConfirm)).toEqual(['https://example.test/']);
    await f.page.locator('.workspace-visual-editor [data-image-alt]').click();
    await clickCommand(f.page, 'Вставка', 'Изображение…');
    await f.page.getByLabel('Alt', { exact: true }).fill('new alt');
    await f.page.getByRole('button', { name: 'Применить', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor [data-image-alt]')).toHaveAttribute(
      'data-image-alt',
      'new alt',
    );
    await visualSelection(f, 'jump');
    await clickCommand(f.page, 'Вставка', 'Открыть ссылку');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(
      '# Target\n\n[old](https://example.test/) and [jump](#target).\n\n![new alt](javascript:bad)\n',
    );
    expect(await f.app.evaluate(() => globalThis.linkOpened)).toEqual(['https://example.test/']);
  } finally {
    await f.cleanup();
  }
});

test('P6.5 MG-06: опасные inline/reference адреса не доходят до shell, HTTPS требует подтверждения', async () => {
  const source =
    '[unsafe](JaVaScRiPt:alert%281%29) [reference][bad] [network](//host/path) ' +
    '[credentials](https://user:pass@example.test/) [safe](HTTPS://EXAMPLE.TEST/path)\n\n' +
    '[bad]: javascript&#x3A;alert\n';
  const f = await fixture(source);
  try {
    await f.app.evaluate(({ dialog, shell }) => {
      globalThis.auditOpened = [];
      globalThis.auditConfirm = [];
      globalThis.auditApproved = false;
      dialog.showMessageBox = async (_window, options) => {
        globalThis.auditConfirm.push(options.detail);
        return { response: globalThis.auditApproved ? 0 : 1 };
      };
      shell.openExternal = async (url) => globalThis.auditOpened.push(url);
    });
    await f.mode(true);
    for (const label of ['unsafe', 'reference', 'network', 'credentials']) {
      await visualSelection(f, label);
      await clickCommand(f.page, 'Вставка', 'Открыть ссылку');
      await expect(
        f.page.getByText('Адрес доступен для копирования, но его открытие запрещено'),
      ).toBeVisible();
    }
    expect(await f.app.evaluate(() => [globalThis.auditConfirm, globalThis.auditOpened])).toEqual([
      [],
      [],
    ]);
    await visualSelection(f, 'safe');
    await clickCommand(f.page, 'Вставка', 'Открыть ссылку');
    await expect
      .poll(() => f.app.evaluate(() => globalThis.auditConfirm))
      .toEqual(['https://example.test/path']);
    expect(await f.app.evaluate(() => globalThis.auditOpened)).toEqual([]);
    await f.app.evaluate(() => (globalThis.auditApproved = true));
    await clickCommand(f.page, 'Вставка', 'Открыть ссылку');
    await expect
      .poll(() => f.app.evaluate(() => globalThis.auditOpened))
      .toEqual(['https://example.test/path']);
    expect(await readFile(f.path, 'utf8')).toBe(source);
  } finally {
    await f.cleanup();
  }
});

test('P6.5 MG-01: reference-image alt, URL/title и удаление в visual сохраняют definition', async () => {
  const source = '![старый][ref] [обычная][ref]\n\n[ref]: image.png "старый title"\n';
  const f = await fixture(source);
  try {
    await f.mode(true);
    const image = f.page.locator('.workspace-visual-editor [data-image-alt]');
    await image.click();
    await clickCommand(f.page, 'Вставка', 'Изображение…');
    await f.page.getByLabel('Alt', { exact: true }).fill('новый');
    await f.page.getByRole('button', { name: 'Применить', exact: true }).click();
    await expect(image).toHaveAttribute('data-image-alt', 'новый');
    await image.click();
    await clickCommand(f.page, 'Вставка', 'Изображение…');
    await f.page.getByLabel('Адрес', { exact: true }).fill('other.png');
    await f.page.getByLabel('Заголовок ссылки', { exact: true }).fill('новый title');
    await f.page
      .getByRole('checkbox', { name: 'Преобразовать это reference-употребление в inline' })
      .check();
    await f.page.getByRole('button', { name: 'Применить', exact: true }).click();
    await expect(f.page.getByRole('dialog')).toHaveCount(0);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const expected =
      '![новый](other.png "новый title") [обычная][ref]\n\n[ref]: image.png "старый title"\n';
    expect(await readFile(f.path, 'utf8')).toBe(expected);
    await image.click();
    await clickCommand(f.page, 'Вставка', 'Изображение…');
    await f.page.getByRole('button', { name: 'Удалить изображение', exact: true }).click();
    await expect(image).toHaveCount(0);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(image).toHaveAttribute('data-image-alt', 'новый');
    expect(await readFile(f.path, 'utf8')).toBe(expected);
  } finally {
    await f.cleanup();
  }
});

test('P6.5 MG-03: устаревший диалог ссылки после metadata-правки не меняет исходник', async () => {
  const source = 'Текст old после.\n';
  const f = await fixture(source);
  try {
    await f.mode(true);
    await visualSelection(f, 'old');
    await clickCommand(f.page, 'Вставка', 'Ссылка…');
    const dialog = f.page.getByRole('dialog', { name: 'Ссылка Markdown' });
    await dialog.getByLabel('Адрес', { exact: true }).fill('https://example.test/keep');
    await f.page.getByLabel('Кодировка', { exact: true }).evaluate((element) => {
      element.value = 'windows-1251';
      element.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(f.page.getByLabel('Кодировка', { exact: true })).toHaveValue('windows-1251');
    await dialog.getByRole('button', { name: 'Применить', exact: true }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog.getByLabel('Адрес', { exact: true })).toHaveValue(
      'https://example.test/keep',
    );
    expect(await readFile(f.path, 'utf8')).toBe(source);
    await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('Текст old после.');
  } finally {
    await f.cleanup();
  }
});

test('P6.2 completion: mixed/частичное снятие в DOM сохраняет остальные стили', async () => {
  const f = await fixture('a **b** c\n\n**abcd**\n');
  try {
    await f.mode(true);
    await selectVisualBlocks(f.page, 'a ', ' c');
    await f.page.getByRole('button', { name: 'Жирный', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor p').first().locator('strong')).toHaveText(
      'a b c',
    );
    await visualSelection(f, 'abcd');
    await f.page.evaluate(() => {
      const text = document.querySelectorAll('.workspace-visual-editor p strong')[1].firstChild;
      const range = document.createRange();
      range.setStart(text, 1);
      range.setEnd(text, 3);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await f.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    await f.page.getByRole('button', { name: 'Жирный', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor p').nth(1).locator('strong')).toHaveText([
      'a',
      'd',
    ]);
  } finally {
    await f.cleanup();
  }
});
test('P6.2 completion: стабильный task-key после локального сдвига source', async () => {
  const f = await fixture('old\n\n- [ ] first\n- [x] second\n');
  try {
    await f.mode(true);
    await visualSelection(f, 'old');
    await f.page.keyboard.insertText('longer text');
    await f.page.getByRole('checkbox', { name: 'Задача', exact: true }).nth(1).click();
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe('longer text\n\n- [ ] first\n- [ ] second\n');
  } finally {
    await f.cleanup();
  }
});
test('P6.2 completion: multi-paragraph replace и Delete через opaque не удаляют скрытый source', async () => {
  const f = await fixture('alpha\n\nbeta\n\n<div>raw</div>\n');
  try {
    await f.mode(true);
    await selectVisualBlocks(f.page, 'pha', 'be');
    await f.page.keyboard.insertText('X');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('alXta');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText(['alpha', 'beta']);
    const editor = f.page.locator('.workspace-visual-editor .ProseMirror');
    await editor.focus();
    await editor.press('ControlOrMeta+a');
    await editor.press('Delete');
    await expect(f.page.getByRole('alert')).toContainText('исходном режиме');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveCount(0);
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText(['alpha', 'beta']);
    const dismiss = f.page.getByRole('button', { name: 'Закрыть сообщение' });
    await expect(dismiss).toHaveCSS('border-top-style', 'solid');
    await dismiss.click();
    await expect(editor).toBeFocused();
    await editor.focus();
    await editor.press('ControlOrMeta+a');
    await f.page.evaluate(() => {
      const data = new window.DataTransfer();
      document.querySelector('.workspace-visual-editor .ProseMirror').dispatchEvent(
        new window.ClipboardEvent('cut', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(f.page.getByRole('alert')).toContainText(
      'Вырезание защищённой разметки требует исходный режим',
    );
    await expect(f.page.locator('.workspace-visual-editor [data-opaque]')).toHaveText(
      '<div>raw</div>',
    );
    expect(await readFile(f.path)).toEqual(f.original);
  } finally {
    await f.cleanup();
  }
});
test('P6.2 completion: физический select-all/cut известных блоков — одна undo без потери source', async () => {
  const source = 'old\n\n- item\n\n| H |\n| --- |\n| cell |\n\n```js\ncode\n```\n\n---\n',
    f = await fixture(source);
  try {
    await f.mode(true);
    const editor = f.page.locator('.workspace-visual-editor .ProseMirror');
    await editor.focus();
    await editor.press('ControlOrMeta+a');
    const clipboard = await f.page.evaluate(() => {
      const data = new window.DataTransfer();
      document.querySelector('.workspace-visual-editor .ProseMirror').dispatchEvent(
        new window.ClipboardEvent('cut', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
      return data.getData('text/plain');
    });
    expect(clipboard).toContain('cell');
    expect(clipboard).toContain('code');
    await expect(editor).toHaveText('');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe('');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(source);
  } finally {
    await f.cleanup();
  }
});

for (const visual of [false, true]) {
  test(`P8.3: isolated ${visual ? 'visual' : 'source'} tab switching benchmark`, async () => {
    test.skip(!process.env.NEWEDITOR_BENCHMARK, 'Изолированный benchmark запускается отдельно');
    test.setTimeout(120000);
    const first = ('# First\n\n' + 'First paragraph.\n\n'.repeat(700)).slice(0, 10 * 1024);
    const second = ('# Second\n\n' + 'Second paragraph.\n\n'.repeat(6000)).slice(0, 100 * 1024);
    const f = await fixture(first);
    try {
      const path = join(f.folder, 'Second.md');
      await writeFile(path, second);
      await f.choose(path);
      await openDocument(f.page);
      await expect(f.page.getByRole('tab')).toHaveCount(2);
      if (visual) {
        await f.mode(true);
        await f.page.getByRole('tab', { name: 'Заметки.md', exact: true }).click();
        await f.mode(true);
        await f.page.getByRole('tab', { name: 'Second.md', exact: true }).click();
        await expect(f.page.locator('.workspace-visual-editor h1')).toHaveText('Second');
      }
      const times = [];
      for (let i = 0; i < 34; i++) {
        const name = i % 2 === 0 ? 'Заметки.md' : 'Second.md';
        const elapsed = await f.page.evaluate(async (tabName) => {
          const tab = [...document.querySelectorAll('[role=tab]')].find(
            (element) => element.textContent.trim() === tabName,
          );
          if (!tab) throw new Error(`Вкладка не найдена: ${tabName}`);
          const start = performance.now();
          tab.click();
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          return performance.now() - start;
        }, name);
        await expect(f.page.getByRole('tab', { name, exact: true })).toHaveAttribute(
          'aria-selected',
          'true',
        );
        if (visual) {
          await expect(f.page.locator('.workspace-visual-editor h1')).toHaveText(
            i % 2 === 0 ? 'First' : 'Second',
          );
        } else {
          await expect(f.page.locator('.workspace-source-editor .cm-content')).toContainText(
            i % 2 === 0 ? 'First' : 'Second',
          );
        }
        if (i >= 4) times.push(elapsed);
      }
      times.sort((a, b) => a - b);
      console.log(
        'P83_TAB_BENCHMARK',
        JSON.stringify({ visual, samples: times, median: times[15], p95: times[28] }),
      );
      expect(await readFile(f.path, 'utf8')).toBe(first);
      expect(await readFile(path, 'utf8')).toBe(second);
    } finally {
      await f.cleanup();
    }
  });
}

test('P6.2 MG-10: isolated file source/visual 10K/100K/1M, 30 edits and undo', async () => {
  test.skip(
    !process.env.NEWEDITOR_BENCHMARK,
    'Изолированный benchmark запускается отдельно на packaged',
  );
  test.setTimeout(180000);
  const measurements = [];
  for (const { bytes, kind } of [
    ...[10 * 1024, 100 * 1024, 1024 * 1024].map((bytes) => ({ bytes, kind: 'p3' })),
    { bytes: 100 * 1024, kind: 'nested' },
  ]) {
    const block =
      kind === 'p3'
        ? '## Heading\n\nParagraph with **bold** and [link](/path). ' +
          'Normal text. '.repeat(15) +
          '\n\n'
        : '## Heading\n\nParagraph with **bold**.\n\n- Parent\n  - [ ] Child\n\n> Quote\n\n| A | B |\n| --- | ---: |\n| one | two |\n\n[reference][Ref]\n\n[Ref]: https://example.test/ "T"\n\n';
    const source = block.repeat(Math.ceil(bytes / block.length)).slice(0, bytes),
      f = await fixture(source);
    try {
      const entry = { bytes, kind, modes: {} };
      if (measurements.length === 0)
        await test.info().attach('mg-10-environment.json', {
          body: JSON.stringify(
            await f.app.evaluate(() => ({
              versions: process.versions,
              platform: process.platform,
              arch: process.arch,
            })),
            null,
            2,
          ),
          contentType: 'application/json',
        });
      await f.page.evaluate(() => {
        window.benchmarkLongTasks = [];
        window.benchmarkInputEvents = [];
        document.addEventListener(
          'beforeinput',
          (event) => {
            if (
              event.target instanceof window.Element &&
              event.target.closest('.cm-content, .ProseMirror')
            )
              window.benchmarkInputEvents.push({
                data: event.data,
                inputType: event.inputType,
                trusted: event.isTrusted,
              });
          },
          true,
        );
        window.benchmarkObserver = new window.PerformanceObserver((list) =>
          window.benchmarkLongTasks.push(
            ...list.getEntries().map((e) => ({ start: e.startTime, duration: e.duration })),
          ),
        );
        window.benchmarkObserver.observe({ type: 'longtask', buffered: false });
      });
      for (const visual of [false, true]) {
        if (visual) {
          const start = await f.page.evaluate(() => performance.now());
          await f.mode(true);
          entry.coldVisualMs = (await f.page.evaluate(() => performance.now())) - start;
        }
        await f.search('Paragraph');
        await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
        await f.page.getByRole('button', { name: 'Закрыть поиск', exact: true }).click();
        const editor = f.page.locator(
          visual ? '.workspace-visual-editor .ProseMirror' : '.workspace-source-editor .cm-content',
        );
        await editor.focus();
        if (visual) {
          await f.page.evaluate(() => {
            const text = document.querySelector('.workspace-visual-editor p').firstChild;
            const range = document.createRange();
            range.setStart(text, 0);
            range.setEnd(text, 9);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            document.dispatchEvent(new Event('selectionchange'));
          });
          await f.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
        }
        const times = [];
        const cdp =
          process.env.NEWEDITOR_PROFILE && visual && bytes === 1024 * 1024
            ? await f.app.context().newCDPSession(f.page)
            : null;
        if (cdp) {
          await cdp.send('Profiler.enable');
          await cdp.send('Profiler.start');
        }
        const warmupStart = await f.page.evaluate(() => performance.now());
        let startPhase = warmupStart;
        for (let i = 0; i < 33; i++) {
          if (i === 3) startPhase = await f.page.evaluate(() => performance.now());
          const start = await f.page.evaluate(() => performance.now());
          await f.page.keyboard.insertText('x');
          const end = await f.page.evaluate(
            () =>
              new Promise((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve(performance.now())),
                ),
              ),
          );
          if (i >= 3) times.push(end - start);
        }
        const events = await f.page.evaluate(() => window.benchmarkInputEvents);
        if (events.length !== 33 || events.some((event) => event.data !== 'x'))
          console.log('MG10_INPUT_EVENTS', JSON.stringify({ bytes, kind, visual, events }));
        expect(events.map((event) => event.data)).toEqual(Array(33).fill('x'));
        await f.page.evaluate(() => (window.benchmarkInputEvents = []));
        const tasks = await f.page.evaluate(
          (start) => window.benchmarkLongTasks.filter((task) => task.start >= start),
          startPhase,
        );
        const warmupLongTasks = await f.page.evaluate(
          ({ start, end }) =>
            window.benchmarkLongTasks.filter((task) => task.start >= start && task.start < end),
          { start: warmupStart, end: startPhase },
        );
        if (cdp) {
          const { profile } = await cdp.send('Profiler.stop');
          await test.info().attach('mg-10.cpuprofile', {
            body: JSON.stringify(profile),
            contentType: 'application/json',
          });
          const counts = new Map();
          for (const id of profile.samples) counts.set(id, (counts.get(id) || 0) + 1);
          console.log(
            'CPU',
            JSON.stringify(
              profile.nodes
                .map((node) => ({
                  name: node.callFrame.functionName,
                  line: node.callFrame.lineNumber,
                  ms: counts.get(node.id) || 0,
                }))
                .sort((a, b) => b.ms - a.ms)
                .slice(0, 30),
            ),
          );
        }
        times.sort((a, b) => a - b);
        entry.modes[visual ? 'visual' : 'source'] = {
          median: times[15],
          p95: times[28],
          longTasks: tasks,
          warmupLongTasks,
        };
        await clickCommand(f.page, 'Файл', 'Сохранить');
        await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
        expect(await readFile(f.path, 'utf8')).toBe(source.replace('Paragraph', 'x'.repeat(33)));
        await clickCommand(f.page, 'Правка', 'Отменить');
        await clickCommand(f.page, 'Файл', 'Сохранить');
        await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
        expect(await readFile(f.path, 'utf8')).toBe(source);
      }
      const switchStart = await f.page.evaluate(() => performance.now());
      await f.mode(false);
      entry.sourceSwitchMs = (await f.page.evaluate(() => performance.now())) - switchStart;
      const visualStart = await f.page.evaluate(() => performance.now());
      await f.mode(true);
      entry.repeatSwitchMs = (await f.page.evaluate(() => performance.now())) - visualStart;
      measurements.push(entry);
    } finally {
      await f.cleanup();
    }
  }
  console.log('MG10', JSON.stringify(measurements));
  await test.info().attach('mg-10.json', {
    body: JSON.stringify(measurements, null, 2),
    contentType: 'application/json',
  });
  for (const entry of measurements) {
    for (const mode of Object.values(entry.modes)) {
      expect(mode.p95).toBeLessThanOrEqual(entry.bytes === 1024 * 1024 ? 300 : 200);
      expect(mode.longTasks.every((task) => task.duration <= 100)).toBe(true);
    }
    expect(entry.coldVisualMs).toBeLessThanOrEqual(2000);
    expect(entry.repeatSwitchMs).toBeLessThanOrEqual(300);
  }
});

test('P6.2 code: MV-10, literal Enter/Tab, undo/redo и точный save/reopen', async () => {
  const source = 'Before.\r\n\r\n```js title="x"\r\nold\r\n```\r\n\r\nAfter.\r\n';
  const f = await fixture(source);
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'old');
    await plainPaste(f.page, '```\nnext');
    await expect(f.page.locator('.workspace-visual-editor pre code')).toHaveText('```\nnext');
    await expect(
      f.page.locator('.workspace-visual-editor pre[data-code-language]'),
    ).toHaveAttribute('data-code-info', 'js title="x"');
    await editor.press('Enter');
    await editor.press('Tab');
    await f.page.keyboard.insertText('*literal*');
    await expect(f.page.locator('.workspace-visual-editor pre code')).toHaveText(
      '```\nnext\n  *literal*',
    );
    await clickCommand(f.page, 'Правка', 'Отменить');
    await clickCommand(f.page, 'Правка', 'Повторить');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const expected = source
      .replace('```js', '````js')
      .replace('old', '```\r\nnext\r\n  *literal*')
      .replace('\r\n```\r\n\r\nAfter', '\r\n````\r\n\r\nAfter');
    expect(await readFile(f.path, 'utf8')).toBe(expected);
    await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
    await openDocument(f.page);
    await f.mode(true);
    await expect(f.page.locator('.workspace-visual-editor pre code')).toHaveText(
      '```\nnext\n  *literal*',
    );
  } finally {
    await f.cleanup();
  }
});

test('P6.2 code: панель создания/языка/снятия и indented code', async () => {
  const f = await fixture('Before.\n\nold\n\n    indented\n    next\n\nTail.\n');
  try {
    await f.mode(true);
    await visualSelection(f, 'old');
    await openCommandMenu(f.page, 'Ещё');
    await f.page.getByLabel('Язык кода', { exact: true }).fill('js');
    await clickCommand(f.page, 'Ещё', 'Код');
    await expect(
      f.page.locator('.workspace-visual-editor pre[data-code-language="js"] code'),
    ).toHaveText('old');
    await openCommandMenu(f.page, 'Ещё');
    await f.page.getByLabel('Язык кода', { exact: true }).fill('ts');
    await clickCommand(f.page, 'Ещё', 'Применить язык');
    await expect(
      f.page.locator('.workspace-visual-editor pre[data-code-language="ts"]'),
    ).toHaveCount(1);
    await clickCommand(f.page, 'Ещё', 'Снять блок кода');
    await expect(f.page.locator('.workspace-visual-editor p')).toContainText([
      'Before.',
      'old',
      'Tail.',
    ]);
    const editor = await visualSelection(f, 'indented');
    await f.page.keyboard.insertText('changed');
    await editor.press('Enter');
    await editor.press('Tab');
    await f.page.keyboard.insertText('x');
    await expect(f.page.locator('.workspace-visual-editor pre code')).toHaveText(
      'changed\n  x\nnext',
    );
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toContain('    changed\n      x\n    next');
    await visualSelection(f, 'next', 'end');
    await editor.press('Enter');
    await f.page.keyboard.insertText('last');
    await expect(f.page.locator('.workspace-visual-editor pre code')).toHaveText(
      'changed\n  x\nnext\nlast',
    );
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toContain('```\nchanged\n  x\nnext\nlast\n```');
  } finally {
    await f.cleanup();
  }
});

test('P6.2 code: разделитель — вставка и явный Delete атома', async () => {
  const f = await fixture('Before.\n\nTail.\n');
  try {
    await f.mode(true);
    await visualSelection(f, 'Before.');
    await clickCommand(f.page, 'Ещё', 'Разделитель');
    await expect(f.page.locator('.workspace-visual-editor hr')).toHaveCount(1);
    await f.page.locator('.workspace-visual-editor .ProseMirror').press('Delete');
    await expect(f.page.locator('.workspace-visual-editor hr')).toHaveCount(0);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.locator('.workspace-visual-editor hr')).toHaveCount(1);
    await clickCommand(f.page, 'Ещё', 'Удалить разделитель');
    await expect(f.page.locator('.workspace-visual-editor hr')).toHaveCount(0);
  } finally {
    await f.cleanup();
  }
});

test('P6.2 code: paste LF/blank/3+ LF и cut через opaque не теряет исходник', async () => {
  const f = await fixture('old\n\n<script>hidden</script>\n');
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'old');
    await plainPaste(f.page, '*a*\nb\n\nc');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText(['*a*b', 'c']);
    await expect(f.page.locator('.workspace-visual-editor p br')).toHaveCount(1);
    await plainPaste(f.page, 'x\n\n\ny');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      'x\n\n\ny',
    );
    await f.page
      .getByRole('button', { name: 'Отбросить неподтверждённый ввод', exact: true })
      .click();
    await editor.focus();
    await f.page.evaluate(() => {
      const root = document.querySelector('.workspace-visual-editor .ProseMirror');
      const range = document.createRange();
      range.selectNodeContents(root);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await f.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
    const prevented = await f.page.evaluate(() => {
      const event = new window.ClipboardEvent('cut', {
        clipboardData: new window.DataTransfer(),
        bubbles: true,
        cancelable: true,
      });
      document.querySelector('.workspace-visual-editor .ProseMirror').dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(prevented).toBe(true);
    await expect(f.page.locator('.workspace-visual-editor [data-opaque]')).toHaveText(
      '<script>hidden</script>',
    );
  } finally {
    await f.cleanup();
  }
});

test('P6.2 code: MG-05 — HTML/mermaid и paste/drop инертны, network-журнал пуст', async () => {
  const payload =
    '<script src="https://evil.test/script.js">window.pwned=1</script>\n\n<svg onload="window.pwned=1"><image href="https://evil.test/svg" /></svg>\n\n<style>@import "https://evil.test/style";</style>\n\n<iframe src="https://evil.test/frame"></iframe>\n\n<meta http-equiv="refresh" content="0;url=https://evil.test/meta">\n\n<base href="https://evil.test/base/">\n\n```mermaid\ngraph TD; A-->B\n```\n\nold\n';
  const f = await fixture(payload);
  const requests = [];
  f.page.on('request', (request) => {
    if (/evil\.test/.test(request.url())) requests.push(request.url());
  });
  try {
    await f.mode(true);
    const root = f.page.locator('.workspace-visual-editor');
    await expect(root.locator('script,svg,style,iframe,meta,base,img')).toHaveCount(0);
    await expect(root.locator('pre[data-code-language="mermaid"] code')).toHaveText(
      'graph TD; A-->B',
    );
    await visualSelection(f, 'old');
    await f.page.evaluate(() => {
      const data = new window.DataTransfer();
      data.setData('text/plain', '<svg>*plain*</svg>');
      data.setData('text/html', '<img src="https://evil.test/paste" onerror="window.pwned=1">');
      document.querySelector('.workspace-visual-editor .ProseMirror').dispatchEvent(
        new window.ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(root.locator('p').last()).toHaveText('<svg>*plain*</svg>');
    await expect(root.locator('script,svg,style,iframe,meta,base,img')).toHaveCount(0);
    await f.page.evaluate(() => {
      const data = new window.DataTransfer();
      data.setData('text/html', '<iframe src="https://evil.test/drop"></iframe>');
      document
        .querySelector('.workspace-visual-editor .ProseMirror')
        .dispatchEvent(
          new window.DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }),
        );
    });
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      '<iframe src="https://evil.test/drop"></iframe>',
    );
    await f.page
      .getByRole('button', { name: 'Отбросить неподтверждённый ввод', exact: true })
      .click();
    await f.page.evaluate(() => {
      const data = new window.DataTransfer();
      data.items.add(new window.File(['x'], 'image.png', { type: 'image/png' }));
      document.querySelector('.workspace-visual-editor .ProseMirror').dispatchEvent(
        new window.ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(
      f.page.getByText('Требуется PNG, JPEG, GIF или WebP допустимого размера', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(root.locator('img[src]')).toHaveCount(0);
    expect(await f.page.evaluate(() => window.pwned)).toBeUndefined();
    await f.page.waitForTimeout(100);
    await test.info().attach('mg-05-network.json', {
      body: Buffer.from(JSON.stringify(requests, null, 2)),
      contentType: 'application/json',
    });
    expect(requests).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

async function imageEvent(page, selector, dropAt = null) {
  return page.evaluate(
    ({ selector, dropAt }) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      const ctx = canvas.getContext('2d');
      ctx.fillRect(0, 0, 2, 2);
      const encoded = canvas.toDataURL('image/png').split(',')[1];
      const bytes = Uint8Array.from(window.atob(encoded), (char) => char.charCodeAt(0));
      const data = new window.DataTransfer();
      data.items.add(new window.File([bytes], 'image.png', { type: 'image/png' }));
      data.setData('text/plain', 'НЕ ВСТАВЛЯТЬ');
      const editor = document.querySelector(selector);
      if (dropAt === null) {
        editor.dispatchEvent(
          new window.ClipboardEvent('paste', {
            clipboardData: data,
            bubbles: true,
            cancelable: true,
          }),
        );
      } else {
        const target = dropAt === 'code' ? editor.querySelector('pre') : editor;
        let x, y;
        if (dropAt === 'below') {
          const box = editor.getBoundingClientRect();
          x = box.left + 20;
          y = box.bottom - 8;
        } else if (dropAt === 'code') {
          const box = target.getBoundingClientRect();
          x = box.left + 5;
          y = box.top + 5;
        } else {
          const text = editor.querySelector('p').firstChild;
          const range = document.createRange();
          range.setStart(text, dropAt);
          range.collapse(true);
          const box = range.getBoundingClientRect();
          x = box.left;
          y = box.top + box.height / 2;
        }
        target.dispatchEvent(
          new window.DragEvent('drop', {
            dataTransfer: data,
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
          }),
        );
      }
      return encoded;
    },
    { selector, dropAt },
  );
}

test('P6.3 MG-07: raster preview inline/reference через Blob и ноль внешних запросов', async () => {
  const f = await fixture(
    'Intro.\n\n![PNG](one.png) ![JPEG](two.jpg) ![GIF][ref] ![WebP](four.webp)\n\n' +
      '![Сеть](https://remote.test/pixel.png) ![SVG](unsafe.png) ![Нет](missing.png) ![Битый](broken.png)\n\n' +
      '[ref]: three.gif\n',
  );
  const requests = [];
  f.page.on('request', (request) => {
    if (request.url().includes('remote.test')) requests.push(request.url());
  });
  try {
    for (const [file, type] of [
      ['one.png', 'png'],
      ['two.jpg', 'jpeg'],
      ['four.webp', 'webp'],
    ]) {
      const base64 = await f.page.evaluate((type) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 2;
        canvas.getContext('2d').fillRect(0, 0, 2, 2);
        const data = canvas.toDataURL(`image/${type}`);
        if (!data.startsWith(`data:image/${type};base64,`)) throw new Error('Unsupported codec');
        return data.split(',')[1];
      }, type);
      await writeFile(join(f.folder, file), Buffer.from(base64, 'base64'));
    }
    await writeFile(
      join(f.folder, 'three.gif'),
      Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    );
    await writeFile(join(f.folder, 'unsafe.png'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await writeFile(
      join(f.folder, 'broken.png'),
      (await readFile(join(f.folder, 'one.png'))).subarray(0, 33),
    );
    await f.mode(true);
    const root = f.page.locator('.workspace-visual-editor');
    for (const alt of ['PNG', 'JPEG', 'GIF', 'WebP']) {
      const image = root.locator(`img[alt="${alt}"]`);
      await expect(image).toHaveAttribute('src', /^blob:/);
      await expect.poll(() => image.evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
    }
    await expect(root.locator('[data-image-alt="Сеть"]')).toHaveAttribute(
      'title',
      'Внешнее изображение не загружается',
    );
    await expect(root.locator('[data-image-alt="SVG"]')).toHaveAttribute('title', /Требуется PNG/);
    await expect(root.locator('[data-image-alt="Нет"]')).toHaveAttribute('title', /не найден/);
    await expect(root.locator('[data-image-alt="Битый"]')).toHaveAttribute('title', /повреждено/);
    expect(await readFile(f.path)).toEqual(f.original);
    expect(requests).toEqual([]);
    await test.info().attach('mg-07-network.json', {
      body: JSON.stringify(requests),
      contentType: 'application/json',
    });
    const url = await root.locator('img[alt="PNG"]').getAttribute('src');
    await visualSelection(f, 'Intro');
    await f.page.keyboard.insertText('New');
    await expect(root.locator('p').first()).toHaveText('New.');
    await expect(root.locator('img[alt="PNG"]')).toHaveAttribute('src', url);
    await f.mode(false);
    expect(
      await f.page.evaluate(
        (url) =>
          new Promise((resolve) => {
            const image = new window.Image();
            image.onload = () => resolve(false);
            image.onerror = () => resolve(true);
            image.src = url;
          }),
        url,
      ),
    ).toBe(true);
    await f.mode(true);
    await expect(root.locator('img[alt="PNG"]')).toHaveAttribute('src', /^blob:/);
    expect(await root.locator('img[alt="PNG"]').getAttribute('src')).not.toBe(url);
  } finally {
    await f.cleanup();
  }
});

test('P6.3 MG-07: поздний preview прежнего owner игнорируется после Save As', async () => {
  const f = await fixture('![Картинка](local.png)\n');
  try {
    const target = join(f.folder, 'Другая.md');
    await f.choose(f.path, target);
    await f.app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('asset:resolve');
      globalThis.previewOwners = [];
      ipcMain.handle('asset:resolve', async (_event, { owner }) => {
        globalThis.previewOwners.push(owner.resourceId);
        if (globalThis.previewOwners.length === 1)
          return new Promise((resolve) => {
            globalThis.resolveOldPreview = resolve;
          });
        return {
          ok: false,
          error: { code: 'not-found', message: 'Нет файла новой вкладки', retryable: false },
        };
      });
    });
    await f.mode(true);
    await expect.poll(() => f.app.evaluate(() => globalThis.previewOwners.length)).toBe(1);
    await clickCommand(f.page, 'Файл', 'Сохранить как…');
    await expect(f.page.getByRole('tab', { name: 'Другая.md' })).toBeVisible();
    const preview = f.page.locator('.workspace-visual-editor [data-image-alt="Картинка"]');
    await expect(preview).toHaveAttribute('title', 'Нет файла новой вкладки');
    const owners = await f.app.evaluate(() => globalThis.previewOwners);
    expect(owners).toHaveLength(2);
    expect(owners[0]).not.toBe(owners[1]);
    await f.app.evaluate(() =>
      globalThis.resolveOldPreview({
        ok: true,
        value: {
          fileName: 'local.png',
          mimeType: 'image/png',
          base64:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=',
        },
      }),
    );
    await f.page.evaluate(async () => {
      await window.desktop.getAppInfo();
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
    });
    await expect(preview.locator('img')).toHaveCount(0);
    await expect(preview).toHaveAttribute('title', 'Нет файла новой вкладки');
  } finally {
    await f.cleanup();
  }
});

test('P6.4 MG-08: Save As переносит изображения точного снимка, сохраняет поздний ввод и undo', async () => {
  const source =
    '# Исходник\r\n\r\nИмпорт: \r\n\r\n' +
    '![Кадр][REF] [Ссылка][ref]\r\n\r\n[ref]: <nested/a%20b.png> "Фото"\r\n';
  const f = await fixture(source, true);
  try {
    const targetRoot = join(f.folder, 'destination');
    const target = join(targetRoot, 'Копия.md');
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=',
      'base64',
    );
    const assetsName = 'Заметки.md.assets';
    const selector = '.workspace-source-editor .cm-content';
    const content = f.page.locator(selector);
    await mkdir(targetRoot);
    await mkdir(join(f.folder, 'nested'));
    await writeFile(join(f.folder, 'nested', 'a b.png'), png);
    await content.getByText('Импорт:', { exact: true }).click();
    await f.page.keyboard.press('End');
    const imported = Buffer.from(await imageEvent(f.page, selector), 'base64');
    await expect(content).toContainText('![Изображение]');
    const [image] = await readdir(join(f.folder, assetsName));
    const images = [
      [join(assetsName, image), imported],
      [join('nested', 'a b.png'), png],
    ];
    const savedText = source.replace(
      'Импорт: ',
      `Импорт: ![Изображение](${encodeURIComponent(assetsName)}/${image})`,
    );
    await f.choose(f.path, target);
    await f.app.evaluate(({ ipcMain }) => {
      const channel = 'document:save';
      const save = ipcMain._invokeHandlers.get(channel);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (...input) => {
        await new Promise((resolve) => (globalThis.releaseAssetSave = resolve));
        return save(...input);
      });
    });
    await clickCommand(f.page, 'Файл', 'Сохранить как…');
    await expect.poll(() => f.app.evaluate(() => Boolean(globalThis.releaseAssetSave))).toBe(true);
    await imageEvent(f.page, selector);
    await expect(
      f.page.getByText('Дождитесь завершения команды «Сохранить как» перед вставкой изображения'),
    ).toBeVisible();
    expect(await readdir(join(f.folder, assetsName))).toEqual([image]);
    await content.locator('.cm-line').first().click();
    await f.page.keyboard.press('End');
    await f.page.keyboard.insertText(' новый');
    await f.app.evaluate(() => globalThis.releaseAssetSave());
    await expect(f.page.getByRole('tab', { name: /Копия\.md/ })).toBeVisible();
    await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    await expect(content.locator('.cm-line').first()).toHaveText('# Исходник новый');
    expect(await readFile(f.path)).toEqual(f.original);
    expect(await readFile(target)).toEqual(
      Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(savedText)]),
    );
    for (const [path, bytes] of images) {
      expect(await readFile(join(f.folder, path))).toEqual(bytes);
      expect(await readFile(join(targetRoot, path))).toEqual(bytes);
    }
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    await clickCommand(f.page, 'Правка', 'Повторить');
    await expect(content.locator('.cm-line').first()).toHaveText('# Исходник новый');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await f.mode(true);
    const preview = f.page.locator('.workspace-visual-editor');
    await expect(preview.locator('img[alt="Изображение"]')).toHaveAttribute('src', /^blob:/);
    await expect(preview.locator('img[alt="Кадр"]')).toHaveAttribute('src', /^blob:/);
    await f.page.getByRole('button', { name: 'Закрыть Копия.md', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(0);
    await f.choose(target);
    await openDocument(f.page);
    await expect(f.page.getByRole('tab', { name: 'Копия.md' })).toBeVisible();
    await f.mode(true);
    await expect(preview.locator('img[alt="Изображение"]')).toHaveAttribute('src', /^blob:/);
    await expect(preview.locator('img[alt="Кадр"]')).toHaveAttribute('src', /^blob:/);
  } finally {
    await f.cleanup();
  }
});

test('P6.4 MG-08: ошибка копирования сохраняет текущую вкладку и существующую цель', async () => {
  const f = await fixture('![x](missing.png)\n');
  try {
    const dir = join(f.folder, 'destination');
    const target = join(dir, 'Копия.md');
    await mkdir(dir);
    await writeFile(target, 'protected');
    await f.choose(f.path, target, 0);
    await clickCommand(f.page, 'Файл', 'Сохранить как…');
    await expect(
      f.page.getByText('Изображение "missing.png": Файл или его каталог не найден', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(f.page.getByRole('tab', { name: 'Заметки.md' })).toBeVisible();
    expect(await readFile(target, 'utf8')).toBe('protected');
    expect(await readFile(f.path)).toEqual(f.original);
  } finally {
    await f.cleanup();
  }
});

test('P6.3 MG-08: paste нового Markdown, отмена первого save, относительная ссылка и undo/reopen', async () => {
  const f = await fixture('Другой документ\n');
  const selector = '.workspace-source-editor .cm-content';
  const target = join(f.folder, 'Новый файл.md');
  try {
    await createDocument(f.page, 'Markdown');
    await expect(f.page.getByRole('tab')).toHaveCount(2);
    await f.page.locator(selector).press('End');
    await f.page.keyboard.insertText('До ');
    await imageEvent(f.page, selector);
    await expect(
      f.page.getByText('Изображение не вставлено: сначала сохраните Markdown-файл', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(f.page.locator(selector)).toHaveText('До ');
    expect(await readdir(f.folder)).not.toContain('Новый файл.md.assets');
    await f.choose(target, target);
    let expected;
    if (process.env.NEWEDITOR_SYSTEM_CLIPBOARD === '1') {
      const clipboardImage = join(f.folder, 'system-clipboard.png');
      await writeFile(
        clipboardImage,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=',
          'base64',
        ),
      );
      execFileSync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-i', clipboardImage], {
        stdio: 'ignore',
      });
      await f.page.evaluate(() => {
        window.pastedImage = new Promise((resolve) => {
          window.addEventListener(
            'paste',
            async (event) => {
              const file = event.clipboardData.files.item(0);
              if (!file) return resolve(null);
              const bytes = new Uint8Array(await file.arrayBuffer());
              resolve(window.btoa(String.fromCharCode(...bytes)));
            },
            { once: true, capture: true },
          );
        });
      });
      await f.page.locator(selector).press('ControlOrMeta+v');
      expected = await f.page.evaluate(() => window.pastedImage);
      expect(expected).toBeTruthy();
    } else expected = await imageEvent(f.page, selector);
    await expect(f.page.locator(selector)).toContainText('![Изображение]');
    await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    expect(await readFile(target, 'utf8')).toBe('До ');
    const [file] = await readdir(target + '.assets');
    expect(file).toMatch(/^image-[0-9a-f-]+\.png$/);
    expect((await readFile(join(target + '.assets', file))).toString('base64')).toBe(expected);
    await f.mode(true);
    await expect(f.page.locator('img[alt="Изображение"]')).toHaveAttribute('src', /^blob:/);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.locator('img[alt="Изображение"]')).toHaveCount(0);
    await clickCommand(f.page, 'Правка', 'Повторить');
    await expect(f.page.locator('img[alt="Изображение"]')).toHaveAttribute('src', /^blob:/);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(target, 'utf8')).toBe(
      `До ![Изображение](${encodeURIComponent('Новый файл.md.assets')}/${file})`,
    );
    await f.page.getByRole('button', { name: 'Закрыть Новый файл.md', exact: true }).click();
    await openDocument(f.page);
    await f.mode(true);
    await expect(f.page.locator('img[alt="Изображение"]')).toHaveAttribute('src', /^blob:/);
  } finally {
    await f.cleanup();
  }
});

test('Visual: вставка изображения в пустую строку и сброс под последним блоком', async () => {
  const code = '```\r\nкод\r\n```';
  const f = await fixture(`Первый\r\n\r\n${code}\r\n\r\n`);
  const selector = '.workspace-visual-editor .ProseMirror';
  try {
    await f.mode(true);
    await imageEvent(f.page, selector, 'code');
    await expect(
      f.page.getByText('В код или защищённую разметку нельзя вставить изображение'),
    ).toBeVisible();
    await expect(f.page.locator(`${selector} pre code`)).toHaveText('код');
    await f.page.locator(`${selector} p`).last().click();
    await imageEvent(f.page, selector);
    await expect(f.page.locator(`${selector} [data-image-alt] img`)).toHaveCount(1);
    await f.page.locator(`${selector} p`).first().click();
    await imageEvent(f.page, selector, 'below');
    await expect(f.page.locator(`${selector} [data-image-alt] img`)).toHaveCount(2);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const text = await readFile(f.path, 'utf8');
    expect(text.split('\r\n\r\n').map((block) => block.replace(/\(.+\)/, ''))).toEqual([
      'Первый',
      code,
      '![Изображение]',
      '![Изображение]',
    ]);
  } finally {
    await f.cleanup();
  }
});

test('Visual: вырезание изображения сначала записывает буфер и поддерживает отмену', async () => {
  const f = await fixture('Текст \n\n![Внешнее](https://example.test/a.png)');
  const selector = '.workspace-visual-editor .ProseMirror';
  try {
    await f.mode(true);
    const first = f.page.locator(`${selector} p`).first();
    await first.evaluate((node) => {
      node.closest('[contenteditable="true"]').focus();
      window.getSelection().collapse(node.firstChild, node.firstChild.length);
    });
    await imageEvent(f.page, selector);
    const image = f.page.locator(`${selector} [data-image-alt] img`);
    await expect(image).toBeVisible();
    await f.app.evaluate(({ clipboard }) => {
      globalThis.failImageWrite = true;
      clipboard.write = async (items) => {
        if (globalThis.failImageWrite) throw new Error('test clipboard failure');
        const png = await items[0].getType('image/png');
        globalThis.testImageClipboard = [...new Uint8Array(await png.arrayBuffer()).slice(0, 8)];
      };
    });
    await image.click();
    await f.page.locator(selector).press('ControlOrMeta+x');
    await expect(
      f.page.getByText('Не удалось скопировать изображение в буфер обмена'),
    ).toBeVisible();
    await expect(image).toBeVisible();
    await expect(f.page.getByText('Неподтверждённый ввод', { exact: true })).toHaveCount(0);
    await f.app.evaluate(() => (globalThis.failImageWrite = false));
    await first.click({ position: { x: 2, y: 8 } });
    await image.click();
    await clickCommand(f.page, 'Правка', 'Вырезать');
    await expect(image).toHaveCount(0);
    expect(await f.app.evaluate(() => globalThis.testImageClipboard)).toEqual([
      137, 80, 78, 71, 13, 10, 26, 10,
    ]);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(image).toBeVisible();
    const remote = f.page.locator(`${selector} [data-image-alt="Внешнее"]`);
    await remote.click();
    await f.page.locator(selector).press('ControlOrMeta+x');
    await expect(
      f.page.getByText('Изображение недоступно для копирования', { exact: false }),
    ).toBeVisible();
    await expect(remote).toBeVisible();
  } finally {
    await f.cleanup();
  }
});

test('P6.3 MG-08: visual drop использует позицию указателя, ошибка записи не меняет source', async () => {
  const f = await fixture('Before and after.\r\n');
  const selector = '.workspace-visual-editor .ProseMirror';
  try {
    await f.mode(true);
    await writeFile(f.path + '.assets', 'Не каталог');
    await imageEvent(f.page, selector, 7);
    await expect(f.page.getByText('Недоступный путь изображения', { exact: true })).toBeVisible();
    expect(await readFile(f.path)).toEqual(f.original);
    expect(await readFile(f.path + '.assets', 'utf8')).toBe('Не каталог');
    await expect(f.page.locator(selector)).toHaveText('Before and after.');
    await rm(f.path + '.assets');
    const dropped = join(f.folder, 'drop.png');
    await writeFile(
      dropped,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    const { x, y } = await f.page.locator(`${selector} p`).evaluate((paragraph) => {
      const range = document.createRange();
      range.setStart(paragraph.firstChild, 7);
      range.collapse(true);
      const box = range.getBoundingClientRect();
      return { x: box.left, y: box.top + box.height / 2 };
    });
    const cdp = await f.app.context().newCDPSession(f.page);
    const data = { items: [], files: [dropped], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await cdp.send('Input.dispatchDragEvent', { type, x, y, data });
    await cdp.detach();
    await expect(f.page.locator('img[alt="Изображение"]')).toHaveAttribute('src', /^blob:/);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const [file] = await readdir(f.path + '.assets');
    expect(await readFile(f.path, 'utf8')).toBe(
      `Before ![Изображение](${encodeURIComponent('Заметки.md.assets')}/${file})and after.\r\n`,
    );
  } finally {
    await f.cleanup();
  }
});

async function selectVisualBlocks(page, first, last = first) {
  await page.locator('.workspace-visual-editor .ProseMirror').focus();
  await page.evaluate(
    ({ first, last }) => {
      const root = document.querySelector('.workspace-visual-editor .ProseMirror');
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      const a = nodes.find((n) => n.textContent.includes(first)),
        b = nodes.find((n) => n.textContent.includes(last));
      const range = document.createRange();
      range.setStart(a, a.textContent.indexOf(first));
      range.setEnd(b, b.textContent.indexOf(last) + last.length);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    },
    { first, last },
  );
  await expect.poll(() => page.evaluate(() => window.getSelection().toString())).not.toBe('');
}

for (const id of ['MV-06', 'MV-07', 'MV-08', 'MV-09', 'MV-14']) {
  test(`P6.2 containers: ${id}, visual → undo/redo → save/reopen CRLF`, async () => {
    const cases = JSON.parse(
      await readFile('docs/specifications/fixtures/spec-markdown-v1-cases.json', 'utf8'),
    ).cases;
    const c = cases.find((c) => c.id === id);
    const source = c.source.replaceAll('\n', '\r\n'),
      expected = c.expected.replaceAll('\n', '\r\n');
    const f = await fixture(source);
    try {
      await f.mode(true);
      const editor = f.page.locator('.workspace-visual-editor .ProseMirror');
      if (id === 'MV-06') {
        await visualSelection(f, 'beta', 'start');
        await editor.press('Enter');
      } else if (id === 'MV-07') {
        const empty = f.page.locator('.workspace-visual-editor li ul li p');
        await empty.click();
        await editor.press('End');
        await editor.press('Enter');
      } else if (id === 'MV-08') {
        await selectVisualBlocks(f.page, 'alpha', 'beta');
        await f.page.getByRole('button', { name: 'Нумерованный список', exact: true }).click();
      } else if (id === 'MV-09') {
        await visualSelection(f, 'beta');
        await editor.press('Tab');
        await expect(f.page.locator('.workspace-visual-editor li ul li p')).toHaveText('beta');
        await editor.press('Shift+Tab');
        await expect(f.page.locator('.workspace-visual-editor li ul')).toHaveCount(0);
        await editor.press('Tab');
      } else {
        await selectVisualBlocks(f.page, 'first', 'second');
        await clickCommand(f.page, 'Ещё', 'Цитата');
      }
      await f.mode(false);
      await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
        expected.split('\r\n'),
      );
      await clickCommand(f.page, 'Правка', 'Отменить');
      await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
        source.split('\r\n'),
      );
      await clickCommand(f.page, 'Правка', 'Повторить');
      await clickCommand(f.page, 'Файл', 'Сохранить');
      await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
      expect(await readFile(f.path, 'utf8')).toBe(expected);
      await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
      await openDocument(f.page);
      await f.mode(true);
      await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    } finally {
      await f.cleanup();
    }
  });
}

test('P6.2 containers: checkbox, IME, split task и join идут через общую историю', async () => {
  const source = '- [x] alphabeta\r\n- [ ] end\r\n',
    f = await fixture(source);
  try {
    await f.mode(true);
    const check = f.page.getByRole('checkbox', { name: 'Задача' }).first();
    await check.click();
    await expect(check).not.toBeChecked();
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(check).toBeChecked();
    const editor = await visualSelection(f, 'beta', 'start');
    const cdp = await f.app.context().newCDPSession(f.page);
    await cdp.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
    await expect(
      f.page.getByRole('button', { name: 'Список задач', exact: true, includeHidden: true }),
    ).toBeDisabled();
    await cdp.send('Input.insertText', { text: '中' });
    await expect(f.page.locator('.workspace-visual-editor li p').first()).toHaveText('alpha中beta');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await visualSelection(f, 'beta', 'start');
    await editor.press('Enter');
    await expect(f.page.getByRole('checkbox', { name: 'Задача' })).toHaveCount(3);
    await expect(f.page.getByRole('checkbox', { name: 'Задача' }).nth(1)).not.toBeChecked();
    // Different task states cannot merge. Backspace lifts only the current item.
    await editor.press('Backspace');
    await expect(f.page.getByRole('checkbox', { name: 'Задача' })).toHaveCount(2);
    await expect(editor.locator(':scope > p')).toHaveText('beta');
    await expect(f.page.getByRole('alert')).toHaveCount(0);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.getByRole('checkbox', { name: 'Задача' })).toHaveCount(3);
    await f.mode(false);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText([
      '- [x] alpha',
      '- [ ] beta',
      '- [ ] end',
      '',
    ]);
  } finally {
    await f.cleanup();
  }
});

test('P6.2 containers: пустой task, обычные края Enter и выход из пустой цитаты', async () => {
  const f = await fixture('- [ ] \r\n\r\nTail.\r\n');
  try {
    await f.mode(true);
    const editor = f.page.locator('.workspace-visual-editor .ProseMirror');
    await f.page.locator('.workspace-visual-editor li p').click();
    await editor.press('Enter');
    await expect(f.page.locator('.workspace-visual-editor li')).toHaveCount(0);
    await f.page.keyboard.insertText('first');
    await expect(f.page.locator('.workspace-visual-editor p').first()).toHaveText('first');
    await editor.press('End');
    await editor.press('Enter');
    await f.page.keyboard.insertText('second');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText([
      'first',
      'second',
      'Tail.',
    ]);
    await clickCommand(f.page, 'Ещё', 'Цитата');
    await editor.press('End');
    await editor.press('Enter');
    await editor.press('Enter');
    await f.page.keyboard.insertText('outside');
    await expect(f.page.locator('.workspace-visual-editor blockquote p')).toHaveText('second');
    await expect(f.page.locator('.workspace-visual-editor .ProseMirror > p').last()).toHaveText(
      'Tail.',
    );
    await f.mode(false);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText([
      'first',
      '',
      '> second',
      '',
      'outside',
      '',
      'Tail.',
      '',
    ]);
  } finally {
    await f.cleanup();
  }
});

test('P6.2 containers: Backspace/Delete соединяют пункты, отклонённый Enter не блокирует набор', async () => {
  const source = '- alpha\r\n- beta\r\n  - child\r\n\r\nTail.\r\n',
    f = await fixture(source);
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'beta', 'start');
    await editor.press('Enter');
    await expect(f.page.getByRole('alert')).toBeVisible();
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveCount(0);
    await expect(f.page.locator('.workspace-visual-editor li ul li')).toHaveText('child');
    await f.page.keyboard.insertText('X');
    await expect(f.page.locator('.workspace-visual-editor li p').nth(1)).toHaveText('Xbeta');
    await expect(f.page.getByRole('alert')).toHaveCount(0);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await visualSelection(f, 'child', 'start');
    await editor.press('Backspace');
    await expect(f.page.locator('.workspace-visual-editor li p')).toHaveText([
      'alpha',
      'beta',
      'child',
    ]);
    await visualSelection(f, 'beta', 'start');
    await editor.press('Backspace');
    await expect(f.page.locator('.workspace-visual-editor li p')).toHaveText([
      'alphabeta',
      'child',
    ]);
    await visualSelection(f, 'alphabeta', 'end');
    await editor.press('Delete');
    await expect(f.page.locator('.workspace-visual-editor li p')).toHaveText(['alphabetachild']);
    await f.mode(false);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText([
      '- alphabetachild',
      '',
      'Tail.',
      '',
    ]);
    expect(await readFile(f.path, 'utf8')).toBe(source);
  } finally {
    await f.cleanup();
  }
});

test('Visual: Backspace снимает маркер первого нумерованного и пустого пункта', async () => {
  const source = 'До\r\n\r\n1. **Первый**\r\n2. Второй\r\n3. \r\n\r\nПосле\r\n';
  const f = await fixture(source);
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'Первый', 'start');
    await editor.press('Backspace');
    await expect(editor.locator(':scope > p strong')).toHaveText('Первый');
    await expect(editor.locator('li')).toHaveText(['Второй', '']);
    await editor.locator('li p').last().click();
    await editor.press('Backspace');
    await expect(editor.locator('li')).toHaveText(['Второй']);
    await expect(f.page.getByRole('alert')).toHaveCount(0);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const saved = await readFile(f.path, 'utf8');
    expect(saved).toContain('\r\n\r\n**Первый**\r\n\r\n2. Второй\r\n');
    expect(saved).not.toContain('3.');
    expect(saved.endsWith('\r\nПосле\r\n')).toBe(true);
  } finally {
    await f.cleanup();
  }
});

test('Visual: выделение внутри абзаца становится заголовком, мягкие переносы не мешают', async () => {
  const f = await fixture('До **выделенный текст** после\r\n\r\nДлинная\r\nстрока\r\n');
  try {
    await f.mode(true);
    const level = f.page.getByRole('combobox', { name: 'Стиль блока Markdown' });
    const editor = await visualSelection(f, 'выделенный текст');
    await level.selectOption('2');
    await expect(editor.locator('h2 strong')).toHaveText('выделенный текст');
    await expect(editor.locator('p')).toHaveText(['До', 'после', 'Длинная строка']);
    await editor.getByText('Длинная строка').click();
    await level.selectOption('3');
    await expect(editor.locator('h3')).toHaveText('Длинная строка');
    await expect(f.page.getByRole('alert')).toHaveCount(0);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const saved = await readFile(f.path, 'utf8');
    expect(saved).toContain('\r\n\r\n## **выделенный текст**\r\n\r\n');
    expect(saved).toContain('\r\n\r\n### Длинная строка\r\n');
  } finally {
    await f.cleanup();
  }
});

test('Visual: Enter и Shift+Enter перед заголовком, Shift+Enter внутри и на краю абзаца', async () => {
  const f = await fixture('До\r\n## **Раздел** ##\r\n\r\nТекст в абзаце\r\n');
  try {
    await f.mode(true);
    for (const key of ['Enter', 'Shift+Enter']) {
      const editor = await visualSelection(f, 'Раздел', 'start');
      await editor.press(key);
      await expect(editor.locator('p')).toHaveText(['До', '', 'Текст в абзаце']);
      await expect(editor.locator('h2 strong')).toHaveText('Раздел');
      await f.page.keyboard.insertText('Вставка');
      await expect(editor.locator('p')).toHaveText(['До', 'Вставка', 'Текст в абзаце']);
      await clickCommand(f.page, 'Правка', 'Отменить');
      await clickCommand(f.page, 'Правка', 'Отменить');
    }
    const editor = await visualSelection(f, 'Текст', 'end');
    await editor.press('Shift+Enter');
    await expect(editor.locator('p').last().locator('br').first()).not.toHaveClass(
      'ProseMirror-trailingBreak',
    );
    await visualSelection(f, 'абзаце', 'end');
    await editor.press('Shift+Enter');
    await f.page.keyboard.insertText('Следующий');
    await expect(editor.locator('p').last()).toHaveText('Следующий');
    await expect(f.page.getByRole('alert')).toHaveCount(0);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toContain('\r\n## **Раздел** ##\r\n');
  } finally {
    await f.cleanup();
  }
});

test('Visual: Блок → Заголовок работает в новом документе и после Enter', async () => {
  const f = await fixture('Начало\r\n\r\nКонец\r\n');
  try {
    await f.mode(true);
    const level = f.page.getByRole('combobox', { name: 'Стиль блока Markdown' });
    const editor = await visualSelection(f, 'Начало', 'end');
    await editor.press('Enter');
    await level.selectOption('2');
    await expect(editor.locator('h2')).toHaveText('');
    await expect(editor).toBeFocused();
    await f.page.keyboard.insertText('Раздел');
    await expect(editor.locator('h2')).toHaveText('Раздел');
    await expect(f.page.getByRole('alert')).toHaveCount(0);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe('Начало\r\n\r\n## Раздел\r\n\r\nКонец\r\n');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(editor.locator('h2')).toHaveText('');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(editor.locator('h2')).toHaveCount(0);
    await expect(editor.locator('p')).toHaveText(['Начало', '', 'Конец']);

    await createDocument(f.page, 'Markdown');
    await f.mode(true);
    await level.selectOption('3');
    await expect(editor.locator('h3')).toHaveText('');
    await f.page.keyboard.insertText('Новый заголовок');
    await expect(editor.locator('h3')).toHaveText('Новый заголовок');
    await f.mode(false);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
      '### Новый заголовок',
    );
  } finally {
    await f.cleanup();
  }
});

test('Visual: Backspace снимает пустой абзац после Enter и не мешает печатать у края документа', async () => {
  const f = await fixture('# Title\r\n\r\nalpha');
  try {
    await f.mode(true);
    const editor = f.page.locator('.workspace-visual-editor .ProseMirror');
    await editor.press('ControlOrMeta+Home');
    await editor.press('Backspace');
    await expect(editor.locator('h1')).toHaveText('Title');
    await expect(f.page.getByRole('alert')).toHaveCount(0);
    await visualSelection(f, 'alpha', 'end');
    await editor.press('Delete');
    await editor.press('Enter');
    const paragraphs = editor.locator('p');
    await expect(paragraphs).toHaveText(['alpha', '']);
    await editor.press('Backspace');
    await expect(paragraphs).toHaveText(['alpha']);
    await f.page.keyboard.insertText('X');
    await expect(paragraphs).toHaveText(['alphaX']);
    await expect(f.page.getByRole('alert')).toHaveCount(0);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe('# Title\r\n\r\nalphaX');
  } finally {
    await f.cleanup();
  }
});

test('P6.2 structure: Enter внутри inline-стиля, общая undo/redo и точные CRLF после save/reopen', async () => {
  const source = '# Title\r\n\r\n**alphabeta**\r\n\r\nTail.\r\n',
    f = await fixture(source, true);
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'beta', 'start');
    await editor.press('Enter');
    await expect(f.page.locator('.workspace-visual-editor p strong')).toHaveText(['alpha', 'beta']);
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText([
      'alpha',
      'beta',
      'Tail.',
    ]);
    await f.mode(false);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
      source.split('\r\n'),
    );
    await f.mode(true);
    await clickCommand(f.page, 'Правка', 'Повторить');
    await expect(f.page.locator('.workspace-visual-editor p strong')).toHaveText(['alpha', 'beta']);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const expected = source.replace('**alphabeta**', '**alpha**\r\n\r\n**beta**');
    expect(await readFile(f.path)).toEqual(
      Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(expected)]),
    );
    await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
    await openDocument(f.page);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
      expected.split('\r\n'),
    );
  } finally {
    await f.cleanup();
  }
});

test('P6.2 structure: split/join Backspace/Delete, hard break и безопасный multiline paste', async () => {
  const source = 'alphabeta\n\nTail.\n',
    f = await fixture(source);
  try {
    await f.mode(true);
    let editor = await visualSelection(f, 'beta', 'start');
    await editor.press('Enter');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText([
      'alpha',
      'beta',
      'Tail.',
    ]);
    await editor.press('Backspace');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText(['alphabeta', 'Tail.']);
    editor = await visualSelection(f, 'beta', 'start');
    await editor.press('Enter');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText([
      'alpha',
      'beta',
      'Tail.',
    ]);
    editor = await visualSelection(f, 'alpha', 'end');
    await editor.press('Delete');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText(['alphabeta', 'Tail.']);
    editor = await visualSelection(f, 'beta', 'start');
    await editor.press('Shift+Enter');
    await expect(
      f.page
        .locator('.workspace-visual-editor p')
        .first()
        .locator('br:not(.ProseMirror-trailingBreak)'),
    ).toHaveCount(1);
    await clickCommand(f.page, 'Правка', 'Отменить');
    await visualSelection(f, 'alphabeta');
    await plainPaste(f.page, 'one\n* two\n\n<script>three</script>');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText([
      'one* two',
      '<script>three</script>',
      'Tail.',
    ]);
    await expect(
      f.page.locator(
        '.workspace-visual-editor script, .workspace-visual-editor ul, .workspace-visual-editor [data-opaque]',
      ),
    ).toHaveCount(0);
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(
      'one  \n\\* two\n\n\\<script\\>three\\<\\/script\\>\n\nTail.\n',
    );
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText(['alphabeta', 'Tail.']);
  } finally {
    await f.cleanup();
  }
});

test('P6.2 structure: отказ multiline в таблице сохраняет payload даже после нового ввода/клавиш', async () => {
  const source = '| A |\n| --- |\n| cell |\n\nTail.\n',
    f = await fixture(source);
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'cell');
    await plainPaste(f.page, 'line1\r\nline2');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      'line1\nline2',
    );
    await editor.press('Enter');
    await editor.press('Backspace');
    await editor.press('Tab');
    await editor.press('Shift+Tab');
    await f.page.keyboard.insertText('Z');
    const cdp = await f.app.context().newCDPSession(f.page);
    await cdp.send('Input.imeSetComposition', { text: '新', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '新' });
    await plainPaste(f.page, 'replacement');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      'line1\nline2',
    );
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveText('cell');
    await expect(
      f.page.getByRole('button', { name: 'Исходный режим', exact: true }),
    ).toBeDisabled();
    await f.page
      .getByRole('button', { name: 'Отбросить неподтверждённый ввод', exact: true })
      .click();
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveText('cell');
    await visualSelection(f, 'Tail.');
    await plainPaste(f.page, 'a\n\n\nb');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      'a\n\n\nb',
    );
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('Tail.');
    await f.page
      .getByRole('button', { name: 'Отбросить неподтверждённый ввод', exact: true })
      .click();
    await f.mode(false);
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
      source.split('\n'),
    );
    expect(await readFile(f.path, 'utf8')).toBe(source);
  } finally {
    await f.cleanup();
  }
});

for (const id of ['MV-11', 'MV-12', 'MV-13']) {
  test(`P6.2 tables: ${id}, visual → undo/redo → save/reopen CRLF`, async () => {
    const cases = JSON.parse(
      await readFile('docs/specifications/fixtures/spec-markdown-v1-cases.json', 'utf8'),
    ).cases;
    const c = cases.find((c) => c.id === id);
    const source = c.source.replaceAll('\n', '\r\n'),
      expected = c.expected.replaceAll('\n', '\r\n');
    const f = await fixture(source);
    try {
      await f.mode(true);
      await visualSelection(f, c.selection.select);
      if (id === 'MV-11') await plainPaste(f.page, 'x|y');
      else if (id === 'MV-12') await clickCommand(f.page, 'Таблица', 'Добавить столбец');
      else {
        await openCommandMenu(f.page, 'Таблица');
        await f.page.getByLabel('Выравнивание столбца', { exact: true }).selectOption('right');
        await expect(f.page.locator('.workspace-visual-editor td').nth(1)).toHaveCSS(
          'text-align',
          'right',
        );
        await expect(f.page.locator('.workspace-visual-editor th').nth(1)).toHaveCSS(
          'text-align',
          'right',
        );
      }
      await f.mode(false);
      await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
        expected.split('\r\n'),
      );
      await clickCommand(f.page, 'Правка', 'Отменить');
      await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
        source.split('\r\n'),
      );
      await clickCommand(f.page, 'Правка', 'Повторить');
      await clickCommand(f.page, 'Файл', 'Сохранить');
      await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
      expect(await readFile(f.path, 'utf8')).toBe(expected);
      await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
      await openDocument(f.page);
      await f.mode(true);
      await expect(f.page.locator('.workspace-visual-editor table')).toHaveCount(1);
      await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('Tail.');
    } finally {
      await f.cleanup();
    }
  });
}

test('P6.2 tables: навигация Enter/Tab/Shift+Tab и новая строка, общая история', async () => {
  const f = await fixture(
    'Before.\r\n\r\n| A | B |\r\n| --- | --- |\r\n| one | two |\r\n\r\nTail.\r\n',
  );
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'A');
    await editor.press('Shift+Tab');
    await f.page.keyboard.insertText('!');
    await expect(f.page.locator('.workspace-visual-editor p').first()).toHaveText('Before.!');
    await visualSelection(f, 'A');
    await editor.press('Tab');
    await f.page.keyboard.insertText('x');
    await expect(f.page.locator('.workspace-visual-editor th').nth(1)).toHaveText('xB');
    await editor.press('Enter');
    await f.page.keyboard.insertText('y');
    await expect(f.page.locator('.workspace-visual-editor td').first()).toHaveText('yone');
    await editor.press('Tab');
    await editor.press('Enter');
    await expect(f.page.locator('.workspace-visual-editor tr')).toHaveCount(3);
    await f.page.keyboard.insertText('new');
    await expect(f.page.locator('.workspace-visual-editor td').nth(2)).toHaveText('new');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await clickCommand(f.page, 'Правка', 'Отменить');
    await expect(f.page.locator('.workspace-visual-editor tr')).toHaveCount(2);
    await clickCommand(f.page, 'Правка', 'Повторить');
    await expect(f.page.locator('.workspace-visual-editor tr')).toHaveCount(3);
    await clickCommand(f.page, 'Таблица', 'Удалить строку');
    await expect(f.page.locator('.workspace-visual-editor tr')).toHaveCount(2);
    await f.page
      .getByRole('button', { name: 'Удалить строку', exact: true, includeHidden: true })
      .isDisabled()
      .then((disabled) => expect(disabled).toBe(true));
    await visualSelection(f, 'two');
    await clickCommand(f.page, 'Таблица', 'Удалить столбец');
    await expect(f.page.locator('.workspace-visual-editor th')).toHaveCount(1);
    await expect(
      f.page.getByRole('button', { name: 'Удалить столбец', exact: true, includeHidden: true }),
    ).toBeDisabled();
    await clickCommand(f.page, 'Таблица', 'Удалить таблицу');
    await expect(f.page.locator('.workspace-visual-editor table')).toHaveCount(0);
    await expect(f.page.locator('.workspace-visual-editor p').last()).toHaveText('Tail.');
  } finally {
    await f.cleanup();
  }
});

test('P6.2 tables: диалог 1×1 и ввод пустых header/data, отмена диалога', async () => {
  const f = await fixture('Before.\r\n\r\nTail.\r\n');
  try {
    await f.mode(true);
    await visualSelection(f, 'Before.');
    await clickCommand(f.page, 'Таблица', 'Вставить таблицу…');
    await expect(f.page.getByRole('dialog', { name: 'Создание таблицы' })).toBeVisible();
    await f.page.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor table')).toHaveCount(0);
    await clickCommand(f.page, 'Таблица', 'Вставить таблицу…');
    await f.page.getByRole('button', { name: 'Создать таблицу', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor th')).toHaveText('');
    await f.page.keyboard.insertText('Header');
    const editor = f.page.locator('.workspace-visual-editor .ProseMirror');
    await editor.press('Tab');
    await f.page.keyboard.insertText('data|x');
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveText('data|x');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(
      'Before.\r\n\r\n| Header |\r\n| --- |\r\n| data\\|x |\r\n\r\nTail.\r\n',
    );
    await createDocument(f.page, 'Markdown');
    await clickCommand(f.page, 'Таблица', 'Вставить таблицу…');
    await f.page.getByRole('spinbutton', { name: 'Столбцов' }).fill('2');
    await f.page.getByRole('button', { name: 'Создать таблицу', exact: true }).click();
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText([
      '|  |  |',
      '| --- | --- |',
      '|  |  |',
    ]);
  } finally {
    await f.cleanup();
  }
});

test('P6.2 tables: header-only, первая data-строка и IME в ячейке', async () => {
  const f = await fixture('| H |\r\n| --- |\r\n\r\nTail.\r\n');
  try {
    await f.mode(true);
    await visualSelection(f, 'H');
    await openCommandMenu(f.page, 'Таблица');
    await f.page.getByLabel('Выравнивание столбца', { exact: true }).selectOption('right');
    await expect(
      f.page.getByRole('button', { name: 'Удалить строку', exact: true, includeHidden: true }),
    ).toBeDisabled();
    await clickCommand(f.page, 'Таблица', 'Добавить строку');
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveCount(1);
    const cdp = await f.app.context().newCDPSession(f.page);
    await cdp.send('Input.imeSetComposition', { text: '新', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '新' });
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveText('新');
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveCSS('text-align', 'right');
    await clickCommand(f.page, 'Файл', 'Сохранить');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe('| H |\r\n| ---: |\r\n| 新 |\r\n\r\nTail.\r\n');
  } finally {
    await f.cleanup();
  }
});

test('P6.2 tables: source-панель выполняет команду без предварительного visual', async () => {
  const f = await fixture('| A | B |\r\n| --- | --- |\r\n| one | two |\r\n\r\nTail.\r\n');
  try {
    await f.search('one');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await f.page.getByRole('button', { name: 'Закрыть поиск', exact: true }).click();
    await clickCommand(f.page, 'Таблица', 'Добавить столбец');
    await f.mode(true);
    await expect(f.page.locator('.workspace-visual-editor th')).toHaveText(['A', '', 'B']);
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveText(['one', '', 'two']);
  } finally {
    await f.cleanup();
  }
});
