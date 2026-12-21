"use client";

import type { KeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent, ReactNode } from "react";
import { memo, useId, useRef, useState } from "react";
import { footprintViewBox, upstreamArrowPoint } from "./contagion-graph-exposure";
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion";
import { DEPENDENCY_TYPE_PRESENTATION, gradeColor, graphNodeLabel } from "@/components/contagion-graph/contagion-graph-model";
import type { FocusMode, ResolvedLink } from "@/components/contagion-graph/contagion-graph-graph";
import {
  GRAPH_DIM_EDGE_OPACITY,
  GRAPH_DIM_NODE_OPACITY,
  GRAPH_EDGE_HOVER_OPACITY,
  GRAPH_EDGE_HOVER_STROKE_WIDTH,
  GRAPH_RIPPLE_HOP_4_EDGE_OPACITY,
  GRAPH_RIPPLE_HOP_4_OPACITY,
  GRAPH_RIPPLE_HOP_DELAY_MS,
} from "@/components/contagion-graph/contagion-graph-tokens";
import {
  HEIGHT,
  HUB_LABEL_FONT_SIZE,
  PAD,
  RING_WIDTH,
  WIDTH,
  type GraphNode,
  type HubTier,
} from "@/lib/contagion-layout";
import { formatCurrency } from "@shared/lib/format";
import type { CoinState } from "@shared/lib/coin-state";
import { coinStateToneClass, describeCoinState } from "@/components/coin-state-chip";
import type { useContagionGraphModel } from "@/components/contagion-graph/use-contagion-graph-model";
import { resolveCompactLogoSrc } from "@/lib/logo-variants";

type PositionMap = ReadonlyMap<string, { x: number; y: number }>;
type ContagionGraphModel = ReturnType<typeof useContagionGraphModel>;

const MIN_EDGE_DISPLAY_WEIGHT = 0.12;

/**
 * Raster token logos vary in resolution, so a node scaled up for a sparse detail
 * neighborhood can still expose soft legacy assets. Cap the drawn image at this
 * viewBox radius and let the grade-tinted disc carry the rest of the node. Vector
 * logos are exempt — they scale cleanly.
 */
const MAX_RASTER_LOGO_RADIUS = 46;

function resolveLogoRadius(logoUrl: string | undefined, innerR: number, logoZoom: number): number {
  const requested = innerR * logoZoom;
  if (!logoUrl || logoUrl.endsWith(".svg")) return requested;
  return Math.min(requested, MAX_RASTER_LOGO_RADIUS);
}

interface ContagionGraphSvgProps {
  graph: ContagionGraphModel;
  logos?: Record<string, string>;
  logoZoom?: number;
  nodeScale?: number;
  suppressHubLabels?: boolean;
  showTickerLabels?: boolean;
  bottomInsetFraction?: number;
  fillHeight?: boolean;
  deferHelp?: boolean;
  nodeTooltipEl: ReactNode;
  edgeTooltipEl: ReactNode;
}

interface EdgeRenderProps {
  link: ResolvedLink;
  positions: PositionMap;
  activeHoveredId: string | null;
  activeHoveredEdge: number | null;
  connectedEdges: Set<number>;
  edgeDistance: Map<number, number>;
  onMouseEnter: (edgeIndex: number) => void;
  onMouseLeave: () => void;
  arrowId: string;
  targetRadius: number;
  highlighted: boolean;
  revealHop: number | null;
  reducedMotion: boolean;
}

interface NodeRenderProps {
  node: GraphNode;
  /** The node's highest live exceptional state, drawn as an outer tone ring and named in its labels. */
  state: CoinState | null;
  position: { x: number; y: number };
  focusMode: FocusMode;
  logos?: Record<string, string>;
  activeHoveredId: string | null;
  focusedId: string | null;
  pinnedSelectionId: string | null;
  isPinnedPosition: boolean;
  connectedNodes: Set<string>;
  nodeDistance: Map<string, number>;
  tierById: ReadonlyMap<string, HubTier>;
  logoZoom: number;
  nodeScale: number;
  suppressHubLabels: boolean;
  showTickerLabels: boolean;
  onPointerDown: (event: PointerEvent<SVGGElement>, nodeId: string) => void;
  onKeyDown: (event: KeyboardEvent<SVGGElement>, nodeId: string) => void;
  onMouseEnter: (nodeId: string) => void;
  onMouseLeave: () => void;
  onFocus: (nodeId: string) => void;
  onBlur: () => void;
  onClick: (nodeId: string) => void;
  onDoubleClick: (nodeId: string) => void;
}

