import { test, expect, _electron as electron } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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
  await expect(page.getByRole('status')).toContainText('SQLite готова');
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
  await page.getByRole('button', { name: 'Открыть…', exact: true }).click();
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
      await page.getByRole('button', { name: 'Поиск и замена', exact: true }).click();
    await page.getByRole('textbox', { name: 'Найти', exact: true }).fill(query);
    if (replacement !== undefined)
      await page.getByRole('textbox', { name: 'Заменить на', exact: true }).fill(replacement);
  };
  const appendVisual = async (text) => {
    const paragraph = page.locator('.workspace-visual-editor .ProseMirror p').last();
    await paragraph.click();
    await paragraph.press('End');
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
    await f.page.getByRole('button', { name: 'Поиск и замена', exact: true }).click();
    await f.page.getByRole('button', { name: 'Жирный', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor strong')).toHaveText('word');
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const expected = source.replace('word', '**word**');
    expect(await readFile(f.path)).toEqual(
      Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(expected)]),
    );
    await f.mode(false);
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Есть несохранённые изменения');
    await f.mode(true);
    await expect(f.page.locator('.workspace-visual-editor strong')).toHaveCount(0);
    await f.page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor strong')).toHaveText('word');
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await versions()).toBe(initialVersions + 1);
    expect(await f.page.getByRole('tab').getAttribute('id')).toBe(tabId);
    await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
    await expect(f.page.getByRole('tab')).toHaveCount(0);
    await f.page.getByRole('button', { name: 'Открыть…', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Открыть…', exact: true }).click();
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toBeVisible();
    await f.mode(true);
    await f.appendVisual('!');
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    await f.page.getByRole('tab', { name: 'Заметки.md', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor h1')).toHaveText('First');
    await f.appendVisual('?');
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('A');
    await f.page.getByRole('tab', { name: 'Second.md', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor p')).toHaveText('B!');
    expect(await readFile(f.path, 'utf8')).toBe('# First\n\nA\n');
    expect(await readFile(second, 'utf8')).toBe('# Second\n\nB\\!\n');
    await f.page.getByRole('button', { name: 'Новый TXT', exact: true }).click();
    await expect(f.page.getByRole('button', { name: 'Визуальный режим', exact: true })).toHaveCount(
      0,
    );
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toBeVisible();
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
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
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
    await f.page.evaluate(() =>
      [...document.querySelectorAll('button')]
        .find((button) => button.textContent === 'Визуальный режим')
        .click(),
    );
    await expect(f.page.locator('.workspace-source-editor .cm-content')).toBeVisible();
    await cdp.send('Input.insertText', { text: '日本' });
    await expect(f.page.locator('.workspace-visual-editor .ProseMirror')).toBeVisible();
    const paragraph = f.page.locator('.workspace-visual-editor p').last();
    await paragraph.click();
    await f.page.locator('.workspace-visual-editor .ProseMirror').press('ControlOrMeta+End');
    await cdp.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
    await expect(
      f.page.getByText('Композиция: завершите ввод для перехода', { exact: true }),
    ).toBeVisible();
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
    await expect(
      f.page.getByText('Композиция: завершите ввод для перехода', { exact: true }),
    ).toBeVisible();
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
    await expect(link).toHaveAttribute('data-markdown-link', String(source.indexOf('[')));
    await expect(f.page.locator('.workspace-visual-editor [href]')).toHaveCount(0);
    await f.search('ов');
    await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
    await f.page.getByRole('button', { name: 'Поиск и замена', exact: true }).click();
    await f.page.locator('.workspace-visual-editor .ProseMirror').focus();
    const cdp = await f.app.context().newCDPSession(f.page);
    await cdp.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '中' });
    await expect(link).toHaveText('сл中о');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveCount(0);
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(source.replace('слово', 'сл中о'));
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(link).toHaveText('слово');
  } finally {
    await f.cleanup();
  }
});

async function visualSelection(f, needle, edge) {
  await f.search(needle);
  await f.page.getByRole('button', { name: 'Следующее', exact: true }).click();
  await f.page.getByRole('button', { name: 'Поиск и замена', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await f.page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const expected = source
      .replace('```js', '````js')
      .replace('old', '```\r\nnext\r\n  *literal*')
      .replace('\r\n```\r\n\r\nAfter', '\r\n````\r\n\r\nAfter');
    expect(await readFile(f.path, 'utf8')).toBe(expected);
    await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
    await f.page.getByRole('button', { name: 'Открыть…', exact: true }).click();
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
    await f.page.getByLabel('Язык кода', { exact: true }).fill('js');
    await f.page.getByRole('button', { name: 'Код', exact: true }).click();
    await expect(
      f.page.locator('.workspace-visual-editor pre[data-code-language="js"] code'),
    ).toHaveText('old');
    await f.page.getByLabel('Язык кода', { exact: true }).fill('ts');
    await f.page.getByRole('button', { name: 'Применить язык', exact: true }).click();
    await expect(
      f.page.locator('.workspace-visual-editor pre[data-code-language="ts"]'),
    ).toHaveCount(1);
    await f.page.getByRole('button', { name: 'Снять блок кода', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toContain('    changed\n      x\n    next');
    await visualSelection(f, 'next', 'end');
    await editor.press('Enter');
    await f.page.keyboard.insertText('last');
    await expect(f.page.locator('.workspace-visual-editor pre code')).toHaveText(
      'changed\n  x\nnext\nlast',
    );
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Разделитель', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor hr')).toHaveCount(1);
    await f.page.locator('.workspace-visual-editor .ProseMirror').press('Delete');
    await expect(f.page.locator('.workspace-visual-editor hr')).toHaveCount(0);
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor hr')).toHaveCount(1);
    await f.page.getByRole('button', { name: 'Удалить разделитель', exact: true }).click();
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
      document
        .querySelector('.workspace-visual-editor .ProseMirror')
        .dispatchEvent(
          new window.DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }),
        );
    });
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue(
      'image.png',
    );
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
        await f.page.getByRole('button', { name: 'Цитата', exact: true }).click();
      }
      await f.mode(false);
      await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
        expected.split('\r\n'),
      );
      await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
      await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
        source.split('\r\n'),
      );
      await f.page.getByRole('button', { name: 'Повторить', exact: true }).click();
      await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
      expect(await readFile(f.path, 'utf8')).toBe(expected);
      await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
      await f.page.getByRole('button', { name: 'Открыть…', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(check).toBeChecked();
    const editor = await visualSelection(f, 'beta', 'start');
    const cdp = await f.app.context().newCDPSession(f.page);
    await cdp.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
    await expect(f.page.getByRole('button', { name: 'Список задач', exact: true })).toBeDisabled();
    await cdp.send('Input.insertText', { text: '中' });
    await expect(f.page.locator('.workspace-visual-editor li p').first()).toHaveText('alpha中beta');
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await visualSelection(f, 'beta', 'start');
    await editor.press('Enter');
    await expect(f.page.getByRole('checkbox', { name: 'Задача' })).toHaveCount(3);
    await expect(f.page.getByRole('checkbox', { name: 'Задача' }).nth(1)).not.toBeChecked();
    // Different task states are incompatible: no checkbox is silently lost.
    await editor.press('Backspace');
    await expect(f.page.getByRole('checkbox', { name: 'Задача' })).toHaveCount(3);
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue('');
    await f.page
      .getByRole('button', { name: 'Отбросить неподтверждённый ввод', exact: true })
      .click();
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
    await f.page.getByRole('button', { name: 'Цитата', exact: true }).click();
    await editor.press('End');
    await editor.press('Enter');
    await editor.press('Enter');
    await f.page.keyboard.insertText('outside');
    await expect(f.page.locator('.workspace-visual-editor blockquote p')).toHaveText('second');
    await expect(f.page.locator('.workspace-visual-editor > .ProseMirror > p').last()).toHaveText(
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

test('P6.2 containers: Backspace/Delete соединяют пункты, split с дочерним списком сохраняет pending', async () => {
  const source = '- alpha\r\n- beta\r\n  - child\r\n\r\nTail.\r\n',
    f = await fixture(source);
  try {
    await f.mode(true);
    const editor = await visualSelection(f, 'beta', 'start');
    await editor.press('Enter');
    await expect(f.page.getByLabel('Неподтверждённый ввод', { exact: true })).toHaveValue('\n');
    await expect(f.page.locator('.workspace-visual-editor li ul li')).toHaveText('child');
    await f.page
      .getByRole('button', { name: 'Отбросить неподтверждённый ввод', exact: true })
      .click();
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
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
      source.split('\r\n'),
    );
    await f.mode(true);
    await f.page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor p strong')).toHaveText(['alpha', 'beta']);
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    const expected = source.replace('**alphabeta**', '**alpha**\r\n\r\n**beta**');
    expect(await readFile(f.path)).toEqual(
      Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(expected)]),
    );
    await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
    await f.page.getByRole('button', { name: 'Открыть…', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(
      'one  \n\\* two\n\n\\<script\\>three\\<\\/script\\>\n\nTail.\n',
    );
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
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
      else if (id === 'MV-12')
        await f.page.getByRole('button', { name: 'Добавить столбец', exact: true }).click();
      else {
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
      await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
      await expect(f.page.locator('.workspace-source-editor .cm-line')).toHaveText(
        source.split('\r\n'),
      );
      await f.page.getByRole('button', { name: 'Повторить', exact: true }).click();
      await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
      expect(await readFile(f.path, 'utf8')).toBe(expected);
      await f.page.getByRole('button', { name: 'Закрыть Заметки.md', exact: true }).click();
      await f.page.getByRole('button', { name: 'Открыть…', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await f.page.getByRole('button', { name: 'Отменить', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor tr')).toHaveCount(2);
    await f.page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor tr')).toHaveCount(3);
    await f.page.getByRole('button', { name: 'Удалить строку', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor tr')).toHaveCount(2);
    await f.page
      .getByRole('button', { name: 'Удалить строку', exact: true })
      .isDisabled()
      .then((disabled) => expect(disabled).toBe(true));
    await visualSelection(f, 'two');
    await f.page.getByRole('button', { name: 'Удалить столбец', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor th')).toHaveCount(1);
    await expect(
      f.page.getByRole('button', { name: 'Удалить столбец', exact: true }),
    ).toBeDisabled();
    await f.page.getByRole('button', { name: 'Удалить таблицу', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Вставить таблицу…', exact: true }).click();
    await expect(f.page.getByRole('dialog', { name: 'Создание таблицы' })).toBeVisible();
    await f.page.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor table')).toHaveCount(0);
    await f.page.getByRole('button', { name: 'Вставить таблицу…', exact: true }).click();
    await f.page.getByRole('button', { name: 'Создать таблицу', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor th')).toHaveText('');
    await f.page.keyboard.insertText('Header');
    const editor = f.page.locator('.workspace-visual-editor .ProseMirror');
    await editor.press('Tab');
    await f.page.keyboard.insertText('data|x');
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveText('data|x');
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(f.page.getByTestId('save-state')).toHaveText('Сохранено');
    expect(await readFile(f.path, 'utf8')).toBe(
      'Before.\r\n\r\n| Header |\r\n| --- |\r\n| data\\|x |\r\n\r\nTail.\r\n',
    );
  } finally {
    await f.cleanup();
  }
});

test('P6.2 tables: header-only, первая data-строка и IME в ячейке', async () => {
  const f = await fixture('| H |\r\n| --- |\r\n\r\nTail.\r\n');
  try {
    await f.mode(true);
    await visualSelection(f, 'H');
    await f.page.getByLabel('Выравнивание столбца', { exact: true }).selectOption('right');
    await expect(
      f.page.getByRole('button', { name: 'Удалить строку', exact: true }),
    ).toBeDisabled();
    await f.page.getByRole('button', { name: 'Добавить строку', exact: true }).click();
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveCount(1);
    const cdp = await f.app.context().newCDPSession(f.page);
    await cdp.send('Input.imeSetComposition', { text: '新', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '新' });
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveText('新');
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveCSS('text-align', 'right');
    await f.page.getByRole('button', { name: 'Сохранить', exact: true }).click();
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
    await f.page.getByRole('button', { name: 'Поиск и замена', exact: true }).click();
    await f.page.getByRole('button', { name: 'Добавить столбец', exact: true }).click();
    await f.mode(true);
    await expect(f.page.locator('.workspace-visual-editor th')).toHaveText(['A', '', 'B']);
    await expect(f.page.locator('.workspace-visual-editor td')).toHaveText(['one', '', 'two']);
  } finally {
    await f.cleanup();
  }
});
