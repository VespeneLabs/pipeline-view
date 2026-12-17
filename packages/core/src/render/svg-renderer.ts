/**
 * SVG renderer for nodes and links. Every model event only marks things dirty; one rAF flush applies them.
 * - Data ticks (setNodeData) re-render only the symbol markup and data-status of the touched nodes. No routing.
 * - Structural changes reroute only the links attached to changed nodes, plus those the router reports as affected.
 */
import type { LinkAttach, LinkEnd, LinkModel, NodeModel, Point, Rect } from '../model/types';
import type { Crossing, Junction, RouteEndpoint, RouteRequest, Router } from '../routing/types';
import type { SymbolDef } from '../symbols/types';
import type { ItemRef, ModelDiff } from '../diagram/types';
import type { Diagram } from '../diagram/diagram';
import type { View } from '../viewport/view';
import { FrameTask } from './frame';
import { RouteAnalyzer } from '../routing/analyze';
import { createRouter } from '../routing/router';
import { createRoutingWorker, type RoutingWorker } from '../routing/worker-client';
import { DEFAULT_CULL_THRESHOLD } from './culling';
import {
  nodeBounds,
  nodeLabelPlacement,
  nodeLabelBox,
  nodeTransform,
  portPoint,
  portPointToward,
  type ResolvedPort,
  resolvePorts,
  symbolSize,
} from '../diagram/geometry';
import { findPort, nodePorts, nodeSize } from '../symbols/resolve';
import type { PortDef, PortDirection } from '../symbols/types';
import { arrowsPath, linkPath, ticksPath } from './paths';
import { LinkLabelLayout } from './link-labels';
import { attachCycle, attachHosts, pointAlong } from '../diagram/attach';
import { arrival, branchDirections, partingPoint, pathCrosses, trunkPath } from '../diagram/branch';
import { orientationKey, uprightTexts } from './upright';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Space kept between a pipe and a node label. */
const LABEL_MARGIN = 4;
const labelObstacleId = (nodeId: string) => `${nodeId}\u0000label`;
const rectKey = (r: Rect | null) => (r ? `${r.x},${r.y},${r.width},${r.height}` : '');
const SELECTION_PAD = 4;

interface NodeEl {
  g: SVGGElement;
  body: SVGGElement;
  symbol: SVGGElement;
  label: SVGTextElement | null;
  markup: string;
  node: NodeModel;
  /** Ports last rendered, to detect per-node port changes. */
  portSig?: string;
  /** Obstacle rect and resolved port points (diagram coordinates) last given to the router. */
  obstacleSig?: string;
  portPointSig?: string;
  /** Orientation the text counter-transforms were written for (see render/upright.ts). */
  orient?: string;
  /** Label obstacle last given to the router ('' when there is none). */
  labelSig?: string;
}

/** A port's links with a host-given branch point in effect (`NodeModel.branchPoints`). */
interface Fan {
  key: string;
  /** The branch point, in diagram coordinates. */
  at: Point;
  /** From the port to the branch point. */
  trunk: Point[];
  links: string[];
  directions?: Map<string, PortDirection>;
}

interface LinkEl {
  g: SVGGElement;
  hit: SVGPathElement;
  line: SVGPathElement;
  flow: SVGPathElement | null;
  arrows: SVGPathElement;
  d: string;
  label?: SVGTextElement;
}

export interface RenderMetrics {
  /** Duration of the last flush, in ms. */
  lastFlushMs: number;
  /** Duration of the last flush that only carried data ticks. */
  lastDataFlushMs: number;
}

export class SvgRenderer {
  private readonly nodes = new Map<string, NodeEl>();
  private readonly links = new Map<string, LinkEl>();
  private readonly routes = new Map<string, Point[]>();
  /** The router's node clearance, for deciding whether a resize reaches a route. */
  private readonly clearance: number;
  /** Incremental line-jump / junction analysis: drag frames only re-check the links they reroute. */
  private analyzer = new RouteAnalyzer();
  private crossings = new Map<string, Point[]>();
  private readonly junctionLayer: SVGGElement;
  private readonly router: Router;
  /** Link labels avoid nodes and each other; re-placed incrementally as routes and nodes change. */
  private linkLabels = new LinkLabelLayout();
  /** Node bounds as last seen by the label layout. */
  private readonly nodeRects = new Map<string, Rect>();

  private readonly dirtyNodes = new Set<string>();
  /** Nodes whose size changed outside the model (measured HTML nodes). */
  private readonly forceGeometry = new Set<string>();
  private readonly dataNodes = new Set<string>();
  private readonly reroute = new Set<string>();
  private readonly removedNodes = new Set<string>();
  private readonly removedLinks = new Set<string>();
  private selectionDirty = false;
  private fullRebuild = true;
  private readonly frame = new FrameTask(
    () => this.view.root.ownerDocument.defaultView,
    () => this.flush(),
  );
  private readonly unsubscribe: (() => void)[] = [];
  private selected = new Set<string>();
  /** Ports with at least one link, as node/port keys; mirrored as data-occupied on port circles (FR-41). */
  private occupied = new Set<string>();
  readonly metrics: RenderMetrics = { lastFlushMs: 0, lastDataFlushMs: 0 };

  constructor(
    private readonly diagram: Diagram,
    private readonly view: View,
    router?: Router,
  ) {
    this.router = router ?? createRouter(diagram.options.routing);
    this.clearance = diagram.options.routing?.clearance ?? 12;
    this.junctionLayer = this.svg('g', { class: 'pv-junctions' }) as SVGGElement;
    view.layers.links.after(this.junctionLayer);
    const i = diagram.internal;
    this.unsubscribe.push(
      i.on('load', () => this.markFull()),
      i.on('model', ({ diff }) => this.onModel(diff)),
      i.on('geometry', ({ ids }) => {
        for (const id of ids) {
          this.dirtyNodes.add(id);
          this.forceGeometry.add(id);
        }
        this.schedule();
      }),
      i.on('data', ({ ids }) => {
        // Live data that changes a node's ports or size (FR-40) needs the structural path: redraw the
        // ports, update the routing obstacle and reroute attached links. Plain data ticks stay cheap.
        for (const id of ids) {
          if (this.geometryFromData(id)) this.dirtyNodes.add(id);
          else this.dataNodes.add(id);
        }
        this.schedule();
      }),
      diagram.on('selectionChange', () => {
        this.selectionDirty = true;
        this.schedule();
      }),
    );
    this.schedule();
  }

  // ---- scheduling ----------------------------------------------------------

  private markFull(): void {
    this.fullRebuild = true;
    this.schedule();
  }

  private schedule(): void {
    this.frame.schedule();
  }

  private onModel(diff: ModelDiff): void {
    if (diff.added.links.length + diff.changed.links.length + diff.removed.links.length)
      this.attachIndex = this.fanIndex = null;
    for (const id of diff.removed.nodes) this.removedNodes.add(id);
    for (const id of diff.removed.links) this.removedLinks.add(id);
    for (const id of [...diff.added.nodes, ...diff.changed.nodes]) this.dirtyNodes.add(id);
    for (const id of [...diff.added.links, ...diff.changed.links]) this.reroute.add(id);
    this.schedule();
  }

