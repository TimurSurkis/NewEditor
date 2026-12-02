export function commandMenu(page, title) {
  return page.locator('.command-menu > summary').filter({ hasText: new RegExp(`^${title}$`) });
}

export async function openCommandMenu(page, title) {
  const menu = commandMenu(page, title);
  if (!(await menu.evaluate((summary) => summary.parentElement.open))) await menu.click();
  return menu.locator('..');
}

export async function clickCommand(page, title, name) {
  const menu = await openCommandMenu(page, title);
  await menu.getByRole('button', { name, exact: true }).click();
}

export async function openDocument(page) {
  const start = page.getByRole('button', { name: 'Открыть файл…', exact: true });
  if (await start.isVisible()) await start.click();
  else await clickCommand(page, 'Файл', 'Открыть…');
}

export async function createDocument(page, type) {
  const name = `Новый ${type}`;
  const start = page.locator('.workspace-empty').getByRole('button', { name, exact: true });
  if (await start.isVisible()) await start.click();
  else await clickCommand(page, 'Файл', name);
}