function ContagionGraphClipPaths({
  nodes,
  positions,
  nodeScale,
}: {
  nodes: GraphNode[];
  positions: PositionMap;
  nodeScale: number;
}) {
  return (
    <defs>
      {nodes.map((node) => {
        const pos = positions.get(node.id);
        if (!pos) return null;
        const innerR = Math.max(node.r * nodeScale - RING_WIDTH, 3);
        return (
          <clipPath key={node.id} id={`clip-n-${node.id}`}>
            <circle data-clip-node={node.id} cx={pos.x} cy={pos.y} r={innerR} />
          </clipPath>
        );
      })}
    </defs>
  );
}

function getEdgePresentation({
  link,
  activeHoveredId,
  activeHoveredEdge,
  connectedEdges,
  edgeDistance,
}: Pick<EdgeRenderProps, "link" | "activeHoveredId" | "activeHoveredEdge" | "connectedEdges" | "edgeDistance">) {
  const isEdgeDirectHovered = activeHoveredEdge === link.index;
  const isConnected = connectedEdges.has(link.index);
  const isNodeHovered = activeHoveredId !== null;
  const isHubEdge = link.srcTier > 0 || link.tgtTier > 0;
  const isCoreHubEdge = link.srcTier === 2 || link.tgtTier === 2;
  // Bounded-unknown basket edges carry a modeled weight of 0. Stroke geometry
  // floors at MIN_EDGE_DISPLAY_WEIGHT so an unsized relationship still reads as
  // a drawn edge; its dashed stroke is what marks the magnitude as unknown.
  const displayWeight = Math.max(link.weight, MIN_EDGE_DISPLAY_WEIGHT);
  const swBase = 1 + displayWeight * 5;
  const sw = swBase * (isCoreHubEdge ? 1.2 : isHubEdge ? 1.05 : 0.85);
  const soBase = 0.12 + displayWeight * (isHubEdge ? 0.52 : 0.34);
  const so = isCoreHubEdge ? Math.min(0.92, soBase + 0.14) : soBase;
  const defaultOpacity = isCoreHubEdge ? so : isHubEdge ? so * 0.82 : so * 0.46;
  const edgeHopDist = edgeDistance.get(link.index);
  const isHop4 = edgeHopDist === 4;
  const connectedRippleOpacity = isHop4
    ? GRAPH_RIPPLE_HOP_4_EDGE_OPACITY
    : Math.max(0.3, defaultOpacity * (1 - (edgeHopDist ?? 1) * 0.12));
  const edgeOpacity = isNodeHovered && !isConnected && !isEdgeDirectHovered
    ? GRAPH_DIM_EDGE_OPACITY
    : isEdgeDirectHovered
      ? GRAPH_EDGE_HOVER_OPACITY
      : isConnected
        ? connectedRippleOpacity
        : defaultOpacity;
  const edgeDelay = isNodeHovered && isConnected && edgeHopDist != null
    ? edgeHopDist * GRAPH_RIPPLE_HOP_DELAY_MS
    : 0;
  const useHoverStroke = isEdgeDirectHovered || (isNodeHovered && isConnected && !isHop4);
  const strokeWidth = useHoverStroke ? GRAPH_EDGE_HOVER_STROKE_WIDTH : sw;
  const strokeColor = useHoverStroke ? "var(--brand-accent)" : DEPENDENCY_TYPE_PRESENTATION[link.type].color;

  return {
    edgeOpacity,
    edgeDelay,
    strokeWidth,
    strokeColor,
  };
}