  /** Applies all pending changes synchronously. Normally called from rAF; tests and export call it directly. */
  flush(): void {
    this.frame.cancel();
    const t0 = now();
    const dataOnly =
      !this.fullRebuild &&
      this.dirtyNodes.size + this.reroute.size + this.removedNodes.size + this.removedLinks.size ===
        0;
    if (this.fullRebuild) this.rebuild();
    else this.applyIncremental();
    for (const id of this.dataNodes) this.renderNodeData(id);
    this.dataNodes.clear();
    if (this.selectionDirty) this.renderSelection();
    const dt = now() - t0;
    this.metrics.lastFlushMs = dt;
    if (dataOnly) this.metrics.lastDataFlushMs = dt;
  }

  // ---- full / incremental --------------------------------------------------

  private rebuild(): void {
    // Every full rebuild invalidates any off-thread job still in flight.
    this.routeEpoch++;
    this.fullRebuild = false;
    for (const el of this.nodes.values()) el.g.remove();
    for (const el of this.links.values()) el.g.remove();
    this.nodes.clear();
    this.links.clear();
    this.routes.clear();
    this.attachIndex = this.fanIndex = null;
    this.fanSeen.clear();
    this.analyzer = new RouteAnalyzer();
    this.linkLabels = new LinkLabelLayout();
    this.nodeRects.clear();
    this.dirtyNodes.clear();
    this.reroute.clear();
    this.removedNodes.clear();
    this.removedLinks.clear();
    const store = this.diagram.store;
    const obstacles = new Map<string, ReturnType<typeof nodeBounds>>();
    for (const n of store.nodes.values()) {
      this.upsertNode(n);
      const g = this.geometrySig(n);
      Object.assign(this.nodes.get(n.id)!, { obstacleSig: g.rectSig, portPointSig: g.pointSig });
      obstacles.set(n.id, g.rect);
      this.nodeRects.set(n.id, g.rect);
      const label = this.labelObstacle(n);
      this.nodes.get(n.id)!.labelSig = rectKey(label);
      if (label) obstacles.set(labelObstacleId(n.id), label);
    }
    this.router.setObstacles(obstacles);
    this.crossings = new Map();
    this.pendingWorker.clear();
    this.movedDuringFlight.clear();
    const all = [...store.links.keys()];
    if (this.useWorker(all.length)) this.routeOffThread(obstacles, all);
    else this.routeLinks(all);
    this.fanChanges();
    this.placeLinkLabels();
    this.selectionDirty = true;
  }

  // ---- off-thread full routing (FR-55) -------------------------------------

  private worker: RoutingWorker | undefined;
  /** Bumped on every full rebuild: a worker result for an older document is dropped. */
  private routeEpoch = 0;
  /** Auto links drawn as placeholders, waiting for the worker's routes. */
  private readonly pendingWorker = new Set<string>();
  /** Nodes moved, resized or removed while a job was in flight: their obstacle updates are replayed. */
  private readonly movedDuringFlight = new Set<string>();

  private useWorker(linkCount: number): boolean {
    const opt = this.diagram.options.routingWorker;
    if (!opt || !this.router.adoptRoutes) return false;
    const injected = typeof opt === 'object' && !!opt.createWorker;
    if (!injected && typeof Worker === 'undefined') return false;
    const c = this.diagram.options.culling;
    const threshold = (typeof c === 'object' ? c.threshold : undefined) ?? DEFAULT_CULL_THRESHOLD;
    return linkCount >= threshold;
  }

  /**
   * Draws straight port-to-port placeholders now and routes everything in the Worker. When the result
   * comes back, links that are still placeholders adopt their routes; links re-routed on the main thread
   * meanwhile (an edit) keep theirs. A newer load drops the result; a failure falls back to sync routing.
   */
  private routeOffThread(obstacles: Map<string, Rect>, ids: string[]): void {
    const store = this.diagram.store;
    const epoch = this.routeEpoch;
    const requests: RouteRequest[] = [];
    // Links with an end on another link need that link's route first: they wait as placeholders and
    // are routed here once the Worker's routes are in.
    // The same goes for links that share a trunk to a host-given branch point.
    const { depth } = this.attachments();
    this.fanCache.clear();
    const attached = ids.filter((id) => depth.get(id) || this.inFan(store.links.get(id)!));
    const waits = new Set(attached);
    for (const id of ids) {
      const l = store.links.get(id)!;
      const from = this.endpoint(l, 'from');
      const to = this.endpoint(l, 'to');
      if (waits.has(id)) {
        this.routes.set(id, [from.point, to.point]);
        this.pendingWorker.add(id);
      } else if (l.routing === 'manual') {
        this.routes.set(id, [from.point, ...(l.waypoints ?? []), to.point]);
      } else {
        requests.push({ linkId: id, from, to, waypoints: l.waypoints });
        this.routes.set(id, [from.point, to.point]);
        this.pendingWorker.add(id);
      }
    }
    for (const id of ids) this.drawLink(store.links.get(id)!);
    this.drawJunctions([]);
    const opt = this.diagram.options.routingWorker;
    this.worker ??= createRoutingWorker(typeof opt === 'object' ? opt : {});
    this.worker.routeAll([...obstacles], requests, this.diagram.options.routing).then(
      (results) => {
        if (epoch !== this.routeEpoch || this.destroyed) return;
        const adopted = results.filter(
          (r) => this.pendingWorker.has(r.linkId) && store.links.has(r.linkId),
        );
        const keep = new Set(adopted.map((r) => r.linkId));
        this.router.adoptRoutes!(
          requests.filter((q) => keep.has(q.linkId)),
          adopted,
        );
        for (const r of adopted) {
          this.routes.set(r.linkId, r.points);
          this.pendingWorker.delete(r.linkId);
        }
        // Worker routes used the obstacles at job start. Replay obstacle updates for nodes that moved
        // meanwhile, now that the adopted routes are stored, and re-route what they affect.
        const reroute = new Set<string>();
        for (const id of this.movedDuringFlight) {
          const n = store.nodes.get(id);
          const rect = n ? nodeBounds(n, this.def(n)) : null;
          for (const l of this.router.updateObstacle(id, rect))
            if (store.links.has(l)) reroute.add(l);
          const label = n ? this.labelObstacle(n) : null;
          for (const l of this.router.updateObstacle(labelObstacleId(id), label))
            if (store.links.has(l)) reroute.add(l);
        }
        this.movedDuringFlight.clear();
        for (const id of attached)
          if (this.pendingWorker.has(id) && store.links.has(id)) reroute.add(id);
        if (reroute.size) this.routeLinks([...reroute]);
        // Manual links were drawn already; analyze them together with the adopted routes.
        const manual = ids.filter(
          (id) => store.links.get(id)?.routing === 'manual' && !waits.has(id),
        );
        this.finishRoutes([...keep, ...manual].filter((id) => !reroute.has(id)));
        this.diagram.internal.emit('routes', {});
      },
      (err: Error) => {
        if (err.name === 'AbortError' || epoch !== this.routeEpoch || this.destroyed) return;
        const left = [...this.pendingWorker].filter((id) => store.links.has(id));
        this.pendingWorker.clear();
        this.routeLinks(left);
        this.diagram.internal.emit('routes', {});
      },
    );
  }

