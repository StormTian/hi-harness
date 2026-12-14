import type { MemoryGraphResult } from '@hi-harness/contracts';
import { forceCollide, forceSimulation } from 'd3-force';

export interface GraphPoint {
  x: number;
  y: number;
}

export const graphCenter = { x: 500, y: 320 };
export const graphZoomLimits = { min: 0.4, max: 3 };
export type GraphView = GraphPoint & { scale: number };

function bounds(points: readonly GraphPoint[]) {
  const xs = points.map(({ x }) => x);
  const ys = points.map(({ y }) => y);
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    top: Math.min(...ys),
    bottom: Math.max(...ys),
  };
}

export function fitGraphView(points: readonly GraphPoint[], maxScale = 1): GraphView {
  if (!points.length) return { x: 0, y: 0, scale: 1 };
  const { left, right, top, bottom } = bounds(points);
  const scale = Math.max(
    graphZoomLimits.min,
    Math.min(maxScale, 820 / Math.max(1, right - left), 460 / Math.max(1, bottom - top)),
  );
  return {
    x: (graphCenter.x - (left + right) / 2) * scale,
    y: (graphCenter.y - (top + bottom) / 2) * scale,
    scale,
  };
}

export function zoomGraphView(view: GraphView, factor: number, anchor = graphCenter): GraphView {
  const scale = Math.max(graphZoomLimits.min, Math.min(graphZoomLimits.max, view.scale * factor));
  if (scale === view.scale) return view;
  const ratio = scale / view.scale;
  return {
    x: view.x * ratio + (anchor.x - graphCenter.x) * (1 - ratio),
    y: view.y * ratio + (anchor.y - graphCenter.y) * (1 - ratio),
    scale,
  };
}

type LabelBox = { left: number; top: number; right: number; bottom: number };
type GraphLabel = GraphPoint & { anchor: 'middle' | 'start' | 'end' };

const overlaps = (a: LabelBox, b: LabelBox) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** With the focused labels first, place each label in the first unobstructed direction. */
export function placeGraphLabels(
  nodes: readonly { id: string; text: string; radius?: number }[],
  points: Readonly<Record<string, GraphPoint>>,
  fallbackRadius = 17,
  compact = false,
): Map<string, GraphLabel> {
  const labels = new Map<string, GraphLabel>();
  const margin = fallbackRadius + 5;
  const occupied = nodes.map(({ id }) => {
    const { x, y } = points[id]!;
    return { left: x - margin, right: x + margin, top: y - margin, bottom: y + margin };
  });
  for (const { id, text, radius } of nodes) {
    const { x, y } = points[id]!;
    // A larger node pushes its own label further out.
    const nodeRadius = Math.max(radius ?? 0, fallbackRadius);
    // Keep the estimate conservative for CJK characters and the label's background stroke.
    const width = [...text].reduce(
      (sum, char) => sum + (char.charCodeAt(0) > 0x2ff ? (compact ? 12 : 14) : 8),
      8,
    );
    const vertical = [
      { x: 0, y: nodeRadius + 22, anchor: 'middle' },
      { x: 0, y: -nodeRadius - 12, anchor: 'middle' },
    ] as const;
    const horizontal = [
      { x: nodeRadius + 12, y: 5, anchor: 'start' },
      { x: -nodeRadius - 12, y: 5, anchor: 'end' },
    ] as const;
    for (const label of compact ? [...vertical, ...horizontal] : [...horizontal, ...vertical]) {
      const left =
        x + label.x - (label.anchor === 'middle' ? width / 2 : label.anchor === 'end' ? width : 0);
      const box = { left, right: left + width, top: y + label.y - 14, bottom: y + label.y + 5 };
      if (occupied.some((other) => overlaps(box, other))) continue;
      occupied.push(box);
      labels.set(id, label);
      break;
    }
  }
  return labels;
}

function closestNodeDistance(points: readonly GraphPoint[]) {
  let distance = Infinity;
  for (let i = 0; i < points.length; i++)
    for (let j = i + 1; j < points.length; j++)
      distance = Math.min(
        distance,
        Math.hypot(points[i]!.x - points[j]!.x, points[i]!.y - points[j]!.y),
      );
  return distance;
}

