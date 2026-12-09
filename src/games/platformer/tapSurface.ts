import type { Vec2 } from '../../render/camera';
import { isDoorOpen, type PlatformerLevel, type Rect } from './levelSchema';
import type { NavDestination, PlatformerNavGraph } from './navGraph';

/** Range of t for which offset + t * direction lies between the two faces on this axis. */
function clipAxis(offset: number, direction: number, halfSize: number): [number, number] {
  if (Math.abs(direction) < 1e-10) {
    return Math.abs(offset) <= halfSize ? [-Infinity, Infinity] : [Infinity, -Infinity];
  }
  const a = (-halfSize - offset) / direction;
  const b = (halfSize - offset) / direction;
  return [Math.min(a, b), Math.max(a, b)];
}

function firstSurfaceInColumn(tap: Vec2, rects: readonly Rect[]): Rect | undefined {
  let first: Rect | undefined;
  let firstTop = Infinity;
  for (const rect of rects) {
    const dx = tap.x - rect.x;
    const cos = Math.cos(rect.angle ?? 0);
    const sin = Math.sin(rect.angle ?? 0);
    const [left, right] = clipAxis(dx * cos, sin, rect.width / 2);
    const [above, below] = clipAxis(-dx * sin, cos, rect.height / 2);
    const top = rect.y + Math.max(left, above);
    const bottom = rect.y + Math.min(right, below);
    if (bottom < tap.y || top > bottom || top >= firstTop) continue;
    first = rect;
    firstTop = top;
  }
  return first;
}

export function projectTapToSurface(
  graph: PlatformerNavGraph, level: PlatformerLevel, tap: Vec2,
  switches: Readonly<Record<string, number>>, tick: number, broken?: Readonly<Record<string, number>>,
): NavDestination | undefined {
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
  return { node, point: { x: tap.x, y: standY }, standY };
}