  private applyIncremental(): void {
    const store = this.diagram.store;
    const removed = [...this.removedLinks];
    for (const id of this.removedLinks) {
      this.links.get(id)?.g.remove();
      this.links.delete(id);
      this.routes.delete(id);
      this.linkLabels.set(id, null);
    }
    if (this.removedLinks.size) {
      this.router.removeRoutes([...this.removedLinks]);
      // Ends that were attached to a removed link go back to their ports.
      const { dependents } = this.attachments();
      for (const id of this.removedLinks)
        for (const d of dependents.get(id) ?? []) this.reroute.add(d);
    }
    for (const id of this.removedNodes) {
      this.nodes.get(id)?.g.remove();
      this.nodes.delete(id);
      this.setNodeRect(id, null);
      for (const l of this.router.updateObstacle(id, null)) this.reroute.add(l);
      for (const l of this.router.updateObstacle(labelObstacleId(id), null)) this.reroute.add(l);
      if (this.pendingWorker.size) this.movedDuringFlight.add(id);
    }
    for (const id of this.dirtyNodes) {
      const n = store.nodes.get(id);
      if (!n) continue;
      const prevEl = this.nodes.get(id);
      const prev = prevEl?.node;
      const prevPorts = prevEl?.portSig;
      this.upsertNode(n);
      // Per-node size and ports (FR-40) can change with data: the obstacle and attached links follow.
      const def = this.def(n);
      const geometryChanged =
        !prev ||
        this.forceGeometry.has(id) ||
        prevPorts !== this.nodes.get(id)!.portSig ||
        !sameSize(nodeSize(def, prev), nodeSize(def, n)) ||
        prev.position !== n.position ||
        prev.rotation !== n.rotation ||
        prev.flipX !== n.flipX ||
        prev.flipY !== n.flipY ||
        prev.type !== n.type;
      if (geometryChanged) {
        // Only what actually moved counts, so a content-sized HTML node whose text width changes on a
        // data tick doesn't re-route its links unless its ports or its obstacle really moved (FR-4).
        const el = this.nodes.get(id)!;
        const { rect, rectSig, pointSig } = this.geometrySig(n);
        const portsMoved = pointSig !== el.portPointSig;
        if (rectSig !== el.obstacleSig) {
          this.setNodeRect(id, rect);
          // The main router can't see pending (placeholder) links yet; replay this after adoption.
          if (this.pendingWorker.size) this.movedDuringFlight.add(id);
          const own = new Set(store.linksOf(id).map((l) => l.id));
          for (const l of this.router.updateObstacle(id, rect)) {
            // The router always reports the node's own links. With the ports in place, they only need a
            // new route when the resized node (plus the router's clearance) now reaches their path.
            if (
              portsMoved ||
              !own.has(l) ||
              crossesInterior(this.routes.get(l), rect, this.clearance)
            ) {
              this.reroute.add(l);
            }
          }
        }
        if (portsMoved) {
          for (const l of store.linksOf(id)) this.reroute.add(l.id);
        }
        el.obstacleSig = rectSig;
        el.portPointSig = pointSig;
      }
      // The label's box moves with the node and changes with its text.
      const el = this.nodes.get(id)!;
      const label = this.labelObstacle(n);
      const labelSig = rectKey(label);
      if (labelSig !== el.labelSig) {
        if (this.pendingWorker.size) this.movedDuringFlight.add(id);
        for (const l of this.router.updateObstacle(labelObstacleId(id), label)) this.reroute.add(l);
        el.labelSig = labelSig;
      }
    }
    // A branch point that moved, became reachable or blocked, or whose port gained or lost a link.
    for (const id of this.fanChanges()) this.reroute.add(id);
    const ids = [...this.reroute].filter((id) => store.links.has(id));
    this.removedLinks.clear();
    this.removedNodes.clear();
    this.dirtyNodes.clear();
    this.forceGeometry.clear();
    this.reroute.clear();
    // Removing links alone must still refresh jumps and junction dots.
    if (ids.length || removed.length) this.routeLinks(ids, removed);
    // Also when nothing was routed: a node may have moved onto a label, or off one.
    this.placeLinkLabels();
  }

  // ---- nodes ---------------------------------------------------------------

  /**
   * The label as a router obstacle. The router inflates every obstacle by its clearance; a label only
   * needs a small margin, so the rect is shrunk by the difference (it may end up with a negative size,
   * which inflates to exactly the label box plus the margin).
   */
  private labelObstacle(n: NodeModel): Rect | null {
    if (this.diagram.options.routeAroundLabels === false) return null;
    const box = nodeLabelBox(n, this.def(n));
    if (!box) return null;
    const inset = this.clearance - LABEL_MARGIN;
    return {
      x: box.x + inset,
      y: box.y + inset,
      width: box.width - 2 * inset,
      height: box.height - 2 * inset,
    };
  }

  /** The node's obstacle rect and resolved port points, as comparable signatures. */
  private geometrySig(n: NodeModel) {
    const def = this.def(n);
    const rect = nodeBounds(n, def);
    const rectSig = `${rect.x},${rect.y},${rect.width},${rect.height}`;
    const pointSig = resolvePorts(n, def)
      .map((p) => `${p.id}@${p.point.x},${p.point.y}:${p.direction}`)
      .join('|');
    return { rect, rectSig, pointSig };
  }

  private def(n: NodeModel): SymbolDef | undefined {
    return this.diagram.symbols.get(n.type);
  }

  private upsertNode(n: NodeModel): void {
    let el = this.nodes.get(n.id);
    if (!el) {
      const g = this.svg('g', { class: 'pv-node' }) as SVGGElement;
      g.dataset.nodeId = n.id;
      // Stable test hooks (part of the public API, see @vespenelabs/pipeline-view/testing).
      g.dataset.pvNodeId = n.id;
      // Roving tabindex: render/a11y.ts gives the focused node tabindex 0.
      g.setAttribute('role', 'button');
      g.setAttribute('tabindex', '-1');
      const body = this.svg('g', { class: 'pv-node-body' }) as SVGGElement;
      const symbol = this.svg('g', { class: 'pv-symbol' }) as SVGGElement;
      // Symbols are stroke-only. This transparent box makes the whole symbol clickable; ports stay on top.
      const hit = this.svg('rect', { class: 'pv-node-hit' });
      body.append(hit, symbol);
      g.append(body);
      this.view.layers.nodes.append(g);
      el = { g, body, symbol, label: null, markup: '', node: n };
      this.nodes.set(n.id, el);
      this.renderPorts(el, n);
    } else if (portSignature(nodePorts(this.def(n), n)) !== el.portSig) {
      // Type changed, or per-node ports changed (FR-40).
      for (const p of el.body.querySelectorAll('.pv-port')) p.remove();
      this.renderPorts(el, n);
    }
    el.node = n;
    const def = this.def(n);
    el.g.dataset.type = n.type;
    el.body.setAttribute('transform', nodeTransform(n, def));
    const size = symbolSize(def, n);
    const hit = el.body.firstElementChild!;
    hit.setAttribute('width', String(size.width));
    hit.setAttribute('height', String(size.height));
    this.setStatus(el.g, n.status);
    el.g.toggleAttribute('data-locked', !!n.locked);
    this.setAriaLabel(el.g, n, def);
    this.renderSymbol(el, n, def);
    this.renderLabel(el, n, def);
    this.renderPortLabels(el, n, def);
    if (this.selected.has(refKey({ kind: 'node', id: n.id }))) this.placeSelectionBox(n.id);
  }