function separateNodes(points: GraphPoint[]) {
  // Keep the gap larger than two of the largest rendered node bodies and their strokes.
  const gap = 32;
  if (closestNodeDistance(points) >= gap) return;
  const particles = points.map((point) => ({ ...point }));
  forceSimulation(particles)
    .stop()
    .velocityDecay(0.65)
    .force('collision', forceCollide<GraphPoint>(gap / 2 + 1).iterations(2))
    .tick(24);
  // Collision is approximate. Preserve the relaxed shape while covering any residual overlap.
  const scale = Math.max(1, gap / Math.max(1, closestNodeDistance(particles)));
  points.forEach((point, index) => {
    point.x = particles[index]!.x * scale;
    point.y = particles[index]!.y * scale;
  });
}

/** A bounded, deterministic layout. No animation loop or additional rendering runtime. */
export function layoutMemoryGraph(
  graph: Pick<MemoryGraphResult, 'nodes' | 'edges'>,
): Record<string, GraphPoint> {
  const nodes = [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id));
  if (!nodes.length) return {};
  const points = Object.fromEntries(
    nodes.map((node, i) => [
      node.id,
      { x: 500 + 260 * Math.cos(i * 2.399963), y: 320 + 220 * Math.sin(i * 2.399963) },
    ]),
  );
  const spacing = Math.sqrt(450000 / Math.max(1, nodes.length));
  // Flat arrays keep the relaxation loop free of per-step allocation and key lookups.
  const count = nodes.length;
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const px = Float64Array.from(nodes, (node) => points[node.id]!.x);
  const py = Float64Array.from(nodes, (node) => points[node.id]!.y);
  const fx = new Float64Array(count);
  const fy = new Float64Array(count);
  const links = graph.edges.map((edge) => [index.get(edge.from)!, index.get(edge.to)!] as const);
  for (let step = 0; step < 220; step++) {
    fx.fill(0);
    fy.fill(0);
    for (let i = 0; i < count; i++)
      for (let j = i + 1; j < count; j++) {
        const dx = px[i]! - px[j]!,
          dy = py[i]! - py[j]!,
          d2 = Math.max(1, dx * dx + dy * dy),
          factor = (spacing * spacing) / d2;
        fx[i]! += dx * factor;
        fy[i]! += dy * factor;
        fx[j]! -= dx * factor;
        fy[j]! -= dy * factor;
      }
    for (const [from, to] of links) {
      const dx = px[to]! - px[from]!,
        dy = py[to]! - py[from]!;
      const factor = Math.hypot(dx, dy) / spacing;
      fx[from]! += dx * factor;
      fy[from]! += dy * factor;
      fx[to]! -= dx * factor;
      fy[to]! -= dy * factor;
    }
    const temperature = 16 * (1 - step / 220);
    for (let i = 0; i < count; i++) {
      const x = fx[i]! + (500 - px[i]!) * 0.5,
        y = fy[i]! + (320 - py[i]!) * 0.5;
      const length = Math.max(1, Math.hypot(x, y)),
        delta = Math.min(temperature, length);
      px[i]! += (x / length) * delta;
      py[i]! += (y / length) * delta;
    }
  }
  nodes.forEach((node, i) => (points[node.id] = { x: px[i]!, y: py[i]! }));
  // Pack disconnected components by their final footprint so the overview stays compact.
  const remaining = new Set(nodes.map((node) => node.id));
  const components: string[][] = [];
  const adjacency = new Map(nodes.map((node) => [node.id, new Set<string>()]));
  for (const edge of graph.edges) {
    adjacency.get(edge.from)!.add(edge.to);
    adjacency.get(edge.to)!.add(edge.from);
  }
  for (const node of nodes) {
    if (!remaining.delete(node.id)) continue;
    const component = [node.id];
    for (let i = 0; i < component.length; i++)
      for (const id of adjacency.get(component[i]!)!) if (remaining.delete(id)) component.push(id);
    components.push(component);
  }
  // Area follows size: a large group gets room to read, a lone node takes one small cell. Groups
  // are packed largest first into rows of the canvas's proportions.
  const boxes = components.map((ids) => {
    if (ids.length === 1) points[ids[0]!] = { x: 0, y: 0 };
    else if (components.length >= 10 && ids.length <= 5) {
      // Put a hub in the middle to keep its direct relationships short and easy to trace.
      const hub = ids.find((id) => adjacency.get(id)!.size >= 3);
      if (hub) points[hub] = { x: 0, y: 0 };
      const ring = ids.filter((id) => id !== hub);
      const radius = Math.max(ring.length === 2 ? 20 : 34, 17 / Math.sin(Math.PI / ring.length));
      ring.forEach((id, i) => {
        const angle = (i / ring.length - (ring.length === 2 ? 0 : 0.25)) * 2 * Math.PI;
        points[id] = { x: radius * Math.cos(angle), y: radius * Math.sin(angle) };
      });
    } else {
      const { left, right, top, bottom } = bounds(ids.map((id) => points[id]!));
      const side = 58 * Math.sqrt(ids.length);
      const scale = Math.min(
        (side * 1.3) / Math.max(1, right - left),
        side / Math.max(1, bottom - top),
      );
      for (const id of ids) {
        const point = points[id]!;
        point.x = (point.x - (left + right) / 2) * scale;
        point.y = (point.y - (top + bottom) / 2) * scale;
      }
    }
    const componentPoints = ids.map((id) => points[id]!);
    separateNodes(componentPoints);
    const { left, right, top, bottom } = bounds(componentPoints);
    return {
      ids,
      x: (left + right) / 2,
      y: (top + bottom) / 2,
      width: right - left + 72,
      height: bottom - top + 56,
    };
  });
  const order = boxes
    .map((box, index) => ({ box, index }))
    .sort((a, b) => b.box.ids.length - a.box.ids.length || a.index - b.index)
    .map(({ box }) => box);
  const area = order.reduce((sum, box) => sum + box.width * box.height, 0);
  const rowWidth = Math.max(...order.map((box) => box.width), Math.sqrt((area * 1.15 * 880) / 490));
  const rows: { boxes: typeof order; width: number; height: number }[] = [];
  for (const box of order) {
    let row = rows[rows.length - 1];
    if (!row || row.width + box.width > rowWidth) {
      row = { boxes: [], width: 0, height: 0 };
      rows.push(row);
    }
    row.boxes.push(box);
    row.width += box.width;
    row.height = Math.max(row.height, box.height);
  }
  let top = graphCenter.y - rows.reduce((sum, row) => sum + row.height, 0) / 2;
  for (const row of rows) {
    let left = graphCenter.x - row.width / 2;
    for (const box of row.boxes) {
      for (const id of box.ids) {
        points[id]!.x += left + box.width / 2 - box.x;
        points[id]!.y += top + row.height / 2 - box.y;
      }
      left += box.width;
    }
    top += row.height;
  }
  return points;
}
export function graphNeighborhood(
  graph: Pick<MemoryGraphResult, 'nodes' | 'edges'>,
  selected: string | null,
): Set<string> {
  const ids = new Set<string>();
  if (selected) {
    ids.add(selected);
    for (const edge of graph.edges)
      if (edge.from === selected || edge.to === selected) {
        ids.add(edge.from);
        ids.add(edge.to);
      }
  }
  return ids;
}

export function graphDragWeights(
  graph: Pick<MemoryGraphResult, 'edges'>,
  selected: string,
): Map<string, number> {
  const neighbors = new Set<string>();
  for (const { from, to } of graph.edges) {
    if (from === selected) neighbors.add(to);
    if (to === selected) neighbors.add(from);
  }
  const weights = new Map<string, number>();
  for (const id of neighbors) weights.set(id, 0.32);
  weights.set(selected, 1);
  for (const { from, to } of graph.edges) {
    if (neighbors.has(from) && !weights.has(to)) weights.set(to, 0.12);
    if (neighbors.has(to) && !weights.has(from)) weights.set(from, 0.12);
  }
  return weights;
}
