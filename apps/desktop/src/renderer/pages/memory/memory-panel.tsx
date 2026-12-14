import type { MessageKey } from '../../i18n/locale-messages.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type {
  MemoryDocument,
  MemoryGraphResult,
  MemoryListResult,
  MemoryServiceStatus,
} from '@hi-harness/contracts';
import { memoryClient } from '../../host/chat-client.js';
import { IconButton, Icon } from '../../ui/components.js';
import {
  fitGraphView,
  graphCenter,
  graphDragWeights,
  graphNeighborhood,
  graphZoomLimits,
  layoutMemoryGraph,
  placeGraphLabels,
  zoomGraphView,
  type GraphPoint,
  type GraphView,
} from './memory-graph-layout.js';
import { createGraphDragMotion } from './memory-graph-motion.js';
import { memoryTypeFilterOptions, type MemoryTypeFilter } from './memory-type-options.js';
import { MessageMarkdown } from '../chat/messages/message-markdown.js';
import { UiSearchField } from '../../ui/ui-search-field.js';
import { UiSelect } from '../../ui/ui-select.js';
import { UiTooltip } from '../../ui/ui-tooltip.js';
import './memory-panel.css';

const types = {
  ACTOR: 'desktop.graph.people',
  CONCEPT: 'desktop.graph.concepts',
  RESOURCE: 'desktop.graph.resources',
  FACT: 'desktop.memory.fact',
} as const;
const statuses = {
  current: 'desktop.graph.confirmed',
  proposed: 'desktop.graph.unconfirmed',
  superseded: 'desktop.graph.superseded',
  cancelled: 'desktop.graph.cancelled',
  unknown: 'desktop.graph.unknown',
} as const;
const predicates: Readonly<Partial<Record<string, MessageKey>>> = {
  mentions: 'desktop.graph.mentions',
  responsible_for: 'desktop.graph.responsible',
  member_of: 'desktop.graph.memberOf',
  participates_in: 'desktop.graph.participates',
  commits_to: 'desktop.graph.commits',
  decides: 'desktop.graph.decides',
  depends_on: 'desktop.graph.depends',
  defines: 'desktop.graph.defines',
  uses: 'desktop.graph.uses',
  part_of: 'desktop.graph.partOf',
  prefers: 'desktop.memory.preference',
  has_property: 'desktop.graph.property',
  occurred: 'desktop.graph.occurs',
  related_to: 'desktop.graph.related',
};
const indexNames: Readonly<Partial<Record<string, MessageKey>>> = {
  ready: 'desktop.graph.ready',
  rebuilding: 'desktop.graph.building',
  pending: 'desktop.graph.pending',
  processing: 'desktop.graph.processing',
  failed: 'desktop.graph.failed',
  disabled: 'desktop.graph.disabled',
  unavailable: 'desktop.graph.unavailable',
};
const emptyGraphMessages: Partial<
  Record<MemoryServiceStatus['graph']['state'], { title: MessageKey; description: MessageKey }>
> = {
  failed: {
    title: 'desktop.graph.buildFailed',
    description: 'desktop.graph.viewJobLog',
  },
  rebuilding: {
    title: 'desktop.graph.buildingTitle',
    description: 'desktop.graph.buildingHint',
  },
};
export const graphSettingsChanged = 'hh-memory-graph-settings-changed';
const graphReasonHelp: Readonly<Partial<Record<string, MessageKey>>> = {
  background_budget_exhausted: 'budget.paused',
  background_paused_by_user: 'budget.userPaused',
  background_budget_unavailable: 'budget.unavailable',
  graph_model_not_selected: 'settings.memoryGraph.graphModelNotSelected',
  graph_native_inference_unsupported: 'settings.memoryGraph.graphNativeInferenceUnsupported',
  graph_native_cli_missing: 'settings.memoryGraph.graphNativeCliMissing',
  graph_model_login_required: 'settings.memoryGraph.graphModelLoginRequired',
  graph_model_access_denied: 'settings.memoryGraph.graphModelAccessDenied',
  graph_model_configuration_missing: 'settings.memoryGraph.graphModelConfigurationMissing',
  model_configuration_changed: 'settings.memoryGraph.modelConfigurationChanged',
  model_credential_missing: 'settings.memoryGraph.modelCredentialMissing',
  model_protocol_unavailable: 'settings.memoryGraph.modelProtocolUnavailable',
};

function labelFor(keys: Readonly<Partial<Record<string, MessageKey>>>, code: string | undefined) {
  const key = code && Object.hasOwn(keys, code) ? keys[code] : undefined;
  return key ? t(key) : undefined;
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : t('desktop.graph.readFailed');
const short = (text: string, length = 22) =>
  [...text].length > length ? [...text].slice(0, length).join('') + '…' : text;
const normalizeGraphSearch = (text: string) => text.normalize('NFKC').trim().toLowerCase();
/** On the canvas a node goes by its name; the bound identifier stays in the card and detail. */
const graphLabel = (name: string) => name.replace(/\s*\[[^\]]+\]$/u, '');

type GraphRetryState = 'ready' | 'submitting' | 'unconfirmed' | 'checking';