const ContagionGraphEdge = memo(function ContagionGraphEdge({
  link,
  positions,
  activeHoveredId,
  activeHoveredEdge,
  connectedEdges,
  edgeDistance,
  onMouseEnter,
  arrowId,
  targetRadius,
  highlighted,
  revealHop,
  reducedMotion,
  onMouseLeave,
}: EdgeRenderProps) {
  const posA = positions.get(link.srcId);
  const posB = positions.get(link.tgtId);
  if (!posA || !posB) return null;

  const { edgeOpacity, edgeDelay, strokeWidth, strokeColor } = getEdgePresentation({
    link,
    activeHoveredId,
    activeHoveredEdge,
    connectedEdges,
    edgeDistance,
  });
  const arrowTip = upstreamArrowPoint(posA, posB, targetRadius);

  return (
    <g key={`${link.srcId}-${link.tgtId}-${link.index}`} data-edge-source={link.srcId} data-edge-target={link.tgtId} data-target-radius={targetRadius} data-exposure-edge={revealHop !== null || undefined} className={revealHop !== null ? "graph-exposure-halo" : undefined} style={revealHop !== null ? { animation: reducedMotion ? "none" : undefined, animationDelay: `${revealHop * GRAPH_RIPPLE_HOP_DELAY_MS}ms` } : undefined}>
      <line
        x1={posA.x} y1={posA.y} x2={posB.x} y2={posB.y}
        stroke="transparent" strokeWidth={14}
        style={{ cursor: "pointer" }}
        onMouseEnter={() => onMouseEnter(link.index)}
        onMouseLeave={onMouseLeave}
      />
      <line
        x1={posA.x} y1={posA.y} x2={arrowTip.x} y2={arrowTip.y}
        markerEnd={`url(#${arrowId})`}
        data-upstream-id={link.tgtId}
        data-highlighted-path={highlighted || undefined}
        stroke={highlighted ? "var(--brand-accent)" : strokeColor}
        strokeWidth={highlighted ? Math.max(3, strokeWidth) : strokeWidth}
        opacity={highlighted ? 1 : edgeOpacity}
        strokeDasharray={DEPENDENCY_TYPE_PRESENTATION[link.type].dash}
        pointerEvents="none"
        style={{
          transition: `opacity 200ms var(--motion-ease-standard) ${edgeDelay}ms, stroke-width 160ms var(--motion-ease-standard), stroke 200ms var(--motion-ease-standard)`,
        }}
      />
    </g>
  );
}, (previous, next) => {
  const id = next.link.index;
  return previous.link === next.link
    && previous.positions.get(next.link.srcId) === next.positions.get(next.link.srcId)
    && previous.positions.get(next.link.tgtId) === next.positions.get(next.link.tgtId)
    && (previous.activeHoveredId === null) === (next.activeHoveredId === null)
    && (previous.activeHoveredEdge === id) === (next.activeHoveredEdge === id)
    && previous.connectedEdges.has(id) === next.connectedEdges.has(id)
    && previous.edgeDistance.get(id) === next.edgeDistance.get(id)
    && previous.onMouseEnter === next.onMouseEnter && previous.onMouseLeave === next.onMouseLeave
    && previous.arrowId === next.arrowId && previous.targetRadius === next.targetRadius
    && previous.highlighted === next.highlighted && previous.revealHop === next.revealHop
    && previous.reducedMotion === next.reducedMotion;
});

function getNodePresentation({
  node,
  activeHoveredId,
  connectedNodes,
  nodeDistance,
  tierById,
}: Pick<NodeRenderProps, "node" | "activeHoveredId" | "connectedNodes" | "nodeDistance" | "tierById">) {
  const isHovered = activeHoveredId === node.id;
  const isNodeDimmed = activeHoveredId !== null && activeHoveredId !== node.id && !connectedNodes.has(node.id);
  const tier = tierById.get(node.id) ?? 0;
  const isHub = tier > 0;
  const isCoreHub = tier === 2;
  const color = gradeColor(node.grade);
  const hopDist = nodeDistance.get(node.id);
  const isInRipple = activeHoveredId !== null && hopDist != null && hopDist > 0;
  const nodeDelay = isInRipple && hopDist != null ? hopDist * GRAPH_RIPPLE_HOP_DELAY_MS : 0;
  const isHop4 = hopDist === 4;
  const rippleOpacity = isHop4
    ? GRAPH_RIPPLE_HOP_4_OPACITY
    : Math.max(0.6, 0.95 - ((hopDist ?? 1) - 1) * 0.08);
  const nodeOpacity = isNodeDimmed
    ? GRAPH_DIM_NODE_OPACITY
    : isHovered
      ? 1
      : isInRipple
        ? rippleOpacity
        : 0.85;

  return { isHovered, isHub, isCoreHub, color, nodeDelay, nodeOpacity };
}

