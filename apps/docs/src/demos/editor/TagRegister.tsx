import { useDiagram, useDiagramEvent, useSelection } from '@pipeline-view/react';
import { useEffect, useRef, useState } from 'react';
import { ALL, LINES, filterRows, registerRows, toCsv, type RegisterRow } from './register';

/** Starts a download of `text`. The byte order mark makes Excel read the file as UTF-8. */
function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob(['\ufeff', text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * Every node and line of the document with its tag and type (PRD FR-56). It's built from the public API
 * only: toJSON() and modelChange for the list, setSelection and zoomToItem for a click on a row.
 */
export function TagRegister({ open }: { open: boolean }) {
  const d = useDiagram();
  const selection = useSelection();
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState(ALL);
  const [, bump] = useState(0);
  useDiagramEvent('modelChange', () => bump((n) => n + 1));
  const list = useRef<HTMLUListElement>(null);

  // A toJSON() per render is cheap at this size, as in the inspector.
  const rows = d ? registerRows(d.toJSON(), (type) => d.symbols.get(type)) : [];
  const shown = filterRows(rows, query, group);
  // The chosen group stays in the list after its last item is deleted.
  const groups = [...new Set([...rows.map((r) => r.group), ...(group === ALL ? [] : [group])])];
  const categories = groups.filter((g) => g !== LINES).sort();
  const count = (g: string) => rows.filter((r) => r.group === g).length;
  const selected = new Set(selection.map((s) => `${s.kind}:${s.id}`));

  // Bring the row of an item that was selected in the diagram into view. Only the list scrolls:
  // scrollIntoView() would also scroll the page away from the canvas.
  useEffect(() => {
    const ul = list.current;
    const row = ul?.querySelector('[aria-current="true"]');
    if (!open || !ul || !row) return;
    const box = ul.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    if (r.top < box.top) ul.scrollTop -= box.top - r.top;
    else if (r.bottom > box.bottom) ul.scrollTop += r.bottom - box.bottom;
  }, [selection, open]);

  const show = (r: RegisterRow) => {
    d?.setSelection([r.ref]);
    d?.zoomToItem(r.ref, { animate: true });
  };

  return (
    <div className="editor-register" data-testid="tag-register">
      <input
        type="search"
        aria-label="Search tags"
        placeholder="Search tags…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <select aria-label="Type" value={group} onChange={(e) => setGroup(e.target.value)}>
        <option value={ALL}>All types ({rows.length})</option>
        {categories.map((c) => (
          <option key={c} value={c}>
            {c} ({count(c)})
          </option>
        ))}
        {groups.includes(LINES) && <option value={LINES}>Lines ({count(LINES)})</option>}
      </select>
      <div className="editor-register-bar">
        <span role="status">
          {shown.length} of {rows.length}
        </span>
        <button
          type="button"
          disabled={!shown.length}
          onClick={() => download('tag-register.csv', toCsv(shown))}
        >
          Export CSV
        </button>
      </div>
      {shown.length ? (
        <ul ref={list} aria-label="Tags">
          {shown.map((r) => (
            <li key={`${r.ref.kind}:${r.ref.id}`}>
              <button
                type="button"
                aria-current={selected.has(`${r.ref.kind}:${r.ref.id}`)}
                data-testid={`tag-${r.ref.id}`}
                onClick={() => show(r)}
              >
                {r.tag ? <b>{r.tag}</b> : <i>No tag ({r.ref.id})</i>}
                <small>
                  {r.type}
                  {r.from && ` · ${r.from} → ${r.to}`}
                </small>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="editor-note">{rows.length ? 'No tag matches.' : 'The diagram is empty.'}</p>
      )}
    </div>
  );
}
