/**
 * Minimap (FR-46): a small overview of the whole diagram with the visible area as a rectangle.
 *
 * It draws one path for all links and one path per node status, so it stays a handful of elements at any
 * diagram size. Its SVG `viewBox` is in diagram coordinates: a pan or zoom only moves the rectangle, and
 * the paths are rebuilt only when the content changes, at most every CONTENT_MS.
 */
import type { Diagram } from '../diagram/diagram';
import type { Viewport } from '../diagram/types';
import type { Point, Rect } from '../model/types';
import { unionRects } from '../diagram/geometry';
import { FrameTask } from '../render/frame';
import { DEFAULT_MAX_ZOOM, DEFAULT_MIN_ZOOM, clamp, wheelPixels, zoomAround } from './math';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Shortest time between two redraws of the content, so a drag doesn't rebuild the paths every frame. */
const CONTENT_MS = 100;
/** A wheel gesture ends when the wheel has been quiet for this long. */
const WHEEL_SETTLE_MS = 150;
/** Share of the visible area that one arrow key press pans. */
const KEY_STEP = 0.1;
/** Empty margin around the content, as a share of its longer side. */
const MARGIN = 0.04;

const ARROWS: Record<string, Point> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

const r1 = (n: number) => Math.round(n * 10) / 10;

export interface MinimapOptions {
  /** Accessible name. Default "Minimap". */
  ariaLabel?: string;
}

/**
 * `new Minimap(diagram, container)` appends the minimap to `container`. Use `diagram.view.root` to place it
 * in the diagram's corner, or any element of your own. Node paths carry `data-status`, so the host can
 * colour them like the nodes themselves.
 */
export class Minimap {
  readonly element: SVGSVGElement;
  private readonly links: SVGPathElement;
  private readonly nodes: SVGGElement;
  private readonly nodePaths = new Map<string, SVGPathElement>();
  private readonly visible: SVGRectElement;

  private readonly frame: FrameTask;
  private readonly cleanup: (() => void)[] = [];
  private resizeObserver: ResizeObserver | undefined;
  private contentDirty = true;
  private contentAt = -Infinity;
  private contentTimer: ReturnType<typeof setTimeout> | undefined;
  private wheelTimer: ReturnType<typeof setTimeout> | undefined;
  /** The status each node was last drawn with, to tell which data ticks matter here. */
  private readonly statuses = new Map<string, string>();
  private content: Rect = { x: 0, y: 0, width: 0, height: 0 };
  /** The diagram area that the minimap shows (its viewBox). */
  private extent: Rect = { x: 0, y: 0, width: 1, height: 1 };
  /** The pointer that moves the view, and its offset from the center of the visible area. */
  private drag: { pointerId: number; grab: Point } | null = null;

  constructor(
    private readonly diagram: Diagram,
    container: HTMLElement,
    options: MinimapOptions = {},
  ) {
    const doc = container.ownerDocument;
    const el = <K extends keyof SVGElementTagNameMap>(tag: K, cls: string) => {
      const e = doc.createElementNS(SVG_NS, tag);
      e.setAttribute('class', cls);
      return e;
    };
    const svg = (this.element = el('svg', 'pv-minimap'));
    svg.setAttribute('role', 'group');
    svg.setAttribute('aria-label', options.ariaLabel ?? 'Minimap');
    svg.setAttribute('tabindex', '0');
    this.links = el('path', 'pv-minimap-links');
    this.nodes = el('g', 'pv-minimap-nodes');
    this.visible = el('rect', 'pv-minimap-view');
    svg.append(this.links, this.nodes, this.visible);
    container.append(svg);

    this.frame = new FrameTask(
      () => doc.defaultView,
      () => this.draw(),
    );
    const content = () => {
      this.contentDirty = true;
      this.frame.schedule();
    };
    const i = diagram.internal;
    this.cleanup.push(
      i.on('viewport', () => this.frame.schedule()),
      i.on('model', content),
      i.on('load', content),
      i.on('geometry', content),
      i.on('routes', content),
      i.on('annotationView', content),
      i.on('data', ({ ids }) => {
        if (ids.some((id) => this.statusOf(id) !== this.statuses.get(id))) content();
      }),
      i.on('mount', () => {
        this.observe();
        content();
      }),
    );
    const on = (type: string, fn: (e: never) => void, opts?: AddEventListenerOptions) => {
      svg.addEventListener(type, fn as unknown as EventListener, opts);
      this.cleanup.push(() => svg.removeEventListener(type, fn as unknown as EventListener, opts));
    };
    on('pointerdown', this.onDown);
    on('pointermove', this.onMove);
    on('pointerup', this.onUp);
    on('pointercancel', this.onUp);
    on('wheel', this.onWheel, { passive: false });
    on('keydown', this.onKey);
    // Inside the diagram root, a click here must not select, clear the selection or open a menu there.
    const stop = (e: Event) => e.stopPropagation();
    for (const type of ['click', 'dblclick', 'contextmenu']) on(type, stop);
    this.observe();
    this.frame.schedule();
  }

