import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Diagram } from '../diagram/diagram';
import type { DiagramOptions } from '../diagram/types';
import type { SymbolDef } from '../symbols/types';
import { Minimap } from './minimap';

const box: SymbolDef = {
  type: 'test/box',
  name: 'Box',
  category: 'Test',
  size: { width: 100, height: 50 },
  ports: [
    { id: 'in', position: { x: 0, y: 25 }, direction: 'left' },
    { id: 'out', position: { x: 100, y: 25 }, direction: 'right' },
  ],
};

let container: HTMLDivElement;
let d: Diagram;
let map: Minimap;

/** Longer than the content throttle plus a frame. */
const settle = () => new Promise((r) => setTimeout(r, 160));
const viewRect = () => {
  const r = map.element.querySelector('.pv-minimap-view')!;
  return ['x', 'y', 'width', 'height'].map((k) => Number(r.getAttribute(k)));
};
const viewBox = () => map.element.getAttribute('viewBox')!.split(' ').map(Number);
const nodePath = (status?: string) =>
  map.element.querySelector(
    `.pv-minimap-nodes path${status ? `[data-status="${status}"]` : ':not([data-status])'}`,
  );
/** Screen position of a diagram point on the 200 × 100 minimap. */
const at = (x: number, y: number) => {
  const [bx, by, bw, bh] = viewBox() as [number, number, number, number];
  const s = Math.min(200 / bw, 100 / bh);
  return { clientX: 100 + (x - bx - bw / 2) * s, clientY: 50 + (y - by - bh / 2) * s };
};
const pointer = (type: string, init: PointerEventInit = {}) =>
  map.element.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      ...init,
    }),
  );

async function setup(options: DiagramOptions = {}) {
  d = new Diagram({ symbols: [box], fitOnLoad: 'never', ...options });
  d.load({
    version: 2,
    nodes: [
      { id: 'a', type: 'test/box', position: { x: 0, y: 0 } },
      { id: 'b', type: 'test/box', position: { x: 3900, y: 1950 } },
    ],
    links: [
      { id: 'l', kind: 'process', from: { node: 'a', port: 'out' }, to: { node: 'b', port: 'in' } },
    ],
  });
  d.mount(container);
  map = new Minimap(d, d.view!.root);
  vi.spyOn(map.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 100));
  await settle();
}

beforeEach(async () => {
  container = document.createElement('div');
  document.body.append(container);
  // happy-dom does no layout; give every element an 800x600 client box.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  await setup();
});

afterEach(() => {
  map.destroy();
  d.destroy();
  container.remove();
  vi.restoreAllMocks();
});

