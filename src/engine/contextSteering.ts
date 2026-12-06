/**
 * Deterministic 16-slot radial Context Steering + quadratic intercept lead math.
 * Pure TypeScript with zero DOM/Rapier dependencies so both Arena Classic and
 * Platformer can share it inside the authoritative Web Worker and headless tests.
 */

export const CONTEXT_SLOTS = 16;

export type Vec2 = { x: number; y: number };

export const CONTEXT_DIRS: ReadonlyArray<Vec2> = Array.from({ length: CONTEXT_SLOTS }, (_, i) => {
  const angle = (2 * Math.PI * i) / CONTEXT_SLOTS;
  return { x: Math.cos(angle), y: Math.sin(angle) };
});

export type ContextSteeringOptions = {
  /** Temporal hysteresis blend factor in (0, 1]. Higher reacts faster; lower smooths jitter. Default 0.65. */
  hysteresis?: number;
  /** Slots with danger strictly greater than this threshold are masked out. Default 0.7. */
  dangerThreshold?: number;
  /** Minimum surviving interest required to emit a non-zero heading. Default 0.05. */
  minInterest?: number;
};

export type ContextMap = {
  readonly interest: Float64Array;
  readonly danger: Float64Array;
};

export function createContextMap(): ContextMap {
  return {
    interest: new Float64Array(CONTEXT_SLOTS),
    danger: new Float64Array(CONTEXT_SLOTS),
  };
}

export function clearContextMap(map: ContextMap): void {
  map.interest.fill(0);
  map.danger.fill(0);
}

/** Element-wise max write of a directional interest lobe into the 16-slot map. */
export function writeDirectionalInterest(
  map: ContextMap,
  dirX: number,
  dirY: number,
  weight = 1,
  sharpness = 1,
): void {
  const len = Math.hypot(dirX, dirY);
  if (len < 1e-6 || weight <= 0) return;
  const nx = dirX / len;
  const ny = dirY / len;
  for (let i = 0; i < CONTEXT_SLOTS; i++) {
    const dot = CONTEXT_DIRS[i].x * nx + CONTEXT_DIRS[i].y * ny;
    if (dot <= 0) continue;
    const score = weight * (sharpness === 1 ? dot : Math.pow(dot, sharpness));
    if (score > map.interest[i]) map.interest[i] = Math.min(1, score);
  }
}

/**
 * Strafe/orbit interest peaked perpendicular to a target vector (useful for kiting
 * and hovering sentinels maintaining standoff spacing).
 */
export function writeStrafeInterest(
  map: ContextMap,
  toTargetX: number,
  toTargetY: number,
  weight = 0.65,
  preferSign: -1 | 0 | 1 = 0,
): void {
  const len = Math.hypot(toTargetX, toTargetY);
  if (len < 1e-6 || weight <= 0) return;
  const nx = toTargetX / len;
  const ny = toTargetY / len;
  for (let i = 0; i < CONTEXT_SLOTS; i++) {
    const d = CONTEXT_DIRS[i];
    const dot = d.x * nx + d.y * ny;
    const cross = nx * d.y - ny * d.x;
    if (preferSign !== 0 && cross * preferSign < 0) continue;
    const score = weight * (1 - Math.abs(dot));
    if (score > map.interest[i]) map.interest[i] = Math.min(1, score);
  }
}

/** Element-wise max write of a directional danger lobe (obstacle, wall, pit, or threat). */
export function writeDirectionalDanger(
  map: ContextMap,
  dirX: number,
  dirY: number,
  severity: number,
  spread = 0.15,
): void {
  const len = Math.hypot(dirX, dirY);
  if (len < 1e-6 || severity <= 0) return;
  const nx = dirX / len;
  const ny = dirY / len;
  const clamped = Math.min(1, severity);
  for (let i = 0; i < CONTEXT_SLOTS; i++) {
    const dot = CONTEXT_DIRS[i].x * nx + CONTEXT_DIRS[i].y * ny;
    if (dot <= -spread) continue;
    const factor = Math.max(0, Math.min(1, (dot + spread) / (1 + spread)));
    const score = clamped * factor;
    if (score > map.danger[i]) map.danger[i] = score;
  }
}

