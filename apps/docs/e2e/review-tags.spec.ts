/** The example tag checks of the review demo (PRD FR-57): the rules on their own, then on the page. */
import type { DiagramModel, LinkModel, NodeModel } from '@pipeline-view/core';
import { expect, test } from '@playwright/test';
import { checkTags, parseLine } from '../src/demos/review/checks';

test.use({ viewport: { width: 1600, height: 1000 } });

const item = (id: string, type: string, label?: string): NodeModel => ({
  id,
  type,
  position: { x: 0, y: 0 },
  ...(label && { label }),
});
const bubble = (id: string, letters: string, loop?: number): NodeModel => ({
  ...item(id, 'process/instrument'),
  data: { letters, loop },
});
const line = (id: string, from: string, to: string, label: string): LinkModel => ({
  id,
  kind: 'process',
  from: { node: from, port: 'out' },
  to: { node: to, port: 'in' },
  label,
});
/** The problems as "id code", sorted. */
const found = (nodes: NodeModel[], links: LinkModel[] = []) => {
  const out: string[] = [];
  checkTags({ version: 2, nodes, links } satisfies DiagramModel, (_, id, i) =>
    out.push(`${id} ${i.code}`),
  );
  return out.sort();
};

test.describe('rules', () => {
  test('duplicate tags ignore case and separators, and need a number', () => {
    expect(
      found([
        item('a', 'process/pump', 'P-101'),
        item('b', 'process/pump', 'p 101'),
        item('c', 'process/pump', 'P-102'),
        item('d', 'process/pump', 'P-10-1'),
        item('e', 'process/tank', 'Sump'),
        item('f', 'process/tank', 'Sump'),
      ]),
    ).toEqual(['a duplicate-tag', 'b duplicate-tag']);
  });

  test('ISA-5.1 letters are checked on instruments and control valves only', () => {
    expect(
      found([
        bubble('a', 'PTT', 1),
        bubble('b', 'PI', 2),
        bubble('c', 'P'), // no loop number: its letters are still read
        item('d', 'process/control-valve', 'F-4'),
        item('e', 'process/pump', 'P-5'),
        item('f', 'gas/gate-valve', 'V-6'),
      ]),
    ).toEqual(['a isa-letters', 'c isa-letters', 'd isa-letters']);
  });

  test('a lone transmitter or controller is reported, a lone gauge or valve is not', () => {
    expect(found([bubble('a', 'PT', 1), bubble('b', 'TT', 1)])).toEqual([
      'a lone-loop',
      'b lone-loop',
    ]);
    expect(found([bubble('a', 'PT', 1), bubble('b', 'PIC', 1)])).toEqual([]);
    expect(found([bubble('a', 'PIC', 1), item('b', 'process/control-valve', 'PCV-1A')])).toEqual(
      [],
    );
    expect(found([bubble('a', 'PG', 1), item('b', 'process/control-valve', 'PCV-2')])).toEqual([]);
    // Equipment with the same number isn't a member: T-1 is a tank, not a temperature loop.
    expect(found([bubble('a', 'TT', 1), item('b', 'process/tank', 'T-1')])).toEqual([
      'a lone-loop',
    ]);
  });

  test('line labels', () => {
    expect(parseLine('6"-PW-1001-A1A')).toEqual({ size: '6"', line: 'PW-1001' });
    expect(parseLine('1 1/2″-cs-5')).toEqual({ size: '1 1/2"', line: 'CS-5' });
    expect(parseLine('DN 150-PW1001')).toEqual({ size: 'DN150', line: 'PW-1001' });
    expect(parseLine('To flare')).toBeUndefined();
  });

  test('a line may change size at a reducer only', () => {
    const nodes = [
      item('a', 'process/pump'),
      item('r', 'gas/concentric-reducer'),
      item('b', 'process/tank'),
      item('c', 'process/tank'),
    ];
    const good = [line('l1', 'a', 'r', '6"-PW-1'), line('l2', 'r', 'b', '4"-PW-1')];
    expect(found(nodes, good)).toEqual([]);
    expect(found(nodes, [...good, line('l3', 'b', 'c', '4"-PW-1')])).toEqual([]);
    expect(found(nodes, [...good, line('l3', 'b', 'c', '3"-PW-1')])).toEqual([
      'l1 line-size',
      'l2 line-size',
      'l3 line-size',
    ]);
    expect(
      found(nodes, [line('l1', 'a', 'b', '6"-PW-1'), line('l2', 'b', 'c', '4"-PW-2')]),
    ).toEqual([]);
  });
});

test('the tag example shows every kind of problem, and a corrected tag clears its marker', async ({
  page,
}) => {
  await page.goto('./#/review');
  const canvas = page.getByTestId('review-canvas');
  const problems = page.getByTestId('issue-list');
  const tag = page.getByTestId('tag-field').getByRole('textbox', { name: 'Tag' });
  await page.getByRole('combobox', { name: 'Example' }).selectOption('Tag checks');
  await expect(problems).toContainText('2 errors, 3 warnings, 1 info');
  await expect(canvas.locator('.pv-issue-badge')).toHaveCount(6);

  await problems
    .getByRole('button', { name: /P-201.*used 2 times/ })
    .last()
    .click();
  await tag.fill('P-202');
  await tag.press('Enter');
  await expect(problems).not.toContainText('used 2 times');

  await problems.getByRole('button', { name: /LTT-202/ }).click();
  await tag.fill('LG-202');
  await tag.press('Enter');
  await expect(problems).not.toContainText('given twice');

  await problems.getByRole('button', { name: /3"-PW-1002/ }).click();
  await tag.fill('4"-PW-1002');
  await tag.press('Enter');
  await expect(problems).toContainText('1 info');
  await expect(problems).toContainText('PT-301 is the only instrument in loop P-301.');
  await expect(canvas.locator('.pv-issue-badge')).toHaveCount(1);

  // Going back opens the first example again, with its own problems.
  await page.getByRole('combobox', { name: 'Example' }).selectOption('Changed drawing');
  await expect(problems).toContainText('1 error, 1 warning, 1 info');
});