function GraphTaskLog({
  status,
  hasBuiltGraph,
  retryState,
  onRetry,
}: {
  status: MemoryServiceStatus;
  hasBuiltGraph: boolean;
  retryState: GraphRetryState;
  onRetry(): void;
}) {
  const graph = status.graph;
  const failedJobs = graph.failedJobs ?? (graph.state === 'failed' ? status.jobs.failed : 0);
  const skippedJobs = graph.skippedJobs ?? 0;
  const hasRetryableJobs = failedJobs > 0 || skippedJobs > 0;
  const rows = (graph.failures ?? []).filter(
    ({ reason }) => !hasBuiltGraph || Object.hasOwn(graphReasonHelp, reason),
  );
  const showGraphReason =
    graph.reason &&
    (!hasBuiltGraph || Object.hasOwn(graphReasonHelp, graph.reason)) &&
    (!rows.length ||
      (graph.state === 'unavailable' && !rows.some(({ reason }) => reason === graph.reason)));
  if (hasBuiltGraph && !rows.length && !showGraphReason) return null;
  if (!hasRetryableJobs && graph.state !== 'failed' && graph.state !== 'unavailable') return null;

  const contents = (
    <>
      {(!hasBuiltGraph || hasRetryableJobs) && (
        <header>
          {!hasBuiltGraph && <h3>{t('desktop.graph.jobLog')}</h3>}
          {hasRetryableJobs && (
            <button
              type="button"
              disabled={!graph.effectiveEnabled || retryState !== 'ready'}
              onClick={onRetry}
            >
              {retryState === 'submitting' ? (
                <LoadingLabel>{t('desktop.graph.submitting')}</LoadingLabel>
              ) : (
                t('desktop.graph.retryIncomplete')
              )}
            </button>
          )}
        </header>
      )}
      {!hasBuiltGraph && hasRetryableJobs && (
        <p className="memory-graph-log-counts">
          {failedJobs > 0 && (
            <span>
              {t('desktop.graph.jobSummary', {
                status: t('desktop.graph.failed'),
                count: failedJobs,
              })}
            </span>
          )}
          {skippedJobs > 0 && (
            <span>
              {t('desktop.graph.jobSummary', {
                status: t('desktop.graph.skipped'),
                count: skippedJobs,
              })}
            </span>
          )}
        </p>
      )}
      {showGraphReason && (
        <p>
          {!graph.reason?.startsWith('background_budget_') && <code>{graph.reason}</code>}{' '}
          {labelFor(graphReasonHelp, graph.reason)}
        </p>
      )}
      {rows.length ? (
        <ul>
          {rows.map(({ reason, count, lastFailedAt, outcome }) => {
            const reasonHelp = labelFor(graphReasonHelp, reason);
            return (
              <li key={`${outcome ?? 'failed'}:${reason}`}>
                <div>
                  {!reason.startsWith('background_budget_') && <code>{reason}</code>}
                  <span>
                    {t('desktop.graph.jobSummary', {
                      status:
                        outcome === 'skipped'
                          ? t('desktop.graph.skipped')
                          : t('desktop.graph.failed'),
                      count,
                    })}
                  </span>
                  <time dateTime={lastFailedAt}>
                    {outcome === 'skipped'
                      ? t('desktop.graph.lastSkipped')
                      : t('desktop.graph.lastFailed')}{' '}
                    {new Date(lastFailedAt).toLocaleString(desktopLanguage(), { hour12: false })}
                  </time>
                </div>
                {reasonHelp && <p>{reasonHelp}</p>}
              </li>
            );
          })}
        </ul>
      ) : (
        !showGraphReason && <p>{t('desktop.graph.noJobDetails')}</p>
      )}
    </>
  );
  return hasBuiltGraph ? (
    <details className="memory-graph-log memory-graph-log-compact ui-disclosure">
      <summary>{t('desktop.graph.viewBuildLog')}</summary>
      <div>{contents}</div>
    </details>
  ) : (
    <section className="memory-graph-log" aria-label={t('desktop.graph.jobLog')}>
      {contents}
    </section>
  );
}

