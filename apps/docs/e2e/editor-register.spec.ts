/** The tag register of the editor demo (PRD FR-56): the "Tags" tab beside the symbol palette. */
import { type Page, expect, test } from '@playwright/test';

test.use({ viewport: { width: 1600, height: 1200 } });

const register = (page: Page) => page.getByTestId('tag-register');
const rows = (page: Page) => register(page).getByRole('listitem');
const node = (page: Page, id: string) =>
  page.getByTestId('editor-canvas').locator(`.pv-node[data-node-id="${id}"]`);

test.beforeEach(async ({ page }) => {
  await page.goto('./#/editor');
  await expect(node(page, 'XV1')).toBeVisible();
  await page.getByRole('tab', { name: 'Tags' }).click();
});

test('lists nodes and lines; search and type filter narrow the list', async ({ page }) => {
  await expect(rows(page)).toHaveCount(10); // 7 nodes, then 3 lines
  await expect(rows(page).first()).toContainText('M1');
  await expect(rows(page).last()).toContainText('No tag (l3)');

  const search = register(page).getByRole('searchbox', { name: 'Search tags' });
  await search.fill('TANK t9');
  await expect(rows(page)).toHaveCount(1);
  await expect(register(page).getByRole('status')).toHaveText('1 of 10');
  await search.fill('nothing like this');
  await expect(register(page)).toContainText('No tag matches.');
  await expect(register(page).getByRole('button', { name: 'Export CSV' })).toBeDisabled();

  await search.fill('');
  await register(page).getByRole('combobox', { name: 'Type' }).selectOption('Lines (3)');
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByTestId('tag-l2')).toContainText('P2 → M1');
});

test('a row selects and zooms to its item; a selection in the diagram marks its row', async ({
  page,
}) => {
  await page.getByTestId('tag-T9').click();
  await expect(page.getByTestId('selection-info')).toContainText('T9');
  await expect(page.getByTestId('tag-T9')).toHaveAttribute('aria-current', 'true');
  const canvas = (await page.getByTestId('editor-canvas').boundingBox())!;
  await expect
    .poll(async () => {
      const b = (await node(page, 'T9').locator('.pv-node-body').boundingBox())!;
      return Math.hypot(
        b.x + b.width / 2 - canvas.x - canvas.width / 2,
        b.y + b.height / 2 - canvas.y - canvas.height / 2,
      );
    })
    .toBeLessThan(12);

  await page.getByRole('button', { name: 'Fit', exact: true }).click();
  await page.getByTestId('tag-l1').click(); // a line
  await expect(page.getByTestId('selection-info')).toHaveText('link l1');

  await page.getByRole('button', { name: 'Fit', exact: true }).click();
  await node(page, 'XV1').click();
  await expect(page.getByTestId('tag-XV1')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('tag-l1')).toHaveAttribute('aria-current', 'false');
});

test('follows edits, undo and a loaded document', async ({ page }) => {
  await page.getByTestId('save-json').click();
  await node(page, 'XV1').click();
  await page.keyboard.press('Delete');
  await expect(rows(page)).toHaveCount(8); // the valve and its line
  await page.getByTestId('undo').click();
  await expect(rows(page)).toHaveCount(10);

  const json = page.getByTestId('json-textarea');
  await json.fill((await json.inputValue()).replace('"label": "XV1"', '"label": "XV-200"'));
  await page.getByTestId('load-json').click();
  await expect(page.getByTestId('tag-XV1')).toContainText('XV-200');
});

test('exports the shown rows as CSV', async ({ page }) => {
  // Keep the file's content where the test can read it.
  await page.evaluate(() => {
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob) => {
      void blob.text().then((t) => Object.assign(window, { __csv: t.replace('\ufeff', '') }));
      return create(blob);
    };
  });
  const json = page.getByTestId('json-textarea');
  await page.getByTestId('save-json').click();
  await json.fill(
    (await json.inputValue()).replace('"label": "T1"', String.raw`"label": "T1, 10\" \"main\""`),
  );
  await page.getByTestId('load-json').click();
  await register(page).getByRole('searchbox').fill('t1');

  const download = page.waitForEvent('download');
  await register(page).getByRole('button', { name: 'Export CSV' }).click();
  expect((await download).suggestedFilename()).toBe('tag-register.csv');
  await page.waitForFunction(() => '__csv' in window);
  const csv = await page.evaluate(() => (window as unknown as { __csv: string }).__csv);
  const lines = csv.split('\r\n');
  expect(lines[0]).toBe('Tag,Type,From,To,Kind,Id');
  expect(lines.find((l) => l.endsWith('node,T1'))).toMatch(/^"T1, 10"" ""main""",/);
  expect(lines.find((l) => l.endsWith('link,l1'))).toContain(',XV1,"T1, 10"" ""main""",');
});