const ContagionGraphNode = memo(function ContagionGraphNode({
  node,
  state,
  position,
  focusMode,
  logos,
  activeHoveredId,
  focusedId,
  pinnedSelectionId,
  isPinnedPosition,
  connectedNodes,
  nodeDistance,
  tierById,
  logoZoom,
  nodeScale,
  suppressHubLabels,
  showTickerLabels,
  onPointerDown,
  onKeyDown,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
  onClick,
  onDoubleClick,
}: NodeRenderProps) {
  const logoUrl = logos?.[node.id];
  const visualR = node.r * nodeScale;
  const innerR = Math.max(visualR - RING_WIDTH, 3);
  const { isHovered, isHub, isCoreHub, color, nodeDelay, nodeOpacity } = getNodePresentation({
    node,
    activeHoveredId,
    connectedNodes,
    nodeDistance,
    tierById,
  });

  const nodeCursor = isPinnedPosition ? "default" : focusMode === "neighborhood" ? "pointer" : "grab";
  const logoR = resolveLogoRadius(logoUrl, innerR, logoZoom);
  const shouldRenderLabel = showTickerLabels || (!suppressHubLabels && isHub);
  const tickerFontSize = HUB_LABEL_FONT_SIZE * nodeScale;
  const labelGap = showTickerLabels ? tickerFontSize * 0.7 : isCoreHub ? 12 : 10;
  const labelY = Math.max(PAD + 10, Math.min(HEIGHT - PAD - 2, position.y + visualR + labelGap));
  const stateText = state ? describeCoinState(state) : null;
  const baseLabel = showTickerLabels ? graphNodeLabel(node) : `${graphNodeLabel(node)} · ${node.grade === null ? "Pipeline gap" : node.grade}`;
  const labelText = stateText ? `${baseLabel} · ${stateText.label}` : baseLabel;
  return (
    <g
      key={node.id}
      tabIndex={0}
      data-node-id={node.id}
      data-pinned={isPinnedPosition ? "true" : undefined}
      role="button"
      data-chart-mark=""
      aria-label={`${graphNodeLabel(node)}, ${node.grade === null ? "Pipeline gap" : `Grade ${node.grade}`}, ${node.mcap === null ? "mcap n/a" : `market cap ${formatCurrency(node.mcap)}`}${stateText ? `, ${stateText.label}${stateText.detail ? `: ${stateText.detail}` : ""}` : ""}${pinnedSelectionId === node.id ? ", Selected" : ", Trace"}${isPinnedPosition ? ", Pinned position" : ""}`}
      style={{ cursor: nodeCursor }}
      onPointerDown={(event) => onPointerDown(event, node.id)}
      onMouseEnter={() => onMouseEnter(node.id)}
      onMouseLeave={onMouseLeave}
      onFocus={() => onFocus(node.id)}
      onBlur={onBlur}
      onKeyDown={(event) => onKeyDown(event, node.id)}
      onClick={() => onClick(node.id)}
      onDoubleClick={() => onDoubleClick(node.id)}
    >
      <circle
        cx={position.x}
        cy={position.y}
        r={visualR}
        fill={logoUrl ? "var(--color-card, #f8f9fa)" : color}
        fillOpacity={logoUrl ? 1 : 0.6}
        stroke={color}
        strokeWidth={RING_WIDTH + (isCoreHub ? 1.2 : isHub ? 0.8 : 0)}
        opacity={nodeOpacity}
        style={{
          transition: `opacity 200ms var(--motion-ease-standard) ${nodeDelay}ms`,
        }}
      />

      {isCoreHub && (
        <circle
          cx={position.x}
          cy={position.y}
          r={visualR + 2.5 * nodeScale}
          fill="none"
          stroke={color}
          strokeWidth={1.4}
          opacity={0.55}
        />
      )}

      {state && (
        <circle
          data-state-ring={state.kind}
          cx={position.x}
          cy={position.y}
          r={visualR + 5 * nodeScale}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          className={coinStateToneClass(state, "text")}
          opacity={nodeOpacity}
          pointerEvents="none"
        />
      )}

      {isPinnedPosition && (
        <circle
          cx={position.x}
          cy={position.y}
          r={Math.max(visualR - RING_WIDTH - 2, 3)}
          fill="none"
          stroke="var(--brand-accent)"
          strokeWidth={0.9}
          strokeDasharray="2 2"
          opacity={0.75}
          pointerEvents="none"
        />
      )}

      {logoUrl ? (
        <image
          href={resolveCompactLogoSrc(logoUrl, logoR * 2)}
          x={position.x - logoR}
          y={position.y - logoR}
          width={logoR * 2}
          height={logoR * 2}
          clipPath={`url(#clip-n-${node.id})`}
          preserveAspectRatio="xMidYMid slice"
          pointerEvents="none"
        />
      ) : (
        (node.r >= 12 && (isHovered || isHub)) && (
          <text
            x={position.x}
            y={position.y + 1}
            textAnchor="middle"
            dominantBaseline="central"
            fill="currentColor"
            fontSize={Math.max(10, Math.min(11, node.r * 0.65))}
            fontWeight={600}
            pointerEvents="none"
          >
            {node.symbol.length > 5 ? node.symbol.slice(0, 4) : node.symbol}
          </text>
        )
      )}

      {(isHovered || focusedId === node.id || pinnedSelectionId === node.id) && (
        <circle
          cx={position.x}
          cy={position.y}
          r={visualR + (focusedId === node.id ? 3 : 2) * nodeScale}
          fill="none"
          stroke={
            focusedId === node.id
              ? "var(--color-ring)"
              : pinnedSelectionId === node.id && !isHovered
                ? "var(--brand-accent)"
                : "currentColor"
          }
          strokeWidth={focusedId === node.id ? 2 : 1.5}
          strokeDasharray={focusedId === node.id ? "4 2" : undefined}
          opacity={focusedId === node.id ? 0.6 : pinnedSelectionId === node.id && !isHovered ? 0.85 : 0.6}
        />
      )}

      {shouldRenderLabel && (
        <text
          x={position.x}
          y={labelY}
          textAnchor="middle"
          fill="currentColor"
          fontSize={showTickerLabels ? tickerFontSize : isCoreHub ? HUB_LABEL_FONT_SIZE : HUB_LABEL_FONT_SIZE - 1}
          fontWeight={isCoreHub ? 700 : 600}
          stroke="var(--color-card, #f8f9fa)"
          strokeWidth={2.4}
          paintOrder="stroke"
          pointerEvents="none"
        >
          {labelText}
        </text>
      )}
    </g>
  );
}, (previous, next) => {
  const id = next.node.id;
  return previous.node === next.node && previous.state === next.state && previous.position === next.position
    && previous.focusMode === next.focusMode && previous.logos === next.logos
    && (previous.activeHoveredId === null) === (next.activeHoveredId === null)
    && (previous.activeHoveredId === id) === (next.activeHoveredId === id)
    && (previous.focusedId === id) === (next.focusedId === id)
    && (previous.pinnedSelectionId === id) === (next.pinnedSelectionId === id)
    && previous.isPinnedPosition === next.isPinnedPosition
    && previous.connectedNodes.has(id) === next.connectedNodes.has(id)
    && previous.nodeDistance.get(id) === next.nodeDistance.get(id)
    && previous.tierById.get(id) === next.tierById.get(id)
    && previous.logoZoom === next.logoZoom && previous.nodeScale === next.nodeScale
    && previous.suppressHubLabels === next.suppressHubLabels && previous.showTickerLabels === next.showTickerLabels
    && previous.onPointerDown === next.onPointerDown && previous.onKeyDown === next.onKeyDown
    && previous.onMouseEnter === next.onMouseEnter && previous.onMouseLeave === next.onMouseLeave
    && previous.onFocus === next.onFocus && previous.onBlur === next.onBlur
    && previous.onClick === next.onClick && previous.onDoubleClick === next.onDoubleClick;
});

