import type { DiagramModel, ItemRef, LinkModel, SymbolDef } from '@pipeline-view/core';
import { bubbleTag, tagOf } from '../tags';

/** Filter values. A symbol category is used as it is, so these two can't be category names. */
export const ALL = '';
export const LINES = '\u0000lines';

/** One row of the tag register: a node or a line of the document. */
export interface RegisterRow {
  ref: ItemRef & { kind: 'node' | 'link' };
  /** Empty when the item has no tag. */
  tag: string;
  /** The symbol's name, or the kind of line. */
  type: string;
  /** What the type filter compares: the symbol's category, or LINES. */
  group: string;
  /** Lines only: the tags (or ids) of the two ends. */
  from?: string;
  to?: string;
  /** Lower-case text that the search looks in. */
  text: string;
}

const byTag = (a: RegisterRow, b: RegisterRow) =>
  // Untagged items go last: they're the ones to look at when the list is checked.
  Number(!a.tag) - Number(!b.tag) ||
  (a.tag || a.ref.id).localeCompare(b.tag || b.ref.id, undefined, { numeric: true });

/** Every node, then every line, each sorted by tag ("V-2" before "V-10"). */
export function registerRows(
  model: DiagramModel,
  symbolOf: (type: string) => SymbolDef | undefined,
): RegisterRow[] {
  const names = new Map(model.nodes.map((n) => [n.id, tagOf(n) || n.id]));
  const row = (r: Omit<RegisterRow, 'text'>, ...more: string[]): RegisterRow => ({
    ...r,
    text: [r.tag, r.ref.id, r.type, r.from, r.to, ...more].join(' ').toLowerCase(),
  });
  const nodes = model.nodes.map((n) => {
    const def = symbolOf(n.type);
    return row(
      {
        ref: { kind: 'node', id: n.id },
        tag: tagOf(n),
        type: def?.name ?? n.type,
        group: def?.category ?? 'Other',
      },
      bubbleTag(n.data),
    );
  });
  const links = model.links.map((l: LinkModel) =>
    row({
      ref: { kind: 'link', id: l.id },
      tag: l.label?.trim() ?? '',
      type: `${l.kind[0]?.toUpperCase() ?? ''}${l.kind.slice(1)} line`,
      group: LINES,
      from: names.get(l.from.node) ?? l.from.node,
      to: names.get(l.to.node) ?? l.to.node,
    }),
  );
  return [...nodes.sort(byTag), ...links.sort(byTag)];
}

/** Rows of one group (or ALL) that contain every word of the query. */
export function filterRows(rows: RegisterRow[], query: string, group: string): RegisterRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(
    (r) => (group === ALL || r.group === group) && words.every((w) => r.text.includes(w)),
  );
}

const csvField = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function toCsv(rows: RegisterRow[]): string {
  const lines = rows.map((r) => [r.tag, r.type, r.from ?? '', r.to ?? '', r.ref.kind, r.ref.id]);
  return [['Tag', 'Type', 'From', 'To', 'Kind', 'Id'], ...lines]
    .map((l) => l.map(csvField).join(','))
    .join('\r\n');
}