  /** "P-101, Centrifugal pump, alarm": label (or id), symbol name, then status (NFR-4). */
  private setAriaLabel(g: Element, n: NodeModel, def: SymbolDef | undefined): void {
    const parts = [n.label || n.id, def?.name ?? n.type];
    if (n.status) parts.push(n.status);
    const text = parts.join(', ');
    if (g.getAttribute('aria-label') !== text) g.setAttribute('aria-label', text);
  }

  /** @internal Culling (FR-55): data ticks for culled nodes wait until the node is visible again. */
  isCulled: ((nodeId: string) => boolean) | undefined;
  private readonly staleData = new Set<string>();

  /** @internal Re-renders nodes whose data ticks were deferred while culled. */
  catchUp(ids: Iterable<string>): void {
    for (const id of ids) {
      if (!this.staleData.delete(id)) continue;
      this.renderNodeData(id);
    }
  }

  /** @internal Bounds of a link's rendered route (diagram coordinates), for culling. */
  linkBounds(id: string): { x: number; y: number; width: number; height: number } | undefined {
    const pts = this.routes.get(id);
    if (!pts?.length) return undefined;
    let x1 = Infinity;
    let y1 = Infinity;
    let x2 = -Infinity;
    let y2 = -Infinity;
    for (const p of pts) {
      if (p.x < x1) x1 = p.x;
      if (p.y < y1) y1 = p.y;
      if (p.x > x2) x2 = p.x;
      if (p.y > y2) y2 = p.y;
    }
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }

  /** @internal Element of a node or link, for culling. */
  elementOf(kind: 'node' | 'link', id: string): SVGGElement | undefined {
    return kind === 'node' ? this.nodes.get(id)?.g : this.links.get(id)?.g;
  }

  private renderNodeData(id: string): void {
    if (this.isCulled?.(id)) {
      this.staleData.add(id);
      return;
    }
    const el = this.nodes.get(id);
    const n = this.diagram.store.nodes.get(id);
    if (!el || !n || el.node === n) return;
    const statusChanged = el.node.status !== n.status;
    el.node = n;
    this.setStatus(el.g, n.status);
    if (statusChanged) this.setAriaLabel(el.g, n, this.def(n));
    this.renderSymbol(el, n, this.def(n));
  }

  private renderSymbol(el: NodeEl, n: NodeModel, def: SymbolDef | undefined): void {
    let markup: string;
    if (!def) {
      const { width: w, height: h } = symbolSize(def, n);
      markup = `<rect class="pv-missing" width="${w}" height="${h}" fill="none" stroke="currentColor" stroke-dasharray="4 4"/>`;
    } else if (def.render) {
      markup = def.render({ data: n.data ?? {}, label: n.label, status: n.status });
    } else {
      markup = def.svg ?? '';
    }
    // Text inside the symbol stays upright and unmirrored however the node is turned.
    const orient = def?.uprightText === false ? '' : orientationKey(n);
    if (markup === el.markup && orient === (el.orient ?? '')) return;
    const hasText = markup.includes('<text');
    // Rewriting the markup also drops the counter-transforms of the previous orientation.
    if (markup !== el.markup || hasText) el.symbol.innerHTML = markup;
    el.markup = markup;
    el.orient = orient;
    if (orient && hasText) uprightTexts(el.symbol, n);
  }

  private renderPorts(el: NodeEl, n: NodeModel): void {
    const ports = nodePorts(this.def(n), n);
    el.portSig = portSignature(ports);
    for (const p of ports) {
      const c = this.svg('circle', { class: 'pv-port', cx: p.position.x, cy: p.position.y, r: 4 });
      c.dataset.portId = p.id;
      c.dataset.pvPortId = p.id;
      if (this.occupied.has(`${n.id}\u0000${p.id}`)) c.setAttribute('data-occupied', '');
      el.body.append(c);
    }
  }

  /** True when a node's ports or size differ from what was last rendered (data-driven per-node ports). */
  private geometryFromData(id: string): boolean {
    const el = this.nodes.get(id);
    const n = this.diagram.store.nodes.get(id);
    if (!el || !n || el.node === n) return false;
    const def = this.def(n);
    if (typeof def?.ports !== 'function' && typeof def?.size !== 'function') return false;
    return (
      portSignature(nodePorts(def, n)) !== el.portSig ||
      !sameSize(nodeSize(def, el.node), nodeSize(def, n))
    );
  }

  /** Port labels (FR-40), like node labels, sit outside the transformed body so they never rotate or mirror. */
  private renderPortLabels(el: NodeEl, n: NodeModel, def: SymbolDef | undefined): void {
    for (const t of el.g.querySelectorAll(':scope > .pv-port-label')) t.remove();
    const ports = nodePorts(def, n);
    if (!ports.some((p) => p.label)) return;
    const resolved = resolvePorts(n, def);
    ports.forEach((p, i) => {
      if (!p.label) return;
      const r = resolved[i]!;
      // 'inside': in the symbol, next to the port (step back against the outward direction).
      // 'outside': beyond the port. 'above'/'outside' also lift the text off the pipe line.
      const placement = p.labelPlacement ?? 'inside';
      const horizontal = r.direction === 'left' || r.direction === 'right';
      const out = placement === 'outside' ? 1 : -1;
      const d = PORT_LABEL_INSET * out;
      const lift = placement === 'inside' ? 0 : PORT_LABEL_LIFT;
      const at = {
        x:
          r.point.x +
          (r.direction === 'left' ? -d : r.direction === 'right' ? d : lift) +
          (p.labelOffset?.x ?? 0),
        y:
          r.point.y +
          (r.direction === 'top' ? -d : r.direction === 'bottom' ? d : -lift) +
          (p.labelOffset?.y ?? 0),
      };
      // Text runs away from the port: into the symbol when inside, away from it when outside.
      const towardsLeft = (r.direction === 'right') === out < 0;
      const t = this.svg('text', {
        class: 'pv-port-label',
        x: at.x,
        y: at.y,
        'text-anchor': horizontal ? (towardsLeft ? 'end' : 'start') : lift ? 'start' : 'middle',
        'dominant-baseline': horizontal && lift ? 'auto' : 'middle',
      });
      t.dataset.portId = p.id;
      t.textContent = p.label;
      el.g.append(t);
    });
  }

