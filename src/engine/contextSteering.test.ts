import { describe, expect, it } from 'vitest';
import {
  clearContextMap,
  CONTEXT_SLOTS,
  createContextMap,
  resolveContextHeading,
  solveInterceptLead,
  writeDirectionalDanger,
  writeDirectionalInterest,
  writeThreatCorridorDanger,
} from './contextSteering';

describe('contextSteering', () => {
  it('steers smoothly around a direct obstacle instead of freezing from vector cancellation', () => {
    const map = createContextMap();
    // Goal straight east (+x), wall/obstacle directly east (+x) with full danger.
    writeDirectionalInterest(map, 1, 0, 1);
    writeDirectionalDanger(map, 1, 0, 1, 0.05);
    const heading = resolveContextHeading(map);
    expect(heading).toBeDefined();
    // Must not freeze and must veer laterally around the blocked east slot.
    expect(Math.hypot(heading!.x, heading!.y)).toBeCloseTo(1, 5);
    expect(Math.abs(heading!.y)).toBeGreaterThan(0.35);
  });

  it('refines continuous heading via parabolic sub-slot interpolation and smooths with hysteresis', () => {
    const map = createContextMap();
    const memory = new Float64Array(CONTEXT_SLOTS);
    // Aim midway between slot 0 (0 deg) and slot 1 (22.5 deg) -> ~11.25 deg.
    const angle = (11.25 * Math.PI) / 180;
    writeDirectionalInterest(map, Math.cos(angle), Math.sin(angle), 1);
    const h1 = resolveContextHeading(map, memory, { hysteresis: 1 });
    expect(h1).toBeDefined();
    expect(Math.atan2(h1!.y, h1!.x)).toBeCloseTo(angle, 1);

    // Flipping interest abruptly to south-east is damped by hysteresis rather than snapping instantaneously.
    clearContextMap(map);
    writeDirectionalInterest(map, 0, 1, 1);
    const h2 = resolveContextHeading(map, memory, { hysteresis: 0.4 });
    expect(h2).toBeDefined();
    expect(h2!.x).toBeGreaterThan(0.2);
    expect(h2!.y).toBeGreaterThan(0.1);
  });

  it('sidesteps an incoming projectile corridor', () => {
    const map = createContextMap();
    writeDirectionalInterest(map, -1, 0, 0.7);
    // Projectile flying east straight toward agent at (0, 0) from (-6, 0.2).
    writeThreatCorridorDanger(map, { x: 0, y: 0 }, { x: -6, y: 0.2 }, { x: 14, y: 0 }, 2.0);
    const heading = resolveContextHeading(map);
    expect(heading).toBeDefined();
    // Agent is slightly above the corridor (y = 0 vs 0.2), so it sidesteps toward -y.
    expect(heading!.y).toBeLessThan(-0.35);
  });

  it('solves exact quadratic intercept lead for moving targets and falls back when uncatchable', () => {
    // Shooter at (0, 0), target at (10, 0) moving north at (0, 5), projectile speed 10.
    // Intercept occurs when (10)^2 + (5t)^2 = (10t)^2 -> 100 = 75t^2 -> t = 2 / sqrt(3) ≈ 1.1547s.
    const lead = solveInterceptLead({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 5 }, 10);
    expect(lead).toBeDefined();
    const expectedT = Math.sqrt(100 / 75);
    const ex = 10;
    const ey = 5 * expectedT;
    const elen = Math.hypot(ex, ey);
    expect(lead!.x).toBeCloseTo(ex / elen, 4);
    expect(lead!.y).toBeCloseTo(ey / elen, 4);

    // Target moving away faster than projectile -> falls back to direct aim (+1, 0).
    const fallback = solveInterceptLead({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }, 10);
    expect(fallback).toEqual({ x: 1, y: 0 });
  });
});