  destroy(): void {
    this.frame.cancel();
    clearTimeout(this.contentTimer);
    clearTimeout(this.wheelTimer);
    this.resizeObserver?.disconnect();
    for (const c of this.cleanup.splice(0)) c();
    this.element.remove();
  }

  // ---- drawing -------------------------------------------------------------

  /** The visible area depends on the size of the diagram's root, which has no event of its own. */
  private observe(): void {
    const root = this.diagram.view?.root;
    const RO = root?.ownerDocument.defaultView?.ResizeObserver;
    if (!root || !RO || this.resizeObserver) return;
    this.resizeObserver = new RO(() => this.frame.schedule());
    this.resizeObserver.observe(root);
  }

  private statusOf(id: string): string | undefined {
    const n = this.diagram.store.nodes.get(id);
    return n && (n.status ?? '');
  }

  private draw(): void {
    if (!this.diagram.view) return; // not mounted yet, or destroyed
    if (this.contentDirty) {
      const wait = this.contentAt + CONTENT_MS - performance.now();
      if (wait <= 0) this.drawContent();
      else
        this.contentTimer ??= setTimeout(() => {
          this.contentTimer = undefined;
          this.frame.schedule();
        }, wait);
    }
    this.drawView();
  }

  private drawContent(): void {
    const d = this.diagram;
    this.contentDirty = false;
    this.contentAt = performance.now();
    this.content = d.getBounds(); // also flushes the renderer, so the routes below are current

    let links = '';
    for (const id of d.store.links.keys()) {
      const pts = d.renderer?.getLinkPath(id);
      pts?.forEach((p, i) => (links += `${i ? 'L' : 'M'}${r1(p.x)} ${r1(p.y)}`));
    }
    this.links.setAttribute('d', links);

    const byStatus = new Map<string, string>();
    this.statuses.clear();
    for (const n of d.store.nodes.values()) {
      const status = n.status ?? '';
      this.statuses.set(n.id, status);
      const b = d.itemBounds({ kind: 'node', id: n.id })!;
      const w = r1(b.width);
      const box = `M${r1(b.x)} ${r1(b.y)}h${w}v${r1(b.height)}h${-w}z`;
      byStatus.set(status, (byStatus.get(status) ?? '') + box);
    }
    for (const [status, path] of this.nodePaths)
      if (!byStatus.has(status)) {
        path.remove();
        this.nodePaths.delete(status);
      }
    for (const [status, boxes] of byStatus) {
      let path = this.nodePaths.get(status);
      if (!path) {
        path = this.element.ownerDocument.createElementNS(SVG_NS, 'path');
        if (status) path.setAttribute('data-status', status);
        this.nodes.append(path);
        this.nodePaths.set(status, path);
      }
      path.setAttribute('d', boxes);
    }
  }

  /** The part of the diagram that is on screen, in diagram coordinates. */
  private visibleArea(v: Viewport = this.diagram.getViewport()): Rect {
    const root = this.diagram.view?.root;
    return {
      x: -v.x / v.zoom,
      y: -v.y / v.zoom,
      width: (root?.clientWidth ?? 0) / v.zoom,
      height: (root?.clientHeight ?? 0) / v.zoom,
    };
  }

  private drawView(): void {
    const v = this.visibleArea();
    for (const k of ['x', 'y', 'width', 'height'] as const)
      this.visible.setAttribute(k, String(r1(v[k])));
    // While the user drags the rectangle the scale must hold still, or the map moves under the pointer.
    if (this.drag) return;
    const c = this.content;
    const m = Math.max(c.width, c.height) * MARGIN;
    const padded = { x: c.x - m, y: c.y - m, width: c.width + 2 * m, height: c.height + 2 * m };
    // Include the visible area, so the rectangle can't get lost when the user pans off the content.
    const e = this.diagram.store.nodes.size ? unionRects([padded, v])! : v;
    this.extent = { ...e, width: Math.max(1, e.width), height: Math.max(1, e.height) };
    const { x, y, width, height } = this.extent;
    this.element.setAttribute('viewBox', `${r1(x)} ${r1(y)} ${r1(width)} ${r1(height)}`);
  }