  /** Labels sit in diagram coordinates outside the transformed body, so they never rotate or mirror. */
  private renderLabel(el: NodeEl, n: NodeModel, def: SymbolDef | undefined): void {
    if (!n.label) {
      el.label?.remove();
      el.label = null;
      return;
    }
    if (!el.label) {
      el.label = this.svg('text', { class: 'pv-label' }) as SVGTextElement;
      el.g.append(el.label);
    }
    const at = nodeLabelPlacement(n, def)!;
    el.label.setAttribute('text-anchor', at.anchor);
    el.label.setAttribute('x', String(at.x));
    el.label.setAttribute('y', String(at.y));
    if (el.label.textContent !== n.label) el.label.textContent = n.label;
  }

  // ---- links ---------------------------------------------------------------

  /**
   * Where a link end meets its node. On a port with `alternates` that is the place facing the node at
   * the link's other end.
   */
  private endpoint(l: LinkModel, which: 'from' | 'to') {
    const end = l[which];
    const n = this.diagram.store.nodes.get(end.node)!;
    const def = this.def(n);
    const other = this.diagram.store.nodes.get(l[which === 'from' ? 'to' : 'from'].node);
    let p: ResolvedPort | undefined;
    if (other && other !== n && findPort(def, n, end.port)?.alternates) {
      const ob = nodeBounds(other, this.def(other));
      p = portPointToward(n, def, end.port, {
        x: ob.x + ob.width / 2,
        y: ob.y + ob.height / 2,
      });
    } else p = portPoint(n, def, end.port);
    if (p) return { point: p.point, direction: p.direction, nodeId: n.id };
    const b = nodeBounds(n, def);
    return {
      point: { x: b.x + b.width / 2, y: b.y + b.height / 2 },
      direction: 'right' as const,
      nodeId: n.id,
    };
  }

  /**
   * Attachments of link ends to other links, as currently in the model: which links hang on each host
   * link, and how many hosts deep each attached link is (hosts are routed first). An attachment to a
   * missing link, to the link itself or one that closes a loop is left out, and that end is drawn on
   * its port. Rebuilt lazily after link changes; empty maps when nothing is attached.
   */
  private attachIndex: { dependents: Map<string, string[]>; depth: Map<string, number> } | null =
    null;

  private attachments(): { dependents: Map<string, string[]>; depth: Map<string, number> } {
    if (this.attachIndex) return this.attachIndex;
    const links = this.diagram.store.links;
    const dependents = new Map<string, string[]>();
    const depth = new Map<string, number>();
    // Hosts that exist and don't lead back to the link itself, so what is left has no loops.
    const hostsOf = (l: LinkModel) =>
      attachHosts(l).filter((h) => links.has(h) && !attachCycle(links, l.id, h));
    const depthOf = (id: string): number => {
      const known = depth.get(id);
      if (known !== undefined) return known;
      let d = 0;
      for (const h of hostsOf(links.get(id)!)) d = Math.max(d, depthOf(h) + 1);
      if (d) depth.set(id, d);
      return d;
    };
    for (const l of links.values()) {
      if (!l.fromAttach && !l.toAttach) continue;
      depthOf(l.id);
      for (const h of hostsOf(l)) {
        const list = dependents.get(h);
        if (list) list.push(l.id);
        else dependents.set(h, [l.id]);
      }
      // A removed host is still looked up once, to send its dependents back to their ports.
      for (const h of attachHosts(l)) {
        if (!links.has(h)) dependents.set(h, [...(dependents.get(h) ?? []), l.id]);
      }
    }
    return (this.attachIndex = { dependents, depth });
  }

  /** The attachment of one end, when it is in effect (see `attachments`). */
  private attachOf(l: LinkModel, end: 'from' | 'to'): LinkAttach | undefined {
    const attach = end === 'from' ? l.fromAttach : l.toAttach;
    if (!attach || !this.attachments().depth.get(l.id)) return undefined;
    const links = this.diagram.store.links;
    return links.has(attach.link) && !attachCycle(links, l.id, attach.link) ? attach : undefined;
  }

  /** Where an attached end is drawn: the point on the host link's route, or null when it isn't attached. */
  private attachPoint(l: LinkModel, end: 'from' | 'to') {
    const attach = this.attachOf(l, end);
    const route = attach && this.routes.get(attach.link);
    return (route && pointAlong(route, attach.at)) || null;
  }

  // ---- branch points (NodeModel.branchPoints) ---------------------------------

  /** Ports with two or more auto-routed link ends drawn on them: port key -> link ids. */
  private fanIndex: Map<string, string[]> | null = null;
  /** Fans worked out since the last change, by port key (null: no branch point in effect). */
  private readonly fanCache = new Map<string, Fan | null>();
  /** Signature and links of each fan as last routed, to notice changes. */
  private readonly fanSeen = new Map<string, { sig: string; links: string[] }>();

  private fans(): Map<string, string[]> {
    if (this.fanIndex) return this.fanIndex;
    const all = new Map<string, string[]>();
    for (const l of this.diagram.store.links.values()) {
      if (l.routing === 'manual') continue;
      if (l.from.node === l.to.node && l.from.port === l.to.port) continue;
      for (const end of ['from', 'to'] as const) {
        if (this.attachOf(l, end)) continue;
        const k = `${l[end].node}\u0000${l[end].port}`;
        const list = all.get(k);
        if (list) list.push(l.id);
        else all.set(k, [l.id]);
      }
    }
    for (const [k, list] of all) if (list.length < 2) all.delete(k);
    return (this.fanIndex = all);
  }

  /**
   * The host-given branch point of a port, when it is in effect: the node has an entry for the port,
   * two or more auto-routed links are drawn on it, and the trunk from the port to the point doesn't run
   * through a node. Otherwise null, and the router decides where the links part.
   */
  private fan(end: LinkEnd): Fan | null {
    const key = `${end.node}\u0000${end.port}`;
    const cached = this.fanCache.get(key);
    if (cached !== undefined) return cached;
    let fan: Fan | null = null;
    const n = this.diagram.store.nodes.get(end.node);
    const off = n?.branchPoints?.[end.port];
    const links = off && this.fans().get(key);
    const port = links && portPoint(n!, this.def(n!), end.port);
    if (port) {
      const at = { x: Math.round(n!.position.x + off!.x), y: Math.round(n!.position.y + off!.y) };
      const trunk = trunkPath(port.point, port.direction, at, this.clearance);
      if (trunk.length > 1 && !pathCrosses(trunk, this.nodeRects.values()))
        fan = { key, at, trunk, links: links! };
    }
    this.fanCache.set(key, fan);
    return fan;
  }

  /** The fan a link end belongs to, if any. */
  private fanOf(l: LinkModel, end: 'from' | 'to'): Fan | null {
    if (l.routing === 'manual' || this.attachOf(l, end)) return null;
    const fan = this.fan(l[end]);
    return fan?.links.includes(l.id) ? fan : null;
  }

  private inFan(l: LinkModel): boolean {
    return !!(this.fanOf(l, 'from') || this.fanOf(l, 'to'));
  }