describe('Minimap drawing (FR-46)', () => {
  it('draws nodes, links and the visible area in diagram coordinates', () => {
    expect(nodePath()!.getAttribute('d')).toBe('M0 0h100v50h-100zM3900 1950h100v50h-100z');
    expect(map.element.querySelector('.pv-minimap-links')!.getAttribute('d')).toMatch(/^M100 25L/);
    expect(viewRect()).toEqual([0, 0, 800, 600]);
    const [x, y, w, h] = viewBox() as [number, number, number, number];
    expect(x).toBeLessThan(0);
    expect(y).toBeLessThan(0);
    expect(x + w).toBeGreaterThan(4000);
    expect(y + h).toBeGreaterThan(2000);
  });

  it('follows the viewport, and keeps the visible area in the map off the content', async () => {
    d.setViewport({ x: 10000, y: 0, zoom: 2 });
    await settle();
    expect(viewRect()).toEqual([-5000, 0, 400, 300]);
    expect(viewBox()[0]).toBe(-5000);
  });

  it('redraws after model changes, and at most every 100 ms', async () => {
    const bounds = vi.spyOn(d, 'getBounds');
    for (let i = 1; i <= 5; i++) {
      d.update((tx) => tx.updateNode('a', { position: { x: i * 10, y: 0 } }));
      await new Promise((r) => setTimeout(r, 5));
    }
    await settle();
    expect(nodePath()!.getAttribute('d')).toContain('M50 0h100');
    expect(bounds.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('groups nodes by status, and ignores data ticks that keep the status', async () => {
    d.setNodeData('b', {}, 'alarm');
    await settle();
    expect(nodePath('alarm')!.getAttribute('d')).toBe('M3900 1950h100v50h-100z');
    const bounds = vi.spyOn(d, 'getBounds');
    d.setNodeData('b', { value: 1 });
    d.setNodeData('b', { value: 2 }, 'alarm');
    await settle();
    expect(bounds).not.toHaveBeenCalled();
    d.setNodeData('b', {}, '');
    await settle();
    expect(nodePath('alarm')).toBeNull();
  });

  it('can be created before the diagram is mounted, and outside it', async () => {
    const other = new Diagram({ symbols: [box], fitOnLoad: 'never' });
    other.load(d.toJSON());
    const host = document.createElement('div');
    const m = new Minimap(other, host, { ariaLabel: 'Overview' });
    await settle();
    expect(m.element.hasAttribute('viewBox')).toBe(false);
    other.mount(container);
    await settle();
    expect(m.element.hasAttribute('viewBox')).toBe(true);
    expect(m.element.getAttribute('aria-label')).toBe('Overview');
    other.destroy();
    m.destroy();
    expect(host.childElementCount).toBe(0);
  });

  it('draws the routes again when the routing worker delivers them', async () => {
    const bounds = vi.spyOn(d, 'getBounds');
    d.internal.emit('routes', {});
    await settle();
    expect(bounds).toHaveBeenCalledTimes(1);
  });
});

describe('Minimap input (FR-46)', () => {
  const center = () => d.screenToDiagram({ x: 400, y: 300 });

  it('drags the visible area from where it was grabbed, and settles once', async () => {
    const finals: boolean[] = [];
    d.on('viewportChange', (e) => finals.push(!!e.final));
    pointer('pointerdown', at(100, 100)); // inside the visible area: no jump
    expect(d.getViewport()).toEqual({ x: 0, y: 0, zoom: 1 });
    const box = viewBox();
    pointer('pointermove', at(1100, 600));
    expect(d.getViewport().x).toBeCloseTo(-1000);
    expect(d.getViewport().y).toBeCloseTo(-500);
    await settle();
    expect(viewBox()).toEqual(box); // the scale holds still during the drag
    pointer('pointerup');
    pointer('pointermove', at(0, 0));
    expect(d.getViewport().x).toBeCloseTo(-1000);
    expect(finals).toEqual([false, true]);
  });

  it('a press outside the visible area centers it there', () => {
    pointer('pointerdown', at(3000, 1500));
    expect(center().x).toBeCloseTo(3000);
    expect(center().y).toBeCloseTo(1500);
    pointer('pointerup');
  });

  it('the wheel zooms around the middle of the visible area, within the limits', () => {
    const before = center();
    const wheel = (deltaY: number) =>
      map.element.dispatchEvent(
        new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }),
      );
    wheel(-200);
    expect(d.getViewport().zoom).toBeCloseTo(Math.exp(0.3));
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
    wheel(-1e6);
    expect(d.getViewport().zoom).toBe(8);
  });

  it('arrow keys pan by a tenth of the visible area and stay out of the diagram', () => {
    const outside = vi.fn();
    d.view!.root.addEventListener('keydown', outside);
    const key = (k: string) =>
      map.element.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    key('ArrowRight');
    key('ArrowDown');
    expect(d.getViewport()).toEqual({ x: -80, y: -60, zoom: 1 });
    expect(outside).not.toHaveBeenCalled();
    key('+');
    expect(outside).toHaveBeenCalledTimes(1);
  });

  it('a click keeps the selection of the diagram', () => {
    d.setSelection([{ kind: 'node', id: 'a' }]);
    pointer('pointerdown', at(100, 100));
    pointer('pointerup', at(100, 100));
    map.element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(d.getSelection()).toEqual([{ kind: 'node', id: 'a' }]);
  });

  it('does nothing while the viewport is locked', () => {
    d.lockViewport(true);
    pointer('pointerdown', at(3000, 1500));
    pointer('pointermove', at(100, 100));
    pointer('pointerup');
    const wheel = new WheelEvent('wheel', { deltaY: -200, bubbles: true, cancelable: true });
    map.element.dispatchEvent(wheel);
    map.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(d.getViewport()).toEqual({ x: 0, y: 0, zoom: 1 });
    expect(wheel.defaultPrevented).toBe(false); // the page can scroll
  });
});
