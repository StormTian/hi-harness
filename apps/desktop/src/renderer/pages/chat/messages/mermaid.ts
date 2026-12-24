import { register, render } from 'pele/core';
import flowchart from 'pele/diagrams/flowchart';
import sequence from 'pele/diagrams/sequence';

register(flowchart, sequence);

export function renderDiagram(source: string) {
  const { svg, width, height } = render(source, {
    images: false,
    links: false,
    limit: 16_384,
    maxEdges: 200,
    outputLimit: 512_000,
  });
  if (width > 16_384 || height > 16_384 || width * height > 16_000_000)
    throw new Error('Diagram too large');
  // Keep diagram markup in an image document, outside the desktop DOM.
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}