  /** The point a link's end is drawn at, before routing: its attach point, branch point or port. */
  private endPoint(l: LinkModel, end: 'from' | 'to'): Point {
    return this.attachPoint(l, end)?.point ?? this.fanOf(l, end)?.at ?? this.endpoint(l, end).point;
  }

  /** How each link of a fan leaves the branch point (see `branchDirections`). */
  private fanDirections(fan: Fan): Map<string, PortDirection> {
    if (fan.directions) return fan.directions;
    const [node, port] = fan.key.split('\u0000') as [string, string];
    const targets = new Map<string, Point>();
    for (const id of [...fan.links].sort()) {
      const l = this.diagram.store.links.get(id)!;
      const here = l.from.node === node && l.from.port === port ? 'from' : 'to';
      targets.set(id, this.endPoint(l, here === 'from' ? 'to' : 'from'));
    }
    return (fan.directions = branchDirections(fan.at, arrival(fan.trunk), targets));
  }

  /**
   * Compares every host-given branch point with what was last routed and returns the links to route
   * again: those of fans whose trunk or set of links changed, appeared or went away.
   */
  private fanChanges(): string[] {
    this.fanCache.clear();
    const out: string[] = [];
    const now = new Map<string, { sig: string; links: string[] }>();
    for (const n of this.diagram.store.nodes.values()) {
      if (!n.branchPoints) continue;
      for (const port of Object.keys(n.branchPoints)) {
        const fan = this.fan({ node: n.id, port });
        if (!fan) continue;
        const sig = `${fan.trunk.map((p) => `${p.x},${p.y}`).join(' ')}|${fan.links.join(' ')}`;
        now.set(fan.key, { sig, links: fan.links });
      }
    }
    for (const [k, was] of this.fanSeen) if (now.get(k)?.sig !== was.sig) out.push(...was.links);
    for (const [k, is] of now) if (this.fanSeen.get(k)?.sig !== is.sig) out.push(...is.links);
    this.fanSeen.clear();
    for (const [k, v] of now) this.fanSeen.set(k, v);
    return out;
  }

  /**
   * @internal Where the links on a port part: the host-given branch point when one is in effect
   * (`fixed`), else the point the routes last have in common. Undefined for a port with fewer than two
   * auto-routed links.
   */
  branchPoint(node: string, port: string): { point: Point; fixed: boolean } | undefined {
    this.fanCache.clear();
    const fan = this.fan({ node, port });
    if (fan) return { point: { ...fan.at }, fixed: true };
    const links = this.fans().get(`${node}\u0000${port}`);
    if (!links) return undefined;
    const paths: Point[][] = [];
    for (const id of links) {
      const l = this.diagram.store.links.get(id)!;
      const route = this.routes.get(id);
      if (!route) return undefined;
      paths.push(l.from.node === node && l.from.port === port ? route : [...route].reverse());
    }
    const point = partingPoint(paths);
    return point && { point, fixed: false };
  }

  /**
   * Both route endpoints of a link. An end attached to another link starts on that link's route and
   * leaves it at a right angle, towards the link's other end. An end in a fan with a host-given branch
   * point starts at that point: `lead` / `tail` are the shared trunk to add before / after the route.
   */
  private ends(l: LinkModel): {
    from: RouteEndpoint;
    to: RouteEndpoint;
    lead?: Point[];
    tail?: Point[];
  } {
    const a = this.attachPoint(l, 'from');
    const b = this.attachPoint(l, 'to');
    const fa = this.fanOf(l, 'from');
    const fb = this.fanOf(l, 'to');
    const part = (fan: Fan, end: 'from' | 'to'): RouteEndpoint => ({
      point: fan.at,
      direction: this.fanDirections(fan).get(l.id)!,
      nodeId: `${l.id}\u0000${end}`,
    });
    const from: RouteEndpoint | null = a ? null : fa ? part(fa, 'from') : this.endpoint(l, 'from');
    const to: RouteEndpoint | null = b ? null : fb ? part(fb, 'to') : this.endpoint(l, 'to');
    const leave = (
      own: NonNullable<typeof a>,
      other: Point,
      end: 'from' | 'to',
    ): RouteEndpoint => ({
      point: own.point,
      direction: own.horizontal
        ? other.y < own.point.y
          ? 'top'
          : 'bottom'
        : other.x < own.point.x
          ? 'left'
          : 'right',
      // No node of its own: the id only groups this end's bookkeeping in the router.
      nodeId: `${l.id}\u0000${end}`,
    });
    return {
      from: from ?? leave(a!, (to ?? b!).point, 'from'),
      to: to ?? leave(b!, (from ?? a!).point, 'to'),
      ...(fa ? { lead: fa.trunk } : {}),
      ...(fb ? { tail: [...fb.trunk].reverse() } : {}),
    };
  }

  /**
   * `ids` plus every link attached to one of them (directly or through other links) and every link
   * that shares a host-given branch point with one of them, in rounds: a link comes after the links
   * its ends sit on, so their new routes are known when it is routed.
   */
  private routeRounds(ids: string[]): string[][] {
    const { dependents, depth } = this.attachments();
    const store = this.diagram.store;
    const all = new Set(ids);
    const queue = [...ids];
    for (const id of queue) {
      const more = [...(dependents.get(id) ?? [])];
      const l = store.links.get(id);
      // Links of one fan choose their directions together.
      if (l)
        for (const end of ['from', 'to'] as const) more.push(...(this.fanOf(l, end)?.links ?? []));
      for (const d of more) {
        if (all.has(d) || !store.links.has(d)) continue;
        all.add(d);
        queue.push(d);
      }
    }
    if (!dependents.size) return [queue];
    const rounds: string[][] = [];
    for (const id of queue) (rounds[depth.get(id) ?? 0] ??= []).push(id);
    return rounds.filter(Boolean);
  }

  /**
   * Routes `ids` and the links attached to them, re-analyzes them (plus the `removed` links)
   * incrementally and redraws what changed.
   */
  private routeLinks(ids: string[], removed: string[] = []): void {
    const store = this.diagram.store;
    const routed: string[] = [];
    this.fanCache.clear();
    for (const round of this.routeRounds(ids)) {
      const requests: RouteRequest[] = [];
      const manual: string[] = [];
      const trunks = new Map<string, { lead?: Point[]; tail?: Point[] }>();
      for (const id of round) {
        this.pendingWorker.delete(id); // routed here: no longer waiting for the Worker
        routed.push(id);
        const l = store.links.get(id)!;
        const { from, to, lead, tail } = this.ends(l);
        if (l.routing === 'manual') {
          manual.push(id);
          this.routes.set(id, [from.point, ...(l.waypoints ?? []), to.point]);
        } else {
          requests.push({ linkId: id, from, to, waypoints: l.waypoints });
          if (lead || tail) trunks.set(id, { lead, tail });
        }
      }
      // A link that switched auto -> manual must not keep its stale auto route in the router's lanes.
      if (manual.length) this.router.removeRoutes(manual);
      for (const r of this.router.route(requests)) {
        const t = trunks.get(r.linkId);
        // The shared trunk joins the routed part at the branch point, which stays a vertex of the path.
        this.routes.set(
          r.linkId,
          t ? [...(t.lead ?? []).slice(0, -1), ...r.points, ...(t.tail ?? []).slice(1)] : r.points,
        );
      }
    }
    this.finishRoutes(routed, removed);
  }

