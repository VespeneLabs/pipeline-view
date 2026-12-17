/**
 * Example tag checks (PRD FR-57): duplicate tags, ISA-5.1 letters, control loops with one member, and
 * line numbers with two sizes. They're host rules, kept out of the library on purpose. Copy and adapt
 * them, because every plant has a tagging standard of its own.
 */
import type { DiagramModel, Issue, LinkModel, NodeModel } from '@pipeline-view/core';
import { describeInstrumentLetters } from '@pipeline-view/symbols';
import { tagOf } from '../tags';

export type Report = (kind: 'node' | 'link', id: string, issue: Issue) => void;

/** "FCV-101A" → FCV, 101. Undefined for a tag of another form. */
function parseTag(tag: string): { letters: string; number: string } | undefined {
  const m = /^([A-Z]+)[\s_-]*(\d+)[A-Z]*$/.exec(tag.toUpperCase());
  return m ? { letters: m[1]!, number: m[2]! } : undefined;
}

/** `6"-PW-1001-A1A` → 6", PW-1001. Also reads sizes such as `1 1/2"` and `DN150`. */
export function parseLine(label: string): { size: string; line: string } | undefined {
  const m =
    /^(DN\s*\d+|\d+(?:[ -]\d+\/\d+|\/\d+|\.\d+)?\s*(?:["″]|MM|IN)?)\s*-\s*([A-Z]+)-?(\d+)(?:-.*)?$/.exec(
      label.trim().toUpperCase(),
    );
  if (!m) return undefined;
  // Only the space inside "1 1/2" means something.
  return {
    size: m[1]!.replace('″', '"').replace(/(?<!\d)\s+|\s+(?!\d)/g, ''),
    line: `${m[2]}-${m[3]}`,
  };
}

/** An instrument bubble. A symbol that draws letters of its own, without any in its data, isn't checked. */
const isBubble = (n: NodeModel) => typeof n.data?.letters === 'string' && n.data.letters !== '';
const isControlValve = (n: NodeModel) => /control-valve$/.test(n.type);
const isReducer = (n: NodeModel | undefined) => !!n && /reducer$/.test(n.type);

function group<T>(items: T[], keyOf: (item: T) => string | undefined): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === undefined) continue;
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  return out;
}

/** "PT 101", "pt-101" and "PT101" are the same tag. Text without a number is a name, not a tag. */
const sameTag = (n: NodeModel) => {
  const tag = tagOf(n).toUpperCase();
  return /\d/.test(tag) ? tag.replace(/[\s_-]+/g, '-').replace(/([A-Z])(?=\d)/g, '$1-') : undefined;
};

function duplicateTags(model: DiagramModel, report: Report): void {
  for (const nodes of group(model.nodes, sameTag).values()) {
    if (nodes.length < 2) continue;
    for (const n of nodes)
      report('node', n.id, {
        severity: 'error',
        message: `The tag ${tagOf(n)} is used ${nodes.length} times.`,
        code: 'duplicate-tag',
      });
  }
}

function instrumentTags(model: DiagramModel, report: Report): void {
  const tags = model.nodes
    .filter((n) => isBubble(n) || isControlValve(n))
    .flatMap((node) => {
      const parsed = parseTag(tagOf(node));
      const letters = parsed?.letters ?? (isBubble(node) ? String(node.data!.letters) : undefined);
      if (!letters) return [];
      const { warnings } = describeInstrumentLetters(letters);
      for (const message of warnings)
        report('node', node.id, { severity: 'warning', message, code: 'isa-letters' });
      // ISA-5.1 loop identity: the measured variable and the number, for example P-101.
      const loop = parsed && `${letters[0]}-${parsed.number}`;
      return [{ node, letters, loop, regular: !warnings.length }];
    });
  for (const [loop, members] of group(tags, (t) => t.loop)) {
    const [only, ...others] = members;
    // A lone gauge or indicator is normal, and so is a self-acting valve. A transmitter or a
    // controller needs something at the other end of its signal.
    if (others.length || !only!.regular || !isBubble(only!.node)) continue;
    if (!/[TC]/.test(only!.letters.slice(1))) continue;
    report('node', only!.node.id, {
      severity: 'info',
      message: `${tagOf(only!.node)} is the only instrument in loop ${loop}.`,
      code: 'lone-loop',
    });
  }
}

/** A line may change size only at a reducer. Lines without a size and number in their label are skipped. */
function lineSizes(model: DiagramModel, report: Report): void {
  const nodes = new Map(model.nodes.map((n) => [n.id, n]));
  const lines = model.links.flatMap((link: LinkModel) => {
    const parsed = parseLine(link.label ?? '');
    return parsed ? [{ link, ...parsed }] : [];
  });
  for (const [line, parts] of group(lines, (l) => l.line)) {
    // Sizes that meet at a reducer belong together. What's left apart is a size without a reason.
    let sets = [...new Set(parts.map((p) => p.size))].map((s) => new Set([s]));
    const atReducer = group(
      parts.flatMap(({ link, size }) =>
        [link.from.node, link.to.node]
          .filter((id) => isReducer(nodes.get(id)))
          .map((id) => ({ id, size })),
      ),
      (x) => x.id,
    );
    for (const met of atReducer.values()) {
      const touched = sets.filter((s) => met.some((m) => s.has(m.size)));
      sets = [...sets.filter((s) => !touched.includes(s)), new Set(touched.flatMap((s) => [...s]))];
    }
    if (sets.length < 2) continue;
    const sizes = [...new Set(parts.map((p) => p.size))];
    for (const { link, size } of parts)
      report('link', link.id, {
        severity: 'warning',
        message: `Line ${line} is ${size} here and ${sizes.filter((s) => s !== size).join(', ')} elsewhere, with no reducer between.`,
        code: 'line-size',
      });
  }
}

export function checkTags(model: DiagramModel, report: Report): void {
  duplicateTags(model, report);
  instrumentTags(model, report);
  lineSizes(model, report);
}