  // ---- input ---------------------------------------------------------------

  /** A pointer position in diagram coordinates: the inverse of `viewBox` with "xMidYMid meet". */
  private toDiagram(e: { clientX: number; clientY: number }): Point {
    const r = this.element.getBoundingClientRect();
    const b = this.extent;
    const scale = Math.min(r.width / b.width, r.height / b.height) || 1;
    return {
      x: b.x + b.width / 2 + (e.clientX - r.left - r.width / 2) / scale,
      y: b.y + b.height / 2 + (e.clientY - r.top - r.height / 2) / scale,
    };
  }

  /** The viewport at the current zoom with `p` in the middle of the visible area. */
  private centeredOn(p: Point): Viewport {
    const { zoom } = this.diagram.getViewport();
    const root = this.diagram.view!.root;
    return {
      zoom,
      x: root.clientWidth / 2 - p.x * zoom,
      y: root.clientHeight / 2 - p.y * zoom,
    };
  }

  private blocked(): boolean {
    return !this.diagram.view || this.diagram.isViewportLocked();
  }

  private onDown = (e: PointerEvent) => {
    e.stopPropagation(); // the diagram must not start a pan or a selection box
    if (e.button !== 0 || this.drag || this.blocked()) return;
    this.diagram.setViewport({}); // stops a running animation, which would fight the drag
    const p = this.toDiagram(e);
    const v = this.visibleArea();
    const inside = p.x >= v.x && p.x <= v.x + v.width && p.y >= v.y && p.y <= v.y + v.height;
    // Grab the rectangle where it was pressed. A press outside it brings its center to the pointer.
    const grab = inside
      ? { x: p.x - v.x - v.width / 2, y: p.y - v.y - v.height / 2 }
      : { x: 0, y: 0 };
    this.drag = { pointerId: e.pointerId, grab };
    this.element.classList.add('pv-minimap-dragging');
    try {
      this.element.setPointerCapture(e.pointerId);
    } catch {
      /* the pointer may already be released */
    }
    if (!inside) this.diagram.applyViewport(this.centeredOn(p));
  };

  private onMove = (e: PointerEvent) => {
    if (!this.drag || this.drag.pointerId !== e.pointerId || this.blocked()) return;
    const p = this.toDiagram(e);
    const { grab } = this.drag;
    this.diagram.applyViewport(this.centeredOn({ x: p.x - grab.x, y: p.y - grab.y }));
  };

  private onUp = (e: PointerEvent) => {
    if (this.drag?.pointerId !== e.pointerId) return;
    this.drag = null;
    this.element.classList.remove('pv-minimap-dragging');
    this.settle();
    this.frame.schedule(); // the extent may follow again
  };

  /** Ends a gesture: emits `viewportChange` with `final: true` (FR-47). */
  private settle(): void {
    if (this.diagram.view) this.diagram.applyViewport(this.diagram.getViewport(), true);
  }

  /** Zooms around the middle of the visible area, with the same steps as the wheel over the diagram. */
  private onWheel = (e: WheelEvent) => {
    if (this.blocked()) return; // let the page scroll
    e.preventDefault();
    e.stopPropagation();
    const d = this.diagram;
    if (this.wheelTimer === undefined) d.setViewport({}); // stops a running animation
    clearTimeout(this.wheelTimer);
    this.wheelTimer = setTimeout(() => {
      this.wheelTimer = undefined;
      this.settle();
    }, WHEEL_SETTLE_MS);
    const vp = d.getViewport();
    const zoom = clamp(
      vp.zoom * Math.exp(-wheelPixels(e) * (e.ctrlKey ? 0.01 : 0.0015)),
      d.options.minZoom ?? DEFAULT_MIN_ZOOM,
      d.options.maxZoom ?? DEFAULT_MAX_ZOOM,
    );
    const root = d.view!.root;
    const middle = { x: root.clientWidth / 2, y: root.clientHeight / 2 };
    if (zoom !== vp.zoom) d.applyViewport(zoomAround(vp, zoom, middle));
  };

  /** Arrow keys pan. Other keys (+, -, 0) reach the diagram, which zooms. */
  private onKey = (e: KeyboardEvent) => {
    const dir = ARROWS[e.key];
    if (!dir || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation(); // in the diagram, arrows move the focus or nudge the selection
    if (this.blocked()) return;
    const root = this.diagram.view!.root;
    const vp = this.diagram.getViewport();
    this.diagram.setViewport({
      x: vp.x - dir.x * root.clientWidth * KEY_STEP,
      y: vp.y - dir.y * root.clientHeight * KEY_STEP,
    });
  };
}