function GraphCanvas({
  graph,
  query,
  onInspect,
}: {
  graph: MemoryGraphResult;
  query: string;
  onInspect(id: string): void;
}) {
  const full = graph;
  // A scalar fact is a leaf of its subject. In a large graph the leaves bury the relationships
  // between entities, so they stay folded into their entity until asked for.
  const hasFactNodes = full.nodes.some((node) => node.type === 'FACT');
  const [showFacts, setShowFacts] = useState(() => full.nodes.length < 60);
  graph = useMemo(() => {
    if (showFacts) return full;
    const entities = new Set(full.nodes.filter(({ type }) => type !== 'FACT').map(({ id }) => id));
    return {
      ...full,
      nodes: full.nodes.filter(({ id }) => entities.has(id)),
      edges: full.edges.filter(({ from, to }) => entities.has(from) && entities.has(to)),
    };
  }, [full, showFacts]);
  const [hovered, setHovered] = useState<string | null>(null);
  const initial = useMemo(() => layoutMemoryGraph(graph), [graph]);
  const [layout, setLayout] = useState({ initial, points: initial });
  const points = layout.initial === initial ? layout.points : initial;
  const livePoints = useRef(initial);
  const [selected, setSelected] = useState<string | null>(null);
  const [local, setLocal] = useState(false);
  const [view, setView] = useState(() => fitGraphView(Object.values(initial)));
  const [fitting, setFitting] = useState(false);
  const savedGlobalView = useRef(view);
  const svg = useRef<SVGSVGElement>(null);
  const scene = useRef<SVGGElement>(null);
  const drag = useRef<{
    id: string | null;
    pointerId: number;
    start: GraphPoint;
    point: GraphPoint;
    scale: number;
    moved: boolean;
  } | null>(null);
  const settleFrame = useRef<number | null>(null);
  const motion = useRef<ReturnType<typeof createGraphDragMotion> | null>(null);
  const suppressClick = useRef(false);
  const neighborhood = useMemo(() => graphNeighborhood(graph, selected), [graph, selected]);
  const selectedNode = graph.nodes.find((node) => node.id === selected);
  const hoveredNode = graph.nodes.find((node) => node.id === hovered);
  const hoveredFacts = hoveredNode
    ? full.facts.filter(({ factId }) => hoveredNode.factIds.includes(factId)).slice(0, 2)
    : [];
  const hoveredLinks = hoveredNode ? graphNeighborhood(graph, hoveredNode.id).size - 1 : 0;
  // The card takes the side away from the node it describes.
  const hoveredOnRight =
    !!hoveredNode &&
    graphCenter.x + (points[hoveredNode.id]!.x - graphCenter.x) * view.scale + view.x >
      graphCenter.x;
  const visibleNodes = useMemo(
    () => graph.nodes.filter(({ id }) => !local || neighborhood.has(id)),
    [graph, local, neighborhood],
  );
  const searchHits = useMemo(() => {
    const needle = normalizeGraphSearch(query);
    return new Set(
      needle
        ? graph.nodes
            .filter(({ name }) => normalizeGraphSearch(name).includes(needle))
            .map(({ id }) => id)
        : [],
    );
  }, [graph, query]);
  const dense = graph.nodes.length >= 60;
  // Around a hub every edge says the same thing; name relationships only when few are lit.
  const fewActiveEdges =
    graph.edges.filter(({ from, to }) => from === selected || to === selected).length <= 8;
  const compactLabels = dense && !local && view.scale < 1.4;
  const nodeRadii = useMemo(() => {
    const degree = new Map<string, Set<string>>();
    for (const { from, to } of graph.edges) {
      if (!degree.has(from)) degree.set(from, new Set());
      if (!degree.has(to)) degree.set(to, new Set());
      degree.get(from)!.add(to);
      degree.get(to)!.add(from);
    }
    // Size follows how much is known about a node: its facts first, then its connections.
    return new Map(
      graph.nodes.map(({ id, factIds }) => [
        id,
        (dense ? 7.5 : 9.5) +
          Math.min(
            dense ? 8 : 6,
            Math.sqrt(Math.max(0, factIds.length - 1)) * 2.4 +
              Math.sqrt(degree.get(id)?.size ?? 0) * 0.6,
          ),
      ]),
    );
  }, [graph, dense]);
  const labels = useMemo(() => {
    const score = (id: string) =>
      searchHits.has(id) ? 3 : id === selected ? 2 : neighborhood.has(id) ? 1 : 0;
    // In the overview only nodes that carry something get a name; the rest answer to hover.
    const candidates = [...visibleNodes]
      .filter(
        ({ id, factIds }) =>
          !compactLabels || score(id) > 0 || id === hovered || factIds.length >= 2,
      )
      .sort(
        (a, b) =>
          score(b.id) - score(a.id) ||
          Number(b.id === hovered) - Number(a.id === hovered) ||
          b.factIds.length - a.factIds.length,
      )
      .map(({ id, name }) => ({
        id,
        radius: nodeRadii.get(id)!,
        text: short(
          graphLabel(name),
          searchHits.has(id) || id === hovered ? 22 : compactLabels && id !== selected ? 10 : 14,
        ),
      }));
    const placement = placeGraphLabels(candidates, points, dense ? 10.5 : 12.5, compactLabels);
    return new Map(
      candidates.flatMap(({ id, text }) => {
        const label = placement.get(id);
        if (label) return [[id, { ...label, text }] as const];
        if (searchHits.has(id))
          return [[id, { x: 0, y: 32, anchor: 'middle' as const, text }] as const];
        return [];
      }),
    );
  }, [
    points,
    visibleNodes,
    selected,
    neighborhood,
    dense,
    compactLabels,
    searchHits,
    hovered,
    nodeRadii,
  ]);
  useEffect(() => {
    livePoints.current = initial;
    setLayout({ initial, points: initial });
    setSelected(null);
    setHovered(null);
    setLocal(false);
    setFitting(false);
    setView(fitGraphView(Object.values(initial)));
    suppressClick.current = false;
    return () => {
      if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
      settleFrame.current = null;
      drag.current = null;
      motion.current = null;
    };
  }, [initial]);

  function viewportPoint(element: SVGSVGElement, x: number, y: number) {
    const toScreen = element.getScreenCTM();
    return toScreen ? new DOMPoint(x, y).matrixTransform(toScreen.inverse()) : graphCenter;
  }

  function visibleView(fallback: GraphView): GraphView {
    if (!scene.current) return fallback;
    const transform = getComputedStyle(scene.current).transform;
    if (transform === 'none') return fallback;
    const { a: scale, e: x, f: y } = new DOMMatrixReadOnly(transform);
    return { x: x - graphCenter.x * (1 - scale), y: y - graphCenter.y * (1 - scale), scale };
  }

  useEffect(() => {
    const element = svg.current!;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY || drag.current) return;
      event.preventDefault();
      const anchor = viewportPoint(element, event.clientX, event.clientY);
      const pixels = event.deltaY * (event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? 16 : 100);
      const amount = Math.exp(Math.max(-0.3, Math.min(0.3, -pixels * 0.003)));
      const interrupted =
        scene.current?.classList.contains('fitting') && visibleView({ x: 0, y: 0, scale: 1 });
      setFitting(false);
      setView((value) => zoomGraphView(interrupted || value, amount, anchor));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);

  function fit(ids?: ReadonlySet<string>) {
    const bounds = Object.entries(livePoints.current)
      .filter(([id]) => !ids || ids.has(id))
      .map(([, point]) => point);
    setFitting(true);
    setView(fitGraphView(bounds, ids ? 1.85 : 1));
  }

  function showGlobal(clear = false) {
    if (local) {
      setFitting(true);
      setView(savedGlobalView.current);
      setLocal(false);
    }
    if (clear) setSelected(null);
  }

  function selectNode(id: string) {
    setSelected(id);
    if (local && id !== selected) fit(graphNeighborhood(graph, id));
  }

  const start = (event: PointerEvent<SVGElement>, id: string | null) => {
    if (event.button !== 0 || drag.current) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const camera = visibleView(view);
    if (fitting) setView(camera);
    setFitting(false);
    if (settleFrame.current !== null) cancelAnimationFrame(settleFrame.current);
    settleFrame.current = null;
    motion.current = null;
    drag.current = {
      id,
      pointerId: event.pointerId,
      start: viewportPoint(svg.current!, event.clientX, event.clientY),
      point: id ? livePoints.current[id]! : camera,
      scale: camera.scale,
      moved: false,
    };
    if (id && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const dragNode = (node: string, weight: number) => ({
        id: node,
        origin: livePoints.current[node]!,
        radius: nodeRadii.get(node)!,
        weight,
      });
      const neighbors = [...graphDragWeights(graph, id)]
        .filter(([neighbor]) => neighbor !== id && (!local || neighborhood.has(neighbor)))
        .map(([neighbor, weight]) => dragNode(neighbor, weight));
      if (neighbors.length) motion.current = createGraphDragMotion(dragNode(id, 1), neighbors);
    }
    suppressClick.current = false;
  };

  function settleNeighbors() {
    const result = motion.current!.tick();
    livePoints.current = { ...livePoints.current, ...result.points };
    setLayout({ initial, points: livePoints.current });
    settleFrame.current = result.active ? requestAnimationFrame(settleNeighbors) : null;
  }

  const move = (event: PointerEvent<SVGSVGElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const pointer = viewportPoint(event.currentTarget, event.clientX, event.clientY);
    const dx = pointer.x - current.start.x;
    const dy = pointer.y - current.start.y;
    if (!current.moved) {
      if (Math.abs(dx) + Math.abs(dy) <= 4) return;
      current.moved = true;
      if (current.id && !local) setSelected(current.id);
    }
    if (current.id) {
      const x = dx / current.scale;
      const y = dy / current.scale;
      const point = { x: current.point.x + x, y: current.point.y + y };
      livePoints.current = {
        ...livePoints.current,
        [current.id]: point,
      };
      setLayout({ initial, points: livePoints.current });
      if (motion.current) {
        motion.current.follow(point);
        settleFrame.current ??= requestAnimationFrame(settleNeighbors);
      }
    } else setView((value) => ({ ...value, x: current.point.x + dx, y: current.point.y + dy }));
  };
  return (
    <div className="memory-graph-canvas">
      <div className="memory-graph-scope" role="group" aria-label={t('desktop.graph.scope')}>
        <button aria-pressed={!local} onClick={() => showGlobal()}>
          {t('desktop.graph.global')}
        </button>
        <button
          aria-pressed={local}
          disabled={!selected}
          onClick={() => {
            if (!local) savedGlobalView.current = visibleView(view);
            setLocal(true);
            fit(neighborhood);
          }}
        >
          {t('desktop.graph.local')}
        </button>
        {hasFactNodes && (
          <button
            aria-pressed={showFacts}
            data-ui-tooltip={t('desktop.graph.toggleFacts')}
            onClick={() => setShowFacts((value) => !value)}
          >
            {t('desktop.memory.fact')}
          </button>
        )}
      </div>
      <svg
        ref={svg}
        viewBox="0 0 1000 640"
        role="group"
        aria-label={t('desktop.graph.relationshipGraph')}
        onPointerDown={(event) => start(event, null)}
        onPointerMove={move}
        onPointerUp={(event) => {
          if (drag.current?.pointerId !== event.pointerId) return;
          suppressClick.current = drag.current?.moved ?? false;
          drag.current = null;
        }}
        onLostPointerCapture={(event) => {
          if (drag.current?.pointerId === event.pointerId) drag.current = null;
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget && !suppressClick.current) showGlobal(true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && selected) {
            event.stopPropagation();
            showGlobal(true);
          }
        }}
      >
        <g
          ref={scene}
          className={`memory-graph-scene${fitting ? ' fitting' : ''}${compactLabels ? ' compact' : ''}`}
          style={{
            transform: `translate(${view.x + graphCenter.x * (1 - view.scale)}px, ${view.y + graphCenter.y * (1 - view.scale)}px) scale(${view.scale})`,
          }}
          onTransitionEnd={(event) => {
            if (event.target === event.currentTarget && event.propertyName === 'transform')
              setFitting(false);
          }}
        >
          {graph.edges
            .filter((edge) => !local || edge.from === selected || edge.to === selected)
            .map((edge) => {
              const a = points[edge.from]!;
              const b = points[edge.to]!;
              const active = edge.from === selected || edge.to === selected;
              const touchesSearchHit = searchHits.has(edge.from) || searchHits.has(edge.to);
              const mention = edge.predicate === 'mentions';
              const length = Math.hypot(b.x - a.x, b.y - a.y);
              const sourceInset = nodeRadii.get(edge.from)! + (edge.from === selected ? 4 : 2);
              const targetInset = nodeRadii.get(edge.to)! + (edge.to === selected ? 5 : 2);
              if (length <= sourceInset + targetInset) return null;
              const dx = (b.x - a.x) / length;
              const dy = (b.y - a.y) / length;
              const end = { x: b.x - dx * targetInset, y: b.y - dy * targetInset };
              const arrowSize = Math.min(5, (length - sourceInset - targetInset) * 0.5);
              const tip = { x: end.x - dx * arrowSize, y: end.y - dy * arrowSize };
              return (
                <g
                  key={edge.id}
                  data-kind={
                    mention
                      ? 'mention'
                      : ['responsible_for', 'member_of', 'participates_in', 'commits_to'].includes(
                            edge.predicate,
                          )
                        ? 'people'
                        : ['depends_on', 'uses', 'part_of'].includes(edge.predicate)
                          ? 'resource'
                          : 'meaning'
                  }
                  className={`memory-edge${active ? ' active' : selected && !touchesSearchHit ? ' faded' : ''}`}
                >
                  <title>{labelFor(predicates, edge.predicate) ?? edge.predicate}</title>
                  <line
                    x1={a.x + dx * sourceInset}
                    y1={a.y + dy * sourceInset}
                    x2={end.x}
                    y2={end.y}
                    pathLength={mention ? undefined : 1}
                  />
                  {active && !mention && (
                    <path
                      className="memory-edge-arrow"
                      d={`M ${tip.x + (dy * arrowSize) / 2} ${tip.y - (dx * arrowSize) / 2} L ${end.x} ${end.y} L ${tip.x - (dy * arrowSize) / 2} ${tip.y + (dx * arrowSize) / 2}`}
                    />
                  )}
                  {active &&
                    (local || fewActiveEdges) &&
                    length >= (mention ? 38 : local ? 94 : 70) && (
                      <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 6}>
                        {labelFor(predicates, edge.predicate) ?? edge.predicate}
                      </text>
                    )}
                </g>
              );
            })}
          {visibleNodes.map((node) => {
            const p = points[node.id]!;
            const label = labels.get(node.id);
            const radius = nodeRadii.get(node.id)!;
            const isSearchHit = searchHits.has(node.id);
            return (
              <g
                key={node.id}
                role="button"
                tabIndex={0}
                aria-label={`${labelFor(types, node.type)}：${node.name}`}
                aria-pressed={selected === node.id}
                className={`memory-node ${node.type.toLowerCase()}${node.factIds.length >= 3 ? ' major' : ''}${selected === node.id ? ' selected' : ''}${isSearchHit ? ' search-match' : selected && !neighborhood.has(node.id) ? ' faded' : ''}`}
                transform={`translate(${p.x} ${p.y})`}
                onPointerEnter={() => setHovered(node.id)}
                onPointerLeave={() => setHovered((id) => (id === node.id ? null : id))}
                onFocus={() => setHovered(node.id)}
                onBlur={() => setHovered((id) => (id === node.id ? null : id))}
                onPointerDown={(event) => start(event, node.id)}
                onClick={() => {
                  if (!suppressClick.current) selectNode(node.id);
                }}
                onDoubleClick={() => onInspect(node.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    selectNode(node.id);
                    onInspect(node.id);
                  } else if (event.key === ' ') {
                    event.preventDefault();
                    selectNode(node.id);
                  }
                }}
              >
                <circle className="memory-node-halo" r={radius + 5} />
                <circle
                  className="memory-node-body"
                  r={radius + (selected === node.id ? 1.5 : 0)}
                />
                <path
                  className="memory-node-icon"
                  transform={`scale(${radius * 0.047})`}
                  d={
                    node.type === 'ACTOR'
                      ? 'M3.2,-3a3.2,3.2 0 1,1 -6.4,0a3.2,3.2 0 1,1 6.4,0Z M-6.5,6.5a6.5,5.5 0 0,1 13,0'
                      : node.type === 'CONCEPT'
                        ? 'M0,-7L7,0L0,7L-7,0Z'
                        : node.type === 'RESOURCE'
                          ? 'M-5.5,-7H2l3.5,3.5V7H-5.5Z M1.8,-7v3.7h3.7 M-2.7,0.5h5.4 M-2.7,3.5h5.4'
                          : 'M-6,0l4,4L6,-4'
                  }
                />
                {label && (
                  <text
                    className="memory-node-label"
                    textAnchor={label.anchor}
                    x={label.x}
                    y={label.y}
                  >
                    {label.text}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>
      {hoveredNode && !drag.current && (
        <UiTooltip
          as="div"
          wrap
          className={`memory-graph-card ${hoveredNode.type.toLowerCase()}${hoveredOnRight ? ' left' : ''}`}
          role="status"
        >
          <strong>{hoveredNode.name}</strong>
          <span>
            {labelFor(types, hoveredNode.type)} ·{' '}
            {t('desktop.graph.factCount', { count: hoveredNode.factIds.length })}
            {hoveredLinks ? t('desktop.graph.linkCount', { count: String(hoveredLinks) }) : ''}
          </span>
          {hoveredFacts.map((fact) => (
            <p key={fact.factId}>{short(fact.statement, 46)}</p>
          ))}
        </UiTooltip>
      )}
      {selectedNode && (
        <button
          className="memory-graph-inspect"
          data-ui-tooltip={selectedNode.name}
          onClick={() => onInspect(selectedNode.id)}
        >
          <span>{selectedNode.name}</span>
          {t('desktop.graph.details')}
        </button>
      )}
      <div className="memory-graph-tools" role="group" aria-label={t('desktop.graph.zoom')}>
        <button
          aria-label={t('desktop.graph.zoomIn')}
          disabled={view.scale >= graphZoomLimits.max}
          onClick={() => {
            setFitting(true);
            setView((value) => zoomGraphView(value, 1.2));
          }}
        >
          ＋
        </button>
        <button
          aria-label={t('desktop.graph.zoomOut')}
          disabled={view.scale <= graphZoomLimits.min}
          onClick={() => {
            setFitting(true);
            setView((value) => zoomGraphView(value, 1 / 1.2));
          }}
        >
          －
        </button>
        <button
          aria-label={t('desktop.graph.fitScreen')}
          onClick={() => fit(local ? neighborhood : undefined)}
        >
          {t('desktop.graph.fit')}
        </button>
      </div>
    </div>
  );
}

export function MemoryPanel({
  agentName,
  graphOnly = false,
  onBackToLibrary,
}: {
  agentName: string;
  graphOnly?: boolean;
  onBackToLibrary?(): void;
}) {
  const [mode, setMode] = useState<'graph' | 'list'>(graphOnly ? 'graph' : 'list');
  const [query, setQuery] = useState('');
  const [type, setType] = useState<MemoryTypeFilter>('all');
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<{
    list: MemoryListResult;
    graph: MemoryGraphResult;
    graphQuery: string;
  } | null>(null);
  const [status, setStatus] = useState<MemoryServiceStatus | null>(null);
  const previousQuery = useRef(query);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<string | null>(null);
  const [document, setDocument] = useState<MemoryDocument | null>(null);
  const [opening, setOpening] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retryState, setRetryState] = useState<GraphRetryState>('ready');
  const [retryNotice, setRetryNotice] = useState('');
  const [graphSetting, setGraphSetting] = useState<'ready' | 'saving' | 'checking'>('ready');
  const [statusError, setStatusError] = useState('');
  const [graphSettingNotice, setGraphSettingNotice] = useState('');
  const [graphSaveFailed, setGraphSaveFailed] = useState(false);
  const generation = useRef(0);
  const detailGeneration = useRef(0);
  useEffect(() => {
    const changed = () => setRefresh((value) => value + 1);
    window.addEventListener(graphSettingsChanged, changed);
    return () => window.removeEventListener(graphSettingsChanged, changed);
  }, []);
  useEffect(() => {
    const current = ++generation.current;
    ++detailGeneration.current;
    setDocument(null);
    setDetail(null);
    setOpening(false);
    setError('');
    setLoadError('');
    setLoading(true);
    setLoadingMore(false);
    const queryChanged = previousQuery.current !== query;
    previousQuery.current = query;
    const load = () => {
      const input = {
        query: query.trim(),
        ...(type === 'all' ? {} : { filter: { types: [type] } }),
      };
      void Promise.all([
        graphOnly ? { items: [], nextCursor: null } : memoryClient.list({ ...input, limit: 50 }),
        memoryClient.graph({ ...input, limit: 150 }),
      ]).then(
        ([list, graph]) => {
          if (generation.current === current) {
            setData({ list, graph, graphQuery: input.query });
            setLoading(false);
          }
        },
        (reason) => {
          if (generation.current === current) {
            setLoadError(errorText(reason));
            setRetryState((state) => (state === 'checking' ? 'unconfirmed' : state));
            setLoading(false);
            setData(null);
          }
        },
      );
    };
    const timer = queryChanged ? setTimeout(load, 250) : undefined;
    if (!queryChanged) load();
    return () => {
      clearTimeout(timer);
      ++generation.current;
      ++detailGeneration.current;
    };
  }, [query, type, refresh, graphOnly]);
  useEffect(() => {
    let active = true;
    setStatus(null);
    setStatusError('');
    void memoryClient.status().then(
      (value) => {
        if (!active) return;
        setStatus(value);
        setRetryState((state) => (state === 'checking' ? 'ready' : state));
        setGraphSetting((state) => (state === 'checking' ? 'ready' : state));
      },
      (reason) => {
        if (!active) return;
        setStatusError(errorText(reason));
        setRetryState((state) => (state === 'checking' ? 'unconfirmed' : state));
        setGraphSetting((state) => (state === 'checking' ? 'ready' : state));
      },
    );
    return () => {
      active = false;
    };
  }, [refresh]);
  function refreshGraph() {
    if (retryState === 'unconfirmed') {
      setRetryState('checking');
      setRetryNotice('');
    }
    setLoading(true);
    setRefresh((value) => value + 1);
  }

  async function retryGraph() {
    if (
      retryState !== 'ready' ||
      graphSetting !== 'ready' ||
      loading ||
      !status?.graph.effectiveEnabled
    )
      return;
    setRetryState('submitting');
    setRetryNotice('');
    try {
      const { queued, reason } = await memoryClient.retryGraph();
      setRetryNotice(
        reason
          ? t('desktop.graph.retryNotSubmitted', {
              reason: String(
                labelFor(graphReasonHelp, reason) ??
                  t('desktop.graph.modelUnavailable', { reason }),
              ),
            })
          : queued
            ? t('desktop.graph.jobsQueued', { count: String(queued) })
            : t('desktop.graph.noRetryableJobs'),
      );
      setRetryState('ready');
      refreshGraph();
    } catch {
      setRetryNotice(t('desktop.graph.retryUnconfirmed'));
      setRetryState('unconfirmed');
    }
  }

  async function toggleGraph() {
    if (!status || !data || loading || graphSetting !== 'ready' || retryState === 'submitting')
      return;
    setGraphSetting('saving');
    setGraphSaveFailed(false);
    setGraphSettingNotice(t('desktop.graph.saving'));
    setRetryNotice('');
    try {
      const { enabled } = await memoryClient.setGraphEnabled({
        enabled: !status.graph.configuredEnabled,
      });
      setGraphSettingNotice(
        enabled ? t('desktop.graph.enabledNotice') : t('desktop.graph.disabledNotice'),
      );
      window.dispatchEvent(new Event(graphSettingsChanged));
    } catch {
      setGraphSaveFailed(true);
      setGraphSettingNotice(t('desktop.graph.saveUnconfirmed'));
    }
    setGraphSetting('checking');
    refreshGraph();
  }

  async function openDocument(id: string) {
    const current = ++detailGeneration.current;
    setError('');
    setOpening(true);
    setDocument(null);
    try {
      const value = await memoryClient.get(id);
      if (current === detailGeneration.current) {
        if (value.status === 'deleted') setError(t('desktop.graph.memoryDeleted'));
        else setDocument(value);
      }
    } catch (reason) {
      if (current === detailGeneration.current)
        setError(
          errorText(reason) === 'not_found'
            ? t('desktop.graph.memoryDeleted')
            : t('desktop.graph.readFailed'),
        );
    } finally {
      if (current === detailGeneration.current) setOpening(false);
    }
  }
  async function more() {
    if (!data?.list.nextCursor) return;
    const current = generation.current;
    setLoadingMore(true);
    try {
      const page = await memoryClient.list({
        query: query.trim(),
        limit: 50,
        cursor: data.list.nextCursor,
        ...(type === 'all' ? {} : { filter: { types: [type] } }),
      });
      if (current === generation.current)
        setData((value) =>
          value
            ? {
                ...value,
                list: { items: [...value.list.items, ...page.items], nextCursor: page.nextCursor },
              }
            : null,
        );
    } catch {
      if (current === generation.current) setError(t('desktop.graph.readFailed'));
    } finally {
      if (current === generation.current) setLoadingMore(false);
    }
  }
  const selected = data?.graph.nodes.find((node) => node.id === detail);
  // Newest first, by when the fact happened or, failing that, when it was said.
  const factDay = (fact: MemoryGraphResult['facts'][number]) =>
    fact.time?.range?.from ?? fact.mentionedAt?.slice(0, 10) ?? '';
  const facts = (
    data?.graph.facts.filter((fact) => selected?.factIds.includes(fact.factId)) ?? []
  ).sort((a, b) => factDay(b).localeCompare(factDay(a)));
  const statements = new Map(data?.graph.facts.map((fact) => [fact.factId, fact.statement]));
  const graphVisible = graphOnly || mode === 'graph';
  const graphStatus = status?.graph;
  const hasBuiltGraph = (graphStatus?.readyDocuments ?? 0) > 0 || !!data?.graph.nodes.length;
  const graphReadOnly = hasBuiltGraph && graphStatus?.state === 'unavailable';
  const graphStateLabel =
    graphStatus?.configuredEnabled === false
      ? t('desktop.graph.off')
      : graphReadOnly
        ? t('desktop.graph.readOnly')
        : graphStatus && labelFor(indexNames, graphStatus.state);
  const filteredGraph = Boolean(query.trim()) || type !== 'all';
  const buildEmptyState = !hasBuiltGraph && graphStatus && emptyGraphMessages[graphStatus.state];
  const emptyGraph = filteredGraph
    ? ({ title: 'desktop.graph.noMatches', description: 'desktop.graph.adjustSearch' } as const)
    : buildEmptyState || {
        title: 'desktop.graph.noRelationships',
        description: 'desktop.graph.noRelationshipsHint',
      };

  const waitingForStatus = loadError === 'not_found' && !status && !statusError;
  if (loadError && !loading && !waitingForStatus) {
    const moduleUnavailable = loadError === 'not_found' && statusError === 'not_found';
    return (
      <section
        className="memory-panel memory-graph-load-state"
        aria-label={t('desktop.graph.localMemory')}
      >
        <div className="memory-empty">
          {!moduleUnavailable && (
            <FeedbackToast blocking>{t('desktop.graph.graphReadFailedHint')}</FeedbackToast>
          )}
          <strong>
            {t(moduleUnavailable ? 'desktop.graph.moduleOff' : 'desktop.graph.graphReadFailed')}
          </strong>
          {moduleUnavailable && <p>{t('desktop.graph.moduleOffHint')}</p>}
          <div className="memory-graph-load-actions">
            {onBackToLibrary && (
              <button type="button" className="pill" onClick={onBackToLibrary}>
                {t('desktop.graph.backToLibrary')}
              </button>
            )}
            {!moduleUnavailable && (
              <IconButton
                icon="refresh"
                label={t('desktop.graph.refreshMemory')}
                onClick={refreshGraph}
              />
            )}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="memory-panel" aria-label={t('desktop.graph.localMemory')}>
      <div className="memory-toolbar">
        <UiSearchField
          className="memory-graph-search"
          ariaLabel={t('desktop.graph.search')}
          placeholder={t('desktop.graph.search')}
          maxLength={200}
          value={query}
          onChange={setQuery}
        />
        <div className="memory-toolbar-actions">
          <UiSelect
            label={t('desktop.memory.filter')}
            appearance="compact"
            value={type}
            options={memoryTypeFilterOptions()}
            onChange={(value) => setType(value as MemoryTypeFilter)}
          />
          <IconButton
            icon="refresh"
            label={t('desktop.graph.refreshMemory')}
            disabled={loading || retryState === 'submitting' || graphSetting === 'saving'}
            onClick={refreshGraph}
          />
          {graphVisible && data && status && (
            <span className="memory-graph-toggle">
              {t('desktop.graph.toggle')}
              <UiSwitch
                type="button"
                role="switch"
                aria-label={t('desktop.graph.toggle')}
                checked={status.graph.configuredEnabled}
                aria-disabled={loading || graphSetting !== 'ready' || retryState === 'submitting'}
                onClick={() => void toggleGraph()}
              />
            </span>
          )}
          {!graphOnly && (
            <div className="memory-view-switch" role="group" aria-label={t('desktop.memory.view')}>
              <button aria-pressed={mode === 'list'} onClick={() => setMode('list')}>
                {t('desktop.memory.library')}
              </button>
              <button aria-pressed={mode === 'graph'} onClick={() => setMode('graph')}>
                {t('desktop.memory.graph')}
              </button>
            </div>
          )}
          {!graphOnly && <span className="memory-agent">Agent · {agentName}</span>}
        </div>
      </div>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {data && statusError && statusError !== 'not_found' && (
        <FeedbackToast tone="danger">{t('desktop.graph.statusReadFailed')}</FeedbackToast>
      )}
      {graphVisible && graphSettingNotice && (
        <FeedbackToast tone={graphSaveFailed ? 'danger' : 'default'}>
          {graphSettingNotice}
        </FeedbackToast>
      )}
      {graphVisible && retryNotice && (
        <FeedbackToast tone={retryState === 'unconfirmed' ? 'danger' : 'default'}>
          {retryNotice}
        </FeedbackToast>
      )}
      {loading || waitingForStatus ? (
        <div role="status" className="memory-empty">
          <LoadingLabel>{t('desktop.memory.loading')}</LoadingLabel>
        </div>
      ) : (
        data && (
          <>
            {status && (
              <div className="memory-capabilities">
                <span className="memory-capability" data-ready={status.embedding.state === 'ready'}>
                  <span>{t('desktop.graph.localVector')}</span>
                  <strong>{labelFor(indexNames, status.embedding.state)}</strong>
                  {status.embedding.model ? ' · ' + status.embedding.model : ''}
                </span>
                <span
                  className="memory-capability"
                  data-ready={status.graph.configuredEnabled && status.graph.state === 'ready'}
                >
                  <span>
                    {t(
                      graphReadOnly
                        ? 'desktop.graph.statusPrefix'
                        : 'desktop.graph.buildStatusPrefix',
                    )}
                  </span>
                  <strong>{graphStateLabel}</strong>
                </span>
                {status.graph.configuredEnabled && !!status.graph.pendingJobs && (
                  <span>
                    {t('desktop.graph.jobSummary', {
                      status: t('desktop.graph.pending'),
                      count: status.graph.pendingJobs,
                    })}
                  </span>
                )}
              </div>
            )}
            {graphVisible && status?.graph.configuredEnabled === false ? (
              <div className="memory-empty">
                <strong>{t('desktop.graph.graphOff')}</strong>
                <p>{t('desktop.graph.graphOffHint')}</p>
              </div>
            ) : graphVisible ? (
              <>
                {status && (
                  <GraphTaskLog
                    status={status}
                    hasBuiltGraph={hasBuiltGraph}
                    retryState={retryState}
                    onRetry={() => void retryGraph()}
                  />
                )}
                {!data.graph.enabled ||
                (status?.graph.state === 'unavailable' && !hasBuiltGraph) ? (
                  <div className="memory-empty">
                    <strong>{t('desktop.graph.graphUnavailable')}</strong>
                    <p>
                      {status?.graph.reason === 'graph_native_inference_unsupported'
                        ? t('desktop.graph.noGraphModel')
                        : (labelFor(graphReasonHelp, status?.graph.reason) ??
                          t('desktop.graph.checkModel'))}{' '}
                      {t('desktop.graph.searchStillAvailable')}
                    </p>
                    <details className="ui-disclosure">
                      <summary>{t('desktop.graph.modelSource')}</summary>
                      <p>{t('desktop.graph.supportedModels')}</p>
                    </details>
                  </div>
                ) : !data.graph.nodes.length ? (
                  <div className="memory-empty memory-result-empty memory-graph-empty">
                    <Icon name="graph" />
                    <strong>{t(emptyGraph.title)}</strong>
                    <p>{t(emptyGraph.description)}</p>
                    {onBackToLibrary && !filteredGraph && !buildEmptyState && (
                      <button
                        type="button"
                        className="memory-toolbar-button"
                        onClick={onBackToLibrary}
                      >
                        {t('desktop.graph.backToLibrary')}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className={'memory-graph-workspace' + (selected ? ' with-detail' : '')}>
                    <div className="memory-graph-frame">
                      <div className="memory-graph-header">
                        <strong>{t('desktop.graph.relationshipGraph')}</strong>
                        <div className="memory-legend">
                          {Object.entries(types).map(([key, label]) => (
                            <span key={key} className={key.toLowerCase()}>
                              <i />
                              {t(label)}
                            </span>
                          ))}
                        </div>
                      </div>
                      <p className="memory-graph-help">{t('desktop.graph.instructions')}</p>
                      <GraphCanvas
                        graph={data.graph}
                        query={data.graphQuery}
                        onInspect={setDetail}
                      />
                    </div>
                    {selected && (
                      <aside
                        className="memory-graph-detail"
                        aria-label={t('desktop.graph.nodeDetails')}
                      >
                        <header>
                          <strong>{selected.name}</strong>
                          <button
                            aria-label={t('desktop.graph.closeNodeDetails')}
                            onClick={() => setDetail(null)}
                          >
                            ×
                          </button>
                        </header>
                        <p>
                          {labelFor(types, selected.type)} ·{' '}
                          {t('desktop.graph.factCount', { count: facts.length })}
                        </p>
                        {facts.map((fact) => (
                          <article key={fact.factId}>
                            <div className="memory-fact-tags">
                              <span>{labelFor(statuses, fact.status)}</span>
                              {fact.polarity !== 'affirmed' && (
                                <span>
                                  {fact.polarity === 'negated'
                                    ? t('desktop.graph.negated')
                                    : t('desktop.graph.uncertain')}
                                </span>
                              )}
                            </div>
                            <p>{fact.statement}</p>
                            {fact.condition && (
                              <p>
                                {t('desktop.graph.condition')}
                                {fact.condition}
                              </p>
                            )}
                            {fact.time ? (
                              <p>
                                {t('desktop.graph.time')}
                                {fact.time.literal}
                                {fact.time.range ? ' · ' + fact.time.range.from : ''}
                              </p>
                            ) : (
                              fact.mentionedAt && (
                                <p>
                                  {t('desktop.graph.mentionedAt')}
                                  {fact.mentionedAt.slice(0, 10)}
                                </p>
                              )
                            )}
                            {fact.causes?.map(
                              (id) =>
                                statements.has(id) && (
                                  <p key={id}>
                                    {t('desktop.graph.reason')}
                                    {statements.get(id)}
                                  </p>
                                ),
                            )}
                            {fact.quotes.map((quote, i) => (
                              <blockquote key={i}>{quote.text}</blockquote>
                            ))}
                            <button
                              className="memory-source"
                              onClick={() => void openDocument(fact.memoryId)}
                            >
                              {t('desktop.graph.viewSource')}
                              {fact.title ?? fact.source.id}
                            </button>
                          </article>
                        ))}
                      </aside>
                    )}
                  </div>
                )}
                {data.graph.hasMore && (
                  <p className="memory-notice">{t('desktop.graph.displayLimit')}</p>
                )}
              </>
            ) : (
              <div className="memory-resource-list">
                {data.list.items.length ? (
                  data.list.items.map((item) => (
                    <button
                      className="memory-library-item"
                      key={item.memoryId}
                      onClick={() => void openDocument(item.memoryId)}
                    >
                      <div>
                        <strong>{item.title || item.memoryId}</strong>
                        <span>{item.type ?? t('desktop.graph.uncategorized')}</span>
                      </div>
                      <p>{item.preview}</p>
                      <small>
                        {item.source.kind} ·{' '}
                        {t('desktop.graph.statusInline', {
                          status:
                            labelFor(indexNames, item.index.graph.state) ??
                            t('desktop.graph.unknown'),
                        })}{' '}
                        ·{' '}
                        {new Date(item.updatedAt).toLocaleString(desktopLanguage(), {
                          hour12: false,
                        })}
                      </small>
                      {item.index.graph.reason && (
                        <small>
                          {t('desktop.graph.status')}
                          {item.index.graph.reason}
                        </small>
                      )}
                    </button>
                  ))
                ) : (
                  <div className="memory-empty">{t('desktop.graph.noMatchingMemories')}</div>
                )}
                {data.list.nextCursor && (
                  <button disabled={loadingMore} onClick={() => void more()}>
                    {loadingMore ? (
                      <LoadingLabel>{t('desktop.graph.loading')}</LoadingLabel>
                    ) : (
                      t('desktop.graph.loadMore')
                    )}
                  </button>
                )}
              </div>
            )}
          </>
        )
      )}
      {opening && (
        <p role="status">
          <LoadingLabel>{t('desktop.graph.loadingSource')}</LoadingLabel>
        </p>
      )}
      {document && (
        <div className="memory-source-document">
          <header>
            <h3>{document.title || document.memoryId}</h3>
            <button
              onClick={() => {
                ++detailGeneration.current;
                setDocument(null);
              }}
              aria-label={t('desktop.graph.closeSource')}
            >
              ×
            </button>
          </header>
          <p>
            {document.type ?? t('desktop.graph.uncategorized')} · {document.source.kind}
            {t('desktop.graph.version')}
            {document.revision}
          </p>
          <MessageMarkdown text={document.content} />
        </div>
      )}
    </section>
  );
}