/**
 * Projects a moving threat (projectile or thrown crate) into the Danger Map when
 * its trajectory passes near the agent within `horizonSeconds`.
 */
export function writeThreatCorridorDanger(
  map: ContextMap,
  agentPos: Vec2,
  threatPos: Vec2,
  threatVel: Vec2,
  clearanceRadius: number,
  horizonSeconds = 0.9,
): void {
  const speedSq = threatVel.x * threatVel.x + threatVel.y * threatVel.y;
  if (speedSq < 0.25) return;
  const relX = agentPos.x - threatPos.x;
  const relY = agentPos.y - threatPos.y;
  const tClosest = (relX * threatVel.x + relY * threatVel.y) / speedSq;
  if (tClosest < -0.05 || tClosest > horizonSeconds) return;
  const tClamped = Math.max(0, tClosest);
  const closestX = threatPos.x + threatVel.x * tClamped;
  const closestY = threatPos.y + threatVel.y * tClamped;
  const missDist = Math.hypot(agentPos.x - closestX, agentPos.y - closestY);
  if (missDist > clearanceRadius) return;

  const urgency = (1 - missDist / clearanceRadius) * (1 - tClamped / (horizonSeconds * 1.25));
  // Mark both moving toward the threat origin and along its travel line as dangerous.
  writeDirectionalDanger(map, threatPos.x - agentPos.x, threatPos.y - agentPos.y, Math.min(1, 0.55 + urgency * 0.5), 0.2);
  writeDirectionalDanger(map, threatVel.x, threatVel.y, Math.min(0.95, 0.45 + urgency * 0.45), 0.1);
  // Encourage sidestepping perpendicular away from the closest point on the corridor.
  const awayX = agentPos.x - closestX;
  const awayY = agentPos.y - closestY;
  const awayLen = Math.hypot(awayX, awayY);
  if (awayLen > 0.05) {
    writeDirectionalInterest(map, awayX / awayLen, awayY / awayLen, Math.min(0.95, 0.5 + urgency * 0.5), 1.5);
  } else {
    const speed = Math.sqrt(speedSq);
    writeDirectionalInterest(map, -threatVel.y / speed, threatVel.x / speed, 0.85, 1.5);
  }
}

/**
 * Resolves a continuous unit heading from Interest & Danger maps using:
 * 1) 1D Gaussian spatial filter (w0=0.5, w1=0.25)
 * 2) Temporal hysteresis blend against previous memory (optional)
 * 3) Danger masking (D[i] <= dangerThreshold), with safe-fallback to least-dangerous slot
 * 4) Parabolic sub-slot interpolation around winning slot k*
 */
