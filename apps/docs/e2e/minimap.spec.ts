import { expect, test, type Page } from '@playwright/test';

interface Viewport {
  x: number;
  y: number;
  zoom: number;
}
type Hook = { diagram: { getViewport(): Viewport; setViewport(v: Viewport): void } };

const viewport = (page: Page) =>
  page.evaluate(() => (window as unknown as { __stress: Hook }).__stress.diagram.getViewport());

test.beforeEach(async ({ page }) => {
  await page.goto('./#/stress');
  await page.waitForFunction(() => (window as unknown as { __stress?: unknown }).__stress);
  // The fit on load runs two frames later and would replace the view set here.
  await expect.poll(async () => (await viewport(page)).zoom).not.toBe(1);
  await page.evaluate(() =>
    (window as unknown as { __stress: Hook }).__stress.diagram.setViewport({ x: 0, y: 0, zoom: 1 }),
  );
  await page.locator('.pv-minimap').scrollIntoViewIfNeeded();
});

test('minimap: drag the visible area, click to jump, scroll to zoom', async ({ page }) => {
  const map = page.getByRole('group', { name: 'Minimap' });
  const area = map.locator('.pv-minimap-view');
  const before = (await area.boundingBox())!;
  const from = { x: before.x + before.width / 2, y: before.y + before.height / 2 };

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 30, from.y + 20, { steps: 5 });
  // The rectangle stays under the pointer.
  await expect
    .poll(async () => Math.abs((await area.boundingBox())!.x - before.x - 30))
    .toBeLessThan(1.5);
  await expect
    .poll(async () => Math.abs((await area.boundingBox())!.y - before.y - 20))
    .toBeLessThan(1.5);
  await page.mouse.up();
  const dragged = await viewport(page);
  expect(dragged.x).toBeLessThan(0);
  expect(dragged.y).toBeLessThan(0);
  expect(dragged.zoom).toBe(1);

  const box = (await map.boundingBox())!;
  const to = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.click(to.x, to.y);
  await expect
    .poll(async () => {
      const r = (await area.boundingBox())!;
      return Math.hypot(r.x + r.width / 2 - to.x, r.y + r.height / 2 - to.y);
    })
    .toBeLessThan(2);

  await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await viewport(page)).zoom).toBeGreaterThan(1.2);
});

test('minimap: arrow keys pan when it has the focus', async ({ page }) => {
  await page.getByRole('group', { name: 'Minimap' }).focus();
  await page.keyboard.press('ArrowRight');
  const v = await viewport(page);
  expect(v.x).toBeLessThan(0);
  expect(v.y).toBe(0);
});
