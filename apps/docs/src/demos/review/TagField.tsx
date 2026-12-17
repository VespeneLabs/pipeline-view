import type { Diagram, DiagramModel } from '@pipeline-view/core';
import { useSelection } from '@pipeline-view/react';
import { useState } from 'react';
import { tagOf } from '../tags';

/** Edits the tag of the selected item, so the problems it causes can be fixed on the page. */
export function TagField({ diagram, model }: { diagram: Diagram | null; model: DiagramModel }) {
  const selection = useSelection(diagram);
  const ref = selection.length === 1 ? selection[0]! : null;
  const node = ref?.kind === 'node' ? model.nodes.find((n) => n.id === ref.id) : undefined;
  const link = ref?.kind === 'link' ? model.links.find((l) => l.id === ref.id) : undefined;
  if (!diagram || (!node && !link)) return <p>Select one item to change its tag.</p>;

  const commit = (tag: string) =>
    diagram.update((tx) => {
      if (link) tx.updateLink(link.id, { label: tag || undefined });
      else if (node!.label || node!.data?.letters === undefined)
        tx.updateNode(node!.id, { label: tag || undefined });
      else {
        // An instrument bubble draws its tag from its data.
        const [, letters, loop] = /^([a-z]*)[\s_-]*(.*)$/i.exec(tag)!;
        tx.updateNode(node!.id, { data: { ...node!.data, letters: letters!.toUpperCase(), loop } });
      }
    });
  const value = node ? tagOf(node) : (link!.label ?? '');
  return <Field key={`${ref!.kind}:${ref!.id}:${value}`} value={value} onCommit={commit} />;
}

/** Writes on Enter or when it loses the focus, so one edit is one undo step. */
function Field({ value, onCommit }: { value: string; onCommit(tag: string): void }) {
  const [draft, setDraft] = useState(value);
  return (
    <label className="demo-field">
      Tag
      <input
        type="text"
        value={draft}
        spellCheck={false}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => draft.trim() !== value && onCommit(draft.trim())}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
    </label>
  );
}
