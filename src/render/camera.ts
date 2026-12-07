import type { Ruleset } from '../engine/protocol';

export type Vec2 = { x: number; y: number };
export type WorldBounds = { width: number; height: number };
export type CameraMode = 'fit-world' | 'follow-local';

export type GameCameraSpec = {
  mode: CameraMode;
  /** World meters visible vertically when mode === 'follow-local' (default 14 m). */
  viewportWorldHeight?: number;
  /** Minimum world meters visible horizontally on narrow/portrait viewports when mode === 'follow-local'. */
  minViewportWorldWidth?: number;
  /** Smooth follow damping rate (1/s); 0 = rigid lock. */
  followDamping?: number;
  /** Gentle vertical damping when settling onto a new grounded elevation (1/s). */
  verticalFollowDamping?: number;
  /** Vertical deadzone half-height in meters so normal jumps do not bob the camera. */
  verticalDeadzoneMeters?: number;
  /** Vertical framing bias in meters (negative places player slightly below screen center for headroom). */
  verticalBiasMeters?: number;
  /** Optional look-ahead along facing/run direction in world meters. */
  lookAheadMeters?: number;
  /** Optional mouse edge-peek distance in world meters (only active near viewport edges). */
  edgePeekMeters?: number;
  /** Normalized inner viewport radius [0..1) where mouse movement does not shift camera (default 0.68). */
  edgePeekDeadzone?: number;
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
  const scaleByHeight = viewportHeight / Math.max(1, spec?.viewportWorldHeight ?? DEFAULT_FOLLOW_VIEWPORT_HEIGHT);
  const scaleByWidth = spec?.minViewportWorldWidth
    ? viewportWidth / Math.max(1, spec.minViewportWorldWidth)
    : Infinity;
  const baseScale =
    spec?.mode === 'follow-local'
      ? Math.min(scaleByHeight, scaleByWidth)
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
 * Computes a smooth camera peek offset that stays exactly (0, 0) while the pointer
 * is inside the central deadzone, and eases in only near viewport edges.
 */
export function computeEdgePeekOffset(
  pointerNorm: Vec2 | undefined,
  maxPeekMeters: number,
  deadzone = 0.68,
): Vec2 {
  if (!pointerNorm || !Number.isFinite(maxPeekMeters) || maxPeekMeters <= 0) {
    return { x: 0, y: 0 };
  }
  const dz = Math.max(0, Math.min(0.95, deadzone));
  const axis = (n: number) => {
    const abs = Math.abs(n);
    if (abs <= dz) return 0;
    const t = Math.min(1, (abs - dz) / (1 - dz));
    return Math.sign(n) * t * t * maxPeekMeters;
  };
  return { x: axis(pointerNorm.x), y: axis(pointerNorm.y) * 0.7 };
}

export type FollowTargetSample = {
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  facingDx?: number;
  aimDx?: number;
  aimDy?: number;
  anim?: { clip: string };
};

/**
 * Ergonomic follow-local camera step:
 * - Horizontal look-ahead follows facing/run direction (clamped cleanly for portrait screens).
 * - Mouse look-ahead only engages near screen edges (never jitters in center).
 * - Vertical deadzone suppresses jump bobbing and gently settles onto new grounded elevations.
 */
export function stepFollowCamera(
  current: Vec2 | undefined,
  player: FollowTargetSample,
  visibleWidth: number,
  dtSeconds: number,
  spec: GameCameraSpec,
  pointerNorm?: Vec2,
): Vec2 {
  const vx = player.vx ?? 0;
  const vy = player.vy ?? 0;
  const lookAhead = spec.lookAheadMeters ?? 0;
  const edgePeek = computeEdgePeekOffset(pointerNorm, spec.edgePeekMeters ?? 0, spec.edgePeekDeadzone ?? 0.68);
  const deadzone = spec.verticalDeadzoneMeters ?? 0;
  const biasY = spec.verticalBiasMeters ?? 0;

  let desiredX = player.x + edgePeek.x;
  let desiredY = player.y + biasY + edgePeek.y;

  if (lookAhead > 0) {
    if (deadzone > 0) {
      // Platformer horizontal framing: bias smoothly ahead of facing/run direction, never jump vy.
      const facing = Math.abs(vx) > 0.35 ? Math.sign(vx) : (player.facingDx !== undefined && Math.abs(player.facingDx) > 0.1 ? Math.sign(player.facingDx) : 1);
      const maxHorizontalAhead = visibleWidth > 0 ? Math.min(lookAhead, visibleWidth * 0.24) : lookAhead;
      desiredX = player.x + facing * maxHorizontalAhead + edgePeek.x;
    } else {
      const velMag = Math.hypot(vx, vy);
      if (velMag > 0.25) {
        const ahead = computeLookAheadTarget(player, { x: vx, y: vy }, lookAhead);
        desiredX = ahead.x + edgePeek.x;
        desiredY = ahead.y + biasY + edgePeek.y;
      }
    }
  }

  if (!current) {
    return { x: desiredX, y: desiredY };
  }

  const dt = Math.max(0, dtSeconds);
  const horizDamping = spec.followDamping ?? 0;
  const nextX = stepCameraFollow(current, { x: desiredX, y: current.y }, dt, horizDamping).x;

  if (deadzone <= 0) {
    const nextY = stepCameraFollow(current, { x: current.x, y: desiredY }, dt, horizDamping).y;
    return { x: nextX, y: nextY };
  }

  const baseTargetY = player.y + biasY;
  const airborneClip = player.anim?.clip === 'jump' || player.anim?.clip === 'fall';
  // Never treat the zero-velocity apex of a jump as landed/settled.
  const settled = !airborneClip && Math.abs(vy) < 0.05;
  const offsetFromCam = baseTargetY - current.y;
  const vertDamping = spec.verticalFollowDamping ?? Math.max(1.5, horizDamping * 0.42);
  let nextY = current.y;
  if (Math.abs(offsetFromCam) > deadzone) {
    // Track climbs gently so high double-jumps never jerk upward; track drops responsively.
    const edgeTargetY = baseTargetY - Math.sign(offsetFromCam) * deadzone + edgePeek.y;
    const edgeDamping = offsetFromCam < 0 ? vertDamping : horizDamping;
    nextY = stepCameraFollow(current, { x: current.x, y: edgeTargetY }, dt, edgeDamping).y;
  } else if (settled) {
    // Gently settle camera onto the new standing platform elevation without jerking.
    nextY = stepCameraFollow(current, { x: current.x, y: baseTargetY + edgePeek.y }, dt, vertDamping).y;
  } else if (Math.abs(edgePeek.y) > 0.01) {
    nextY = stepCameraFollow(current, { x: current.x, y: current.y + edgePeek.y * 0.35 }, dt, Math.max(2, horizDamping * 0.4)).y;
  }

  return { x: nextX, y: nextY };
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