export function ContagionGraphSvg({
  graph,
  logos,
  logoZoom = 1,
  nodeScale = 1,
  suppressHubLabels = false,
  showTickerLabels = false,
  bottomInsetFraction = 0,
  fillHeight = false,
  deferHelp = false,
  nodeTooltipEl,
  edgeTooltipEl,
}: ContagionGraphSvgProps) {
  const {
    nodes,
    canvasLinks,
    visibleNodeIds,
    positions,
    dragId,
    focusMode,
    supernodeState,
    activeHoveredId,
    activeHoveredEdge,
    focusedId,
    pinnedSelectionId,
    pinnedNodeIds,
    connectedNodes,
    connectedEdges,
    nodeDistance,
    edgeDistance,
  } = graph;
  const instanceId = useId().replace(/:/g, "");
  const reducedMotion = usePrefersReducedMotion();
  const arrowId = `upstream-arrow-${instanceId}`;
  const hatchId = `unknown-supply-${instanceId}`;
  const fitBox = footprintViewBox(nodes, positions, graph.exposureOverlay ? graph.exposureNodeIds : visibleNodeIds, { nodeScale, bottomInsetFraction });
  // Manual viewport survives coordinate updates. Only membership/root changes release it.
  const fitIdentity = JSON.stringify([
    [...(graph.exposureOverlay?.roots ?? [])].sort(),
    [...(graph.exposureOverlay?.rows.keys() ?? [])].sort(),
    [...visibleNodeIds].sort(),
  ]);
  const [viewport, setViewport] = useState<{ identity: string; box: string } | null>(null);
  const viewBox = viewport?.identity === fitIdentity ? viewport.box : fitBox;
  const pan = useRef<{ x: number; y: number; box: number[]; pointerId: number } | null>(null);
  const panMoved = useRef(false);
  const zoom = (factor: number) => {
    const [x, y, width, height] = viewBox.split(" ").map(Number);
    const w = Math.max(WIDTH / 4, Math.min(WIDTH * 3, width * factor));
    const h = height * w / width;
    setViewport({ identity: fitIdentity, box: `${x + (width - w) / 2} ${y + (height - h) / 2} ${w} ${h}` });
  };
  const handleSvgClick = (event: ReactMouseEvent<SVGSVGElement>) => {
    if (panMoved.current) { panMoved.current = false; return; }
    if (event.target === event.currentTarget) graph.handleClearSelection();
  };
  return (
    <>
    <div className="flex flex-wrap items-center gap-2 px-2 py-1">
      <button type="button" className="pharos-focus-ring min-h-11 min-w-11 rounded-sm border px-3 text-xs" onClick={() => setViewport(null)}>Fit</button>
      <button type="button" aria-label="Zoom in" className="pharos-focus-ring min-h-11 min-w-11 rounded-sm border px-3 text-xs" onClick={() => zoom(0.8)}>Zoom in</button>
      <button type="button" aria-label="Zoom out" className="pharos-focus-ring min-h-11 min-w-11 rounded-sm border px-3 text-xs" onClick={() => zoom(1.25)}>Zoom out</button>
      {!deferHelp ? <p className="text-xs text-muted-foreground">Drag the background to pan. Tap a coin to select. Mouse-drag a coin to pin it.</p> : null}
    </div>
    <svg
      viewBox={viewBox}
      className={fillHeight ? "block aspect-[4/3] max-h-[28rem] w-full lg:h-full" : "block aspect-[4/3] w-full"}
      style={{ cursor: dragId ? "grabbing" : "default", touchAction: "none", aspectRatio: `${WIDTH} / ${HEIGHT}` }}
      onPointerDown={event => {
        if ((event.target as Element).closest("[data-node-id]")) return;
        pan.current = { x: event.clientX, y: event.clientY, box: viewBox.split(" ").map(Number), pointerId: event.pointerId };
        panMoved.current = false;
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={event => {
        if (!pan.current) { graph.handlePointerMove(event); return; }
        const rect = event.currentTarget.getBoundingClientRect();
        const [x, y, w, h] = pan.current.box;
        const scale = Math.max(w / rect.width, h / rect.height);
        if (Math.hypot(event.clientX - pan.current.x, event.clientY - pan.current.y) > 4) panMoved.current = true;
        setViewport({ identity: fitIdentity, box: `${x - (event.clientX - pan.current.x) * scale} ${y - (event.clientY - pan.current.y) * scale} ${w} ${h}` });
      }}
      onPointerUp={() => { pan.current = null; graph.handlePointerUp(); }}
      onPointerCancel={() => { pan.current = null; graph.handlePointerCancel(); }}
      onClick={handleSvgClick}
    >
      <ContagionGraphClipPaths nodes={nodes} positions={positions} nodeScale={nodeScale} />
      <defs>
        <marker id={arrowId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto" markerUnits="userSpaceOnUse">
          <path d="M0 0 L8 4 L0 8 Z" fill="var(--color-muted-foreground)" opacity="0.65" />
        </marker>
        <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse">
          <path d="M-1 1 L1 -1 M0 6 L6 0 M5 7 L7 5" stroke="currentColor" strokeWidth="1.5" />
        </pattern>
      </defs>

      {canvasLinks.map((link) => (
        <ContagionGraphEdge
          key={`${link.srcId}-${link.tgtId}-${link.index}`}
          link={link}
          positions={positions}
          activeHoveredId={activeHoveredId}
          activeHoveredEdge={activeHoveredEdge}
          connectedEdges={connectedEdges}
          edgeDistance={edgeDistance}
          arrowId={arrowId}
          targetRadius={(graph.nodeMap.get(link.tgtId)?.r ?? 8) * nodeScale}
          highlighted={graph.highlightedPathEdges.has(`${link.srcId}\0${link.tgtId}`)}
          revealHop={graph.exposureOverlay ? graph.exposureOverlay.rows.get(link.srcId)?.minHop ?? 0 : null}
          reducedMotion={reducedMotion}
          onMouseEnter={graph.handleEdgeMouseEnter}
          onMouseLeave={graph.handleEdgeMouseLeave}
        />
      ))}

      {nodes.filter((node) => visibleNodeIds.has(node.id)).map((node) => {
        const position = positions.get(node.id);
        if (!position) return null;
        return (
          <g key={node.id} data-drag-node={node.id} className={graph.exposureNodeIds.has(node.id) ? "graph-exposure-halo" : undefined} style={graph.exposureNodeIds.has(node.id) ? { animation: reducedMotion ? "none" : undefined, animationDelay: `${(graph.exposureOverlay?.rows.get(node.id)?.minHop ?? 0) * GRAPH_RIPPLE_HOP_DELAY_MS}ms` } : undefined}>
          {graph.exposureNodeIds.has(node.id) && (
            <circle
              data-exposure-halo={node.id}
              data-min-hop={graph.exposureOverlay?.rows.get(node.id)?.minHop ?? 0}
              data-unknown-supply={graph.exposureOverlay?.rows.get(node.id)?.exposureUsd === null || undefined}
              cx={position.x} cy={position.y} r={node.r * nodeScale + 8}
              fill={graph.exposureOverlay?.rows.get(node.id)?.exposureUsd === null ? `url(#${hatchId})` : "none"}
              stroke="var(--brand-accent)" strokeWidth={3}
              strokeDasharray={graph.exposureOverlay?.roots.includes(node.id) ? undefined : "4 2"}
              pointerEvents="none"
            />
          )}
          <ContagionGraphNode
            key={node.id}
            node={node}
            state={graph.coinStates.get(node.id)?.[0] ?? null}
            position={position}
            focusMode={focusMode}
            logos={logos}
            activeHoveredId={activeHoveredId}
            focusedId={focusedId}
            pinnedSelectionId={pinnedSelectionId}
            isPinnedPosition={pinnedNodeIds.has(node.id)}
            connectedNodes={connectedNodes}
            nodeDistance={nodeDistance}
            tierById={supernodeState.tierById}
            logoZoom={logoZoom}
            nodeScale={nodeScale}
            suppressHubLabels={suppressHubLabels}
            showTickerLabels={showTickerLabels}
            onPointerDown={graph.handlePointerDown}
            onKeyDown={graph.handleNodeKeyDown}
            onMouseEnter={graph.handleNodeMouseEnter}
            onMouseLeave={graph.handleNodeMouseLeave}
            onFocus={graph.handleNodeFocus}
            onBlur={graph.handleNodeBlur}
            onClick={graph.handleNodeClick}
            onDoubleClick={graph.handleNodeDoubleClick}
          />
          </g>
        );
      })}

      {nodeTooltipEl}
      {edgeTooltipEl}
    </svg>
    </>
  );
}
