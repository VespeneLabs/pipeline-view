import type { Diagram, DiagramModel } from '@pipeline-view/core';
import { cleanup, render } from '@testing-library/react';
import { StrictMode, createRef } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { Minimap } from './Minimap';
import { PipelineView } from './PipelineView';

const model: DiagramModel = {
  version: 2,
  nodes: [{ id: 'a', type: 'x/box', position: { x: 0, y: 0 } }],
  links: [],
};

afterEach(cleanup);

describe('<Minimap>', () => {
  it('renders once inside the diagram root, and goes away with the component', () => {
    const ui = (show: boolean) => (
      <StrictMode>
        <PipelineView model={model}>
          {show && <Minimap ariaLabel="Overview" className="mine small" />}
        </PipelineView>
      </StrictMode>
    );
    const { container, getByRole, rerender } = render(ui(true));
    const map = getByRole('group', { name: 'Overview' });
    expect(map.parentElement).toBe(container.querySelector('.pv-root'));
    expect(map.getAttribute('class')).toBe('pv-minimap mine small');
    rerender(ui(false));
    expect(container.querySelector('.pv-minimap')).toBeNull();
  });

  it('renders in place with inDiagram={false}, also outside <PipelineView>', () => {
    const ref = createRef<Diagram>();
    const ui = (diagram: Diagram | null) => (
      <>
        <PipelineView ref={ref} model={model} />
        <aside>
          <Minimap diagram={diagram} inDiagram={false} />
        </aside>
      </>
    );
    const { container, rerender } = render(ui(null));
    expect(container.querySelector('.pv-minimap')).toBeNull();
    rerender(ui(ref.current));
    expect(container.querySelectorAll('.pv-minimap')).toHaveLength(1);
    expect(container.querySelector('aside .pv-minimap')).not.toBeNull();
  });

  it('renders on the server without a diagram', () => {
    expect(renderToString(<Minimap />)).toBe('');
    expect(renderToString(<Minimap inDiagram={false} />)).toBe('<div></div>');
  });
});
