import type { Ruleset } from '../engine/protocol';

export type Vec2 = { x: number; y: number };
export type WorldBounds = { width: number; height: number };
export type CameraMode = 'fit-world' | 'follow-local';

export type GameCameraSpec = {
  mode: CameraMode;
  /** World meters visible vertically when mode === 'follow-local' (default 14 m). */
  viewportWorldHeight?: number;
  /** Smooth follow damping rate (1/s); 0 = rigid lock. */
  followDamping?: number;
  /** Optional look-ahead along aim/velocity in world meters. */
  lookAheadMeters?: number;
};

export const DEFAULT_FOLLOW_VIEWPORT_HEIGHT = 14;

export type CameraState = {
  x: number;
  y: number;
  zoom: number;
  scale: number;
  originX: number;
  originY: number;
  viewportWidth: number;
  viewportHeight: number;
};

export function createCameraState(
  rulesetOrBounds: Pick<Ruleset, 'arena'> | WorldBounds,
  viewportWidth: number,
  viewportHeight: number,
  target: Vec2 | undefined,
  zoom: number,
  spec?: GameCameraSpec,
): CameraState {
  const bounds: WorldBounds = 'arena' in rulesetOrBounds ? rulesetOrBounds.arena : rulesetOrBounds;
  const clampedZoom = Math.max(0.1, zoom);
  const baseScale =
    spec?.mode === 'follow-local'
      ? viewportHeight / Math.max(1, spec.viewportWorldHeight ?? DEFAULT_FOLLOW_VIEWPORT_HEIGHT)
      : Math.min(viewportWidth / (bounds.width + 4), viewportHeight / (bounds.height + 4));
  const scale = Math.max(0.001, baseScale * clampedZoom);
  const center = clampCameraCenter(bounds, viewportWidth, viewportHeight, scale, target ?? { x: 0, y: 0 });
  return {
    x: center.x,
    y: center.y,
    zoom,
    scale,
    originX: viewportWidth / 2 - center.x * scale,
    originY: viewportHeight / 2 - center.y * scale,
    viewportWidth,
    viewportHeight,
  };
}

export function computeLookAheadTarget(
  target: Vec2,
  direction: Vec2 | undefined,
  lookAheadMeters: number,
): Vec2 {
  if (!direction || !Number.isFinite(lookAheadMeters) || lookAheadMeters <= 0) {
    return { x: target.x, y: target.y };
  }
  const mag = Math.hypot(direction.x, direction.y);
  if (mag < 0.001) {
    return { x: target.x, y: target.y };
  }
  return {
    x: target.x + (direction.x / mag) * lookAheadMeters,
    y: target.y + (direction.y / mag) * lookAheadMeters,
  };
}

/**
 * Frame-rate-independent exponential camera follow smoothing.
 * When `current` is undefined or `followDamping <= 0`, snaps directly to `desired`.
 */
export function stepCameraFollow(
  current: Vec2 | undefined,
  desired: Vec2,
  dtSeconds: number,
  followDamping: number,
): Vec2 {
  if (!current || !Number.isFinite(followDamping) || followDamping <= 0) {
    return { x: desired.x, y: desired.y };
  }
  const dt = Math.max(0, dtSeconds);
  if (dt === 0) {
    return { x: current.x, y: current.y };
  }
  const alpha = 1 - Math.exp(-followDamping * dt);
  return {
    x: current.x + (desired.x - current.x) * alpha,
    y: current.y + (desired.y - current.y) * alpha,
  };
}

export function worldToViewport(camera: CameraState, x: number, y: number): Vec2 {
  return {
    x: camera.originX + x * camera.scale,
    y: camera.originY + y * camera.scale,
  };
}

export function viewportToWorld(camera: CameraState, x: number, y: number): Vec2 {
  return {
    x: (x - camera.originX) / camera.scale,
    y: (y - camera.originY) / camera.scale,
  };
}

export function isCircleVisible(camera: CameraState, x: number, y: number, radius: number, padding = 2): boolean {
  const screen = worldToViewport(camera, x, y);
  const scaledRadius = (radius + padding) * camera.scale;
  return (
    screen.x >= -scaledRadius &&
    screen.x <= camera.viewportWidth + scaledRadius &&
    screen.y >= -scaledRadius &&
    screen.y <= camera.viewportHeight + scaledRadius
  );
}

export function isRectVisible(
  camera: CameraState,
  x: number,
  y: number,
  halfWidth: number,
  halfHeight: number,
  padding = 1,
): boolean {
  const screen = worldToViewport(camera, x, y);
  const halfW = (halfWidth + padding) * camera.scale;
  const halfH = (halfHeight + padding) * camera.scale;
  return (
    screen.x + halfW >= 0 &&
    screen.x - halfW <= camera.viewportWidth &&
    screen.y + halfH >= 0 &&
    screen.y - halfH <= camera.viewportHeight
  );
}

function clampCameraCenter(bounds: WorldBounds, viewportWidth: number, viewportHeight: number, scale: number, target: Vec2): Vec2 {
  const visibleWidth = viewportWidth / scale;
  const visibleHeight = viewportHeight / scale;
  return {
    x: clampAxis(target.x, bounds.width, visibleWidth),
    y: clampAxis(target.y, bounds.height, visibleHeight),
  };
}

function clampAxis(value: number, worldSize: number, visibleSize: number): number {
  if (visibleSize >= worldSize) {
    return 0;
  }
  const halfRange = worldSize / 2 - visibleSize / 2;
  return Math.max(-halfRange, Math.min(halfRange, value));
}