  /** Line jumps, junction dots and redraws for links whose routes just changed. */
  private finishRoutes(ids: string[], removed: string[] = []): void {
    const store = this.diagram.store;
    const { crossings, junctions } = this.analyzer
      .update([
        ...removed.map((id) => [id, null] as const),
        ...ids.map((id) => [id, this.routes.get(id) ?? null] as const),
      ])
      .result();
    const prevCrossings = this.crossings;
    this.crossings = groupCrossings(crossings);
    const redraw = new Set(ids);
    for (const id of new Set([...prevCrossings.keys(), ...this.crossings.keys()])) {
      if (key(prevCrossings.get(id)) !== key(this.crossings.get(id))) redraw.add(id);
    }
    for (const id of redraw) {
      const l = store.links.get(id);
      if (l) this.drawLink(l);
    }
    this.drawJunctions(junctions);
    this.updateOccupied();
    this.placeLinkLabels();
  }

  private drawLink(l: LinkModel): void {
    let el = this.links.get(l.id);
    if (!el) {
      const g = this.svg('g', { class: 'pv-link' }) as SVGGElement;
      g.dataset.linkId = l.id;
      g.dataset.pvLinkId = l.id;
      const hit = this.svg('path', { class: 'pv-link-hit' }) as SVGPathElement;
      const line = this.svg('path', { class: 'pv-link-line' }) as SVGPathElement;
      const arrows = this.svg('path', { class: 'pv-link-arrows' }) as SVGPathElement;
      g.append(hit, line, arrows);
      this.view.layers.links.append(g);
      el = { g, hit, line, arrows, flow: null, d: '' };
      this.links.set(l.id, el);
    }
    el.g.dataset.kind = l.kind;
    el.g.toggleAttribute('data-locked', !!l.locked);
    el.g.toggleAttribute('data-attached', !!this.attachments().depth.get(l.id));
    this.setStatus(el.g, l.status);
    const points = this.routes.get(l.id) ?? [];
    const d = linkPath(points, this.crossings.get(l.id), this.jumpRadius());
    if (d !== el.d) {
      el.d = d;
      el.hit.setAttribute('d', d);
      el.line.setAttribute('d', d);
      el.flow?.setAttribute('d', d);
    }
    const showArrows = l.arrows ?? l.kind === 'process';
    // The marks path carries flow arrows and, for pneumatic links, the paired tick marks.
    let marks = showArrows ? arrowsPath(points, this.cssNumber('--pv-arrow-size', 10)) : '';
    if (l.kind === 'pneumatic') marks += ticksPath(points, this.cssNumber('--pv-tick-spacing', 40));
    el.arrows.setAttribute('d', marks);
    const flowing = Boolean(l.data?.flowing);
    if (flowing && !el.flow) {
      el.flow = this.svg('path', { class: 'pv-link-flow', d }) as SVGPathElement;
      el.line.after(el.flow);
    } else if (!flowing && el.flow) {
      el.flow.remove();
      el.flow = null;
    }
    el.g.toggleAttribute('data-flowing', flowing);
    this.drawLinkLabel(el, l, points);
  }

  /**
   * Link label: SVG text with a background halo. Its place along the route comes from the label
   * layout (`placeLinkLabels`), which keeps it off nodes and other labels.
   */
  private drawLinkLabel(el: LinkEl, l: LinkModel, points: Point[]): void {
    if (!l.label) {
      el.label?.remove();
      el.label = undefined;
      el.g.removeAttribute('aria-label');
      this.linkLabels.set(l.id, null);
      return;
    }
    if (!el.label) {
      // Hidden until the layout places it.
      el.label = this.svg('text', {
        class: 'pv-link-label',
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        visibility: 'hidden',
      }) as SVGTextElement;
      el.g.append(el.label);
    }
    if (el.label.textContent !== l.label) el.label.textContent = l.label;
    // Estimated box (no layout read): wide enough for the halo around ~7 px glyphs.
    const size = { width: l.label.length * 7 + 12, height: 20 };
    this.linkLabels.set(l.id, { route: points, size, position: l.labelPosition });
    const store = this.diagram.store;
    const name = (id: string) => {
      const n = store.nodes.get(id);
      return n?.label || id;
    };
    el.g.setAttribute('aria-label', `${l.label}, ${name(l.from.node)} to ${name(l.to.node)}`);
  }

  /** Records a node's bounds for the label layout: labels near the old and the new rect are re-placed. */
  private setNodeRect(id: string, rect: Rect | null): void {
    const prev = this.nodeRects.get(id);
    if (prev) this.linkLabels.touch(prev);
    if (rect) {
      this.linkLabels.touch(rect);
      this.nodeRects.set(id, rect);
    } else {
      this.nodeRects.delete(id);
    }
  }

  /** Moves the link labels whose place changed. A no-op when no label, route or node changed. */
  private placeLinkLabels(): void {
    const moved = this.linkLabels.update((region) => {
      const hit: Rect[] = [];
      for (const r of this.nodeRects.values()) {
        if (
          r.x < region.x + region.width &&
          region.x < r.x + r.width &&
          r.y < region.y + region.height &&
          region.y < r.y + r.height
        ) {
          hit.push(r);
        }
      }
      return hit;
    });
    for (const id of moved) {
      const label = this.links.get(id)?.label;
      if (!label) continue;
      const at = this.linkLabels.point(id);
      if (at) {
        label.setAttribute('x', String(at.x));
        label.setAttribute('y', String(at.y));
        label.removeAttribute('visibility');
      } else {
        label.setAttribute('visibility', 'hidden');
      }
    }
  }

  private drawJunctions(junctions: Junction[]): void {
    const r = this.cssNumber('--pv-junction-radius', 4.8);
    const shown =
      this.diagram.options.mergeJunctions === false
        ? junctions.filter((j) => !this.isMerge(j))
        : junctions;
    this.junctionLayer.replaceChildren(
      ...shown.map((j) =>
        this.svg('circle', { class: 'pv-junction', cx: j.point.x, cy: j.point.y, r }),
      ),
    );
  }

  /** Whether every link at the junction ends on one port, or every one starts from one port. */
  private isMerge(j: Junction): boolean {
    const links = this.diagram.store.links;
    const { depth } = this.attachments();
    let to: string | null | undefined;
    let from: string | null | undefined;
    for (const id of j.linkIds) {
      const l = links.get(id);
      if (!l) return false;
      // An end drawn on another link is a real branch, whatever ports the links share.
      if (depth.get(id) && attachHosts(l).some((h) => j.linkIds.includes(h))) return false;
      const t = `${l.to.node}\u0000${l.to.port}`;
      const f = `${l.from.node}\u0000${l.from.port}`;
      to = to === undefined || to === t ? t : null;
      from = from === undefined || from === f ? f : null;
      if (to === null && from === null) return false;
    }
    return true;
  }