export function resolveContextHeading(
  map: ContextMap,
  previousInterest?: Float64Array,
  options: ContextSteeringOptions = {},
): Vec2 | undefined {
  const alpha = options.hysteresis ?? 0.65;
  const threshold = options.dangerThreshold ?? 0.7;
  const minInterest = options.minInterest ?? 0.05;

  const smoothed = new Float64Array(CONTEXT_SLOTS);
  for (let i = 0; i < CONTEXT_SLOTS; i++) {
    const prev = map.interest[(i + CONTEXT_SLOTS - 1) % CONTEXT_SLOTS];
    const next = map.interest[(i + 1) % CONTEXT_SLOTS];
    const g = 0.5 * map.interest[i] + 0.25 * (prev + next);
    const blended = previousInterest ? alpha * g + (1 - alpha) * previousInterest[i] : g;
    smoothed[i] = blended;
  }
  if (previousInterest) previousInterest.set(smoothed);

  const masked = new Float64Array(CONTEXT_SLOTS);
  let bestIndex = -1;
  let bestScore = -1;
  for (let i = 0; i < CONTEXT_SLOTS; i++) {
    const danger = map.danger[i];
    if (danger > threshold) {
      masked[i] = 0;
      continue;
    }
    // Softly attenuate high-but-passable danger slots while hard-masking > threshold.
    const score = smoothed[i] * (1 - danger * 0.55);
    masked[i] = score;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }

  // Fallback if every slot is above threshold: escape toward the least dangerous slot.
  if (bestIndex < 0 || bestScore < minInterest) {
    let safestIndex = -1;
    let lowestDanger = Infinity;
    let maxDanger = 0;
    for (let i = 0; i < CONTEXT_SLOTS; i++) {
      const d = map.danger[i];
      if (d > maxDanger) maxDanger = d;
      if (d < lowestDanger) {
        lowestDanger = d;
        safestIndex = i;
      }
    }
    if (maxDanger > threshold && safestIndex >= 0 && lowestDanger < maxDanger - 0.05) {
      return { ...CONTEXT_DIRS[safestIndex] };
    }
    return undefined;
  }

  // Parabolic sub-slot interpolation for smooth continuous heading.
  const yPrev = masked[(bestIndex + CONTEXT_SLOTS - 1) % CONTEXT_SLOTS];
  const yCurr = masked[bestIndex];
  const yNext = masked[(bestIndex + 1) % CONTEXT_SLOTS];
  const denom = 2 * (yPrev - 2 * yCurr + yNext);
  const deltaK = Math.abs(denom) > 1e-6 ? Math.max(-0.5, Math.min(0.5, (yPrev - yNext) / denom)) : 0;
  const theta = (2 * Math.PI * (bestIndex + deltaK)) / CONTEXT_SLOTS;
  return { x: Math.cos(theta), y: Math.sin(theta) };
}

/**
 * Exact quadratic intercept solver: ||(p_t - p_0) + v_t * t||^2 = (v_p * t)^2.
 * Returns a unit aim vector leading a moving target, falling back cleanly to direct aim
 * when no valid intercept exists within `maxLeadSeconds`.
 */
export function solveInterceptLead(
  origin: Vec2,
  targetPos: Vec2,
  targetVel: Vec2,
  projectileSpeed: number,
  maxLeadSeconds = 1.5,
): Vec2 | undefined {
  const rx = targetPos.x - origin.x;
  const ry = targetPos.y - origin.y;
  const dist = Math.hypot(rx, ry);
  if (dist < 1e-5) return undefined;
  if (!(projectileSpeed > 0) || !Number.isFinite(projectileSpeed)) {
    return { x: rx / dist, y: ry / dist };
  }

  const a = targetVel.x * targetVel.x + targetVel.y * targetVel.y - projectileSpeed * projectileSpeed;
  const b = 2 * (rx * targetVel.x + ry * targetVel.y);
  const c = rx * rx + ry * ry;

  let t: number | undefined;
  if (Math.abs(a) < 1e-6) {
    if (Math.abs(b) > 1e-6) {
      const root = -c / b;
      if (root > 0) t = root;
    }
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const sqrtDisc = Math.sqrt(disc);
      const t1 = (-b - sqrtDisc) / (2 * a);
      const t2 = (-b + sqrtDisc) / (2 * a);
      if (t1 > 0 && t2 > 0) t = Math.min(t1, t2);
      else if (t1 > 0) t = t1;
      else if (t2 > 0) t = t2;
    }
  }

  if (t === undefined || !Number.isFinite(t) || t > maxLeadSeconds) {
    return { x: rx / dist, y: ry / dist };
  }

  const aimX = rx + targetVel.x * t;
  const aimY = ry + targetVel.y * t;
  const aimLen = Math.hypot(aimX, aimY);
  return aimLen > 1e-5 ? { x: aimX / aimLen, y: aimY / aimLen } : { x: rx / dist, y: ry / dist };
}
