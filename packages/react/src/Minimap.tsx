import { Minimap as CoreMinimap, type Diagram } from '@pipeline-view/core';
import { useEffect, useRef } from 'react';
import { useDiagram } from './PipelineView';

export interface MinimapProps {
  /** Defaults to the nearest <PipelineView>'s diagram. */
  diagram?: Diagram | null;
  /** Accessible name. Default "Minimap". */
  ariaLabel?: string;
  /** Render inside the diagram's corner (default) instead of in place. */
  inDiagram?: boolean;
  className?: string;
}

/**
 * Overview of the whole diagram (FR-46): drag the rectangle to pan, click to jump, scroll to zoom, or
 * focus it and use the arrow keys. Styled by `.pv-minimap` and the `--pv-minimap-*` tokens.
 */
export function Minimap({ diagram, ariaLabel, inDiagram = true, className }: MinimapProps) {
  const ctx = useDiagram();
  const d = diagram ?? ctx;
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = inDiagram ? d?.view?.root : place.current;
    if (!d || !host) return;
    const map = new CoreMinimap(d, host, { ariaLabel });
    if (className) map.element.classList.add(...className.split(/\s+/).filter(Boolean));
    return () => map.destroy();
  }, [d, ariaLabel, inDiagram, className]);
  return inDiagram ? null : <div ref={place} />;
}