  /** Sets data-occupied on ports that have links, touching only the ports whose state changed. */
  private updateOccupied(): void {
    const next = new Set<string>();
    const { depth } = this.attachments();
    for (const l of this.diagram.store.links.values()) {
      // An end drawn on another link doesn't land on its port.
      const attached = depth.get(l.id);
      if (!attached || !this.attachOf(l, 'from')) next.add(`${l.from.node}\u0000${l.from.port}`);
      if (!attached || !this.attachOf(l, 'to')) next.add(`${l.to.node}\u0000${l.to.port}`);
    }
    const set = (key: string, on: boolean) => {
      const [node, port] = key.split('\u0000') as [string, string];
      const el = this.nodes.get(node);
      if (!el) return;
      for (const c of el.body.querySelectorAll('.pv-port')) {
        if ((c as SVGElement).dataset.portId === port) c.toggleAttribute('data-occupied', on);
      }
    };
    for (const k of this.occupied) if (!next.has(k)) set(k, false);
    for (const k of next) if (!this.occupied.has(k)) set(k, true);
    this.occupied = next;
  }

  // ---- selection -----------------------------------------------------------

  private renderSelection(): void {
    this.selectionDirty = false;
    const next = new Set(this.diagram.getSelection().map(refKey));
    for (const k of this.selected) {
      if (next.has(k)) continue;
      const el = this.elFor(k);
      el?.classList.remove('pv-selected');
      el?.querySelector(':scope > .pv-selection-box')?.remove();
    }
    for (const k of next) {
      const el = this.elFor(k);
      el?.classList.add('pv-selected');
      const [kind, id] = k.split('\u0000');
      if (kind === 'node') this.placeSelectionBox(id!);
    }
    this.selected = next;
  }

  /** Rounded box behind a selected node's symbol (Figma 1:52), at the rotated bounds plus padding. */
  private placeSelectionBox(id: string): void {
    const el = this.nodes.get(id);
    if (!el) return;
    let box = el.g.querySelector<SVGRectElement>(':scope > .pv-selection-box');
    if (!box) {
      box = this.svg('rect', { class: 'pv-selection-box' }) as SVGRectElement;
      el.g.prepend(box);
    }
    const b = nodeBounds(el.node, this.def(el.node));
    const pad = SELECTION_PAD;
    box.setAttribute('x', String(b.x - pad));
    box.setAttribute('y', String(b.y - pad));
    box.setAttribute('width', String(b.width + 2 * pad));
    box.setAttribute('height', String(b.height + 2 * pad));
  }

  private elFor(k: string): Element | undefined {
    const [kind, id] = k.split('\u0000') as [ItemRef['kind'], string];
    return kind === 'node'
      ? this.nodes.get(id)?.g
      : kind === 'link'
        ? this.links.get(id)?.g
        : undefined;
  }

  // ---- helpers -------------------------------------------------------------

  private cssCache = new Map<string, number>();

  /** Reads a numeric --pv-* token once. Geometry (hop radius, arrow size) can't use var() directly. */
  private cssNumber(name: string, fallback: number): number {
    let v = this.cssCache.get(name);
    if (v === undefined) {
      const win = this.view.root.ownerDocument.defaultView;
      const raw = win?.getComputedStyle(this.view.root).getPropertyValue(name);
      v = raw ? parseFloat(raw) : NaN;
      if (!Number.isFinite(v)) v = fallback;
      this.cssCache.set(name, v);
    }
    return v;
  }

  private jumpRadius(): number {
    return this.cssNumber('--pv-jump-radius', 8);
  }

  private setStatus(el: Element, status: string | undefined): void {
    if (status) {
      if (el.getAttribute('data-status') !== status) el.setAttribute('data-status', status);
    } else if (el.hasAttribute('data-status')) el.removeAttribute('data-status');
  }

  private svg(tag: string, attrs: Record<string, string | number> = {}): SVGElement {
    const el = this.view.root.ownerDocument.createElementNS(SVG_NS, tag) as SVGElement;
    for (const k in attrs) el.setAttribute(k, String(attrs[k]));
    return el;
  }

  /** @internal Bounding box of every routed link path, or undefined when nothing is routed. */
  routeBounds(): Rect | undefined {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const pts of this.routes.values())
      for (const p of pts) {
        if (p.x < x0) x0 = p.x;
        if (p.x > x1) x1 = p.x;
        if (p.y < y0) y0 = p.y;
        if (p.y > y1) y1 = p.y;
      }
    return x0 <= x1 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : undefined;
  }

  /** Rendered polyline of a link in diagram coordinates, port points included. Undefined until routed. */
  getLinkPath(id: string): Point[] | undefined {
    return this.routes.get(id)?.map((p) => ({ ...p }));
  }

  /** Re-reads CSS tokens (after a theme change) and redraws all links. */
  refreshTokens(): void {
    this.cssCache.clear();
    this.markFull();
  }

  private destroyed = false;

  destroy(): void {
    this.destroyed = true;
    for (const u of this.unsubscribe) u();
    this.frame.cancel();
    this.worker?.terminate();
    this.junctionLayer.remove();
  }
}

const refKey = (r: ItemRef) => `${r.kind}\u0000${r.id}`;
const key = (pts: Point[] | undefined) => (pts ?? []).map((p) => `${p.x},${p.y}`).join(';');
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function groupCrossings(crossings: Crossing[]): Map<string, Point[]> {
  const m = new Map<string, Point[]>();
  for (const c of crossings) {
    let list = m.get(c.linkId);
    if (!list) m.set(c.linkId, (list = []));
    list.push(c.point);
  }
  return m;
}

const portSignature = (ports: PortDef[]) =>
  ports
    .map(
      (p) =>
        `${p.id}@${p.position.x},${p.position.y}:${p.direction}:${p.label ?? ''}` +
        (p.alternates ?? []).map((a) => `/${a.position.x},${a.position.y}:${a.direction}`).join(''),
    )
    .join('|');
const sameSize = (a: { width: number; height: number }, b: { width: number; height: number }) =>
  a.width === b.width && a.height === b.height;
const PORT_LABEL_INSET = 8;
/** How far 'above' / 'outside' port labels sit off the pipe line. */
const PORT_LABEL_LIFT = 4;

/**
 * True when a route's inner segments come closer than `clearance` to `r`, which the router never
 * produces. The first and last segments are port stubs, which may sit inside their own node's clearance.
 */
function crossesInterior(pts: Point[] | undefined, r: Rect, clearance: number): boolean {
  if (!pts) return true;
  const l = r.x - clearance;
  const t = r.y - clearance;
  const rt = r.x + r.width + clearance;
  const b = r.y + r.height + clearance;
  for (let k = 1; k + 2 < pts.length; k++) {
    const p = pts[k]!;
    const q = pts[k + 1]!;
    if (
      Math.max(p.x, q.x) > l &&
      Math.min(p.x, q.x) < rt &&
      Math.max(p.y, q.y) > t &&
      Math.min(p.y, q.y) < b
    ) {
      return true;
    }
  }
  return false;
}
