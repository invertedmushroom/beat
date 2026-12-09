import type { Vec2 } from '../../render/camera';
import { isDoorOpen, type PlatformerLevel, type Rect } from './levelSchema';
import type { NavDestination, NavSpan, PlatformerNavGraph } from './navGraph';
import { RIDER_CAPSULE_SEGMENT, RIDER_RADIUS } from './riderKinematics';

export type TapSurface = NavDestination & { span: NavSpan };

export function isTapNearSurface(surface: TapSurface | undefined, tap: Vec2): surface is TapSurface {
  return surface !== undefined && surface.standY - tap.y <= 1.25;
}

/** Range of t for which offset + t * direction lies between the two faces on this axis. */
function clipAxis(offset: number, direction: number, halfSize: number): [number, number] {
  if (Math.abs(direction) < 1e-10) {
    return Math.abs(offset) <= halfSize ? [-Infinity, Infinity] : [Infinity, -Infinity];
  }
  const a = (-halfSize - offset) / direction;
  const b = (halfSize - offset) / direction;
  return [Math.min(a, b), Math.max(a, b)];
}

function clipRect(origin: Vec2, delta: Vec2, rect: Rect, radius = 0, verticalSegment = 0): [number, number] {
  const dx = origin.x - rect.x;
  const dy = origin.y - rect.y;
  const cos = Math.cos(rect.angle ?? 0);
  const sin = Math.sin(rect.angle ?? 0);
  const padX = radius + Math.abs(sin) * verticalSegment;
  const padY = radius + Math.abs(cos) * verticalSegment;
  const [x0, x1] = clipAxis(dx * cos + dy * sin, delta.x * cos + delta.y * sin, rect.width / 2 + padX);
  const [y0, y1] = clipAxis(dy * cos - dx * sin, delta.y * cos - delta.x * sin, rect.height / 2 + padY);
  return [Math.max(x0, y0), Math.min(x1, y1)];
}

export function riderSweepsRect(from: Vec2, to: Vec2, rect: Rect): boolean {
  const [enter, leave] = clipRect(from, { x: to.x - from.x, y: to.y - from.y }, rect, RIDER_RADIUS, RIDER_CAPSULE_SEGMENT);
  return Math.max(0, enter) <= Math.min(1, leave);
}

function firstSurfaceInColumn(tap: Vec2, rects: readonly Rect[]): Rect | undefined {
  let first: Rect | undefined;
  let firstTop = Infinity;
  for (const rect of rects) {
    const [top, bottom] = clipRect(tap, { x: 0, y: 1 }, rect);
    if (bottom < 0 || top > bottom || top >= firstTop) continue;
    first = rect;
    firstTop = top;
  }
  return first;
}

export function projectTapToSurface(
  graph: PlatformerNavGraph, level: PlatformerLevel, tap: Vec2,
  switches: Readonly<Record<string, number>>, tick: number, broken?: Readonly<Record<string, number>>,
): TapSurface | undefined {
  const hit = firstSurfaceInColumn(tap, [
    ...level.hazards,
    ...level.doors.filter(door => !isDoorOpen(door, level, switches, tick)),
    ...(level.breakables ?? []).filter(block => broken?.[block.id] === undefined),
    ...level.bouncePads, ...level.oneWay, ...level.solids,
  ]);
  if (!hit) return undefined;
  const span = graph.spans.find(s => s.surfaceId === hit.id && tap.x >= s.minX && tap.x <= s.maxX);
  if (!span) return undefined;
  const closest = span.nodeIds.reduce((best, id) =>
    Math.abs(graph.nodes[id].x - tap.x) < Math.abs(graph.nodes[best].x - tap.x) ? id : best);
  const node = graph.nodes[closest];
  const standY = node.y + (tap.x - node.x) * Math.tan(hit.angle ?? 0);
  return { node, point: { x: tap.x, y: standY }, standY, span };
}
