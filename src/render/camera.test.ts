import { describe, expect, it } from 'vitest';
import { createDefaultRuleset } from '../engine/defaultRules';
import {
  computeEdgePeekOffset,
  computeLookAheadTarget,
  createCameraState,
  isCircleVisible,
  isRectVisible,
  stepCameraFollow,
  stepFollowCamera,
  viewportToWorld,
  worldToViewport,
} from './camera';

describe('camera transforms', () => {
  it('round-trips world and viewport coordinates', () => {
    const ruleset = createDefaultRuleset();
    const camera = createCameraState(ruleset, 800, 600, { x: 3, y: -2 }, 2);
    const viewport = worldToViewport(camera, 4.25, -1.5);
    const world = viewportToWorld(camera, viewport.x, viewport.y);

    expect(world.x).toBeCloseTo(4.25);
    expect(world.y).toBeCloseTo(-1.5);
  });

  it('clamps the followed target to arena bounds when zoomed in', () => {
    const ruleset = createDefaultRuleset();
    const camera = createCameraState(ruleset, 800, 600, { x: 1000, y: -1000 }, 4);
    const visibleWidth = camera.viewportWidth / camera.scale;
    const visibleHeight = camera.viewportHeight / camera.scale;

    expect(camera.x).toBeLessThanOrEqual(ruleset.arena.width / 2 - visibleWidth / 2);
    expect(camera.y).toBeGreaterThanOrEqual(-ruleset.arena.height / 2 + visibleHeight / 2);
  });

  it('keeps the old centered framing when the full arena is visible', () => {
    const ruleset = createDefaultRuleset();
    const camera = createCameraState(ruleset, 800, 600, { x: 3, y: -2 }, 1);

    expect(camera.x).toBe(0);
    expect(camera.y).toBe(0);
    expect(worldToViewport(camera, 0, 0)).toEqual({ x: 400, y: 300 });
  });

  it('decouples viewport scale from world width in follow-local mode and clamps cleanly to level edges', () => {
    const smallWorld = { width: 40, height: 28 };
    const wideLevel = { width: 160, height: 28 };
    const spec = { mode: 'follow-local' as const, viewportWorldHeight: 14 };

    const camSmall = createCameraState(smallWorld, 1280, 720, { x: 0, y: 0 }, 1, spec);
    const camWide = createCameraState(wideLevel, 1280, 720, { x: 42, y: -4 }, 1, spec);

    expect(camWide.scale).toBeCloseTo(720 / 14, 6);
    expect(camWide.scale).toBeCloseTo(camSmall.scale, 6);
    expect(camWide.x).toBeCloseTo(42, 6);
    expect(camWide.y).toBeCloseTo(-4, 6);

    // Exact round-trip under a large horizontal scroll offset.
    const pt = worldToViewport(camWide, 45.75, -2.25);
    const back = viewportToWorld(camWide, pt.x, pt.y);
    expect(back.x).toBeCloseTo(45.75, 6);
    expect(back.y).toBeCloseTo(-2.25, 6);

    // Extreme target near right/bottom edge must clamp without peeking into void.
    const visibleW = 1280 / camWide.scale;
    const visibleH = 720 / camWide.scale;
    const clampedRight = createCameraState(wideLevel, 1280, 720, { x: 500, y: 500 }, 1, spec);
    expect(clampedRight.x).toBeCloseTo(wideLevel.width / 2 - visibleW / 2, 6);
    expect(clampedRight.y).toBeCloseTo(wideLevel.height / 2 - visibleH / 2, 6);

    const clampedLeft = createCameraState(wideLevel, 1280, 720, { x: -500, y: -500 }, 1, spec);
    expect(clampedLeft.x).toBeCloseTo(-wideLevel.width / 2 + visibleW / 2, 6);
    expect(clampedLeft.y).toBeCloseTo(-wideLevel.height / 2 + visibleH / 2, 6);
  });

  it('smooths camera follow exponentially independent of frame rate and supports look-ahead', () => {
    const start = { x: 0, y: 0 };
    const goal = { x: 10, y: -4 };
    const damping = 8;

    const oneBigStep = stepCameraFollow(start, goal, 0.1, damping);
    let tenSmallSteps = start;
    for (let i = 0; i < 10; i++) {
      tenSmallSteps = stepCameraFollow(tenSmallSteps, goal, 0.01, damping);
    }
    expect(tenSmallSteps.x).toBeCloseTo(oneBigStep.x, 8);
    expect(tenSmallSteps.y).toBeCloseTo(oneBigStep.y, 8);

    // First frame or zero damping snaps immediately.
    expect(stepCameraFollow(undefined, goal, 0.016, damping)).toEqual(goal);
    expect(stepCameraFollow(start, goal, 0.016, 0)).toEqual(goal);

    // Look-ahead offsets along normalized direction and ignores degenerate vectors.
    const ahead = computeLookAheadTarget({ x: 5, y: 2 }, { x: 3, y: 4 }, 2.5);
    expect(ahead.x).toBeCloseTo(5 + 0.6 * 2.5, 6);
    expect(ahead.y).toBeCloseTo(2 + 0.8 * 2.5, 6);
    expect(computeLookAheadTarget({ x: 5, y: 2 }, { x: 0, y: 0 }, 2.5)).toEqual({ x: 5, y: 2 });
  });

  it('culls off-screen circles and rectangles on large scrolling worlds', () => {
    const wideLevel = { width: 160, height: 28 };
    const camera = createCameraState(wideLevel, 1280, 720, { x: 0, y: 0 }, 1, {
      mode: 'follow-local',
      viewportWorldHeight: 14,
    });

    // At 1280x720 with 14m vertical height, visible width is ~24.9m ([-12.44, +12.44]).
    expect(isRectVisible(camera, 0, 0, 2, 1)).toBe(true);
    expect(isRectVisible(camera, 13, 0, 2, 1)).toBe(true);
    expect(isRectVisible(camera, 40, 0, 2, 1)).toBe(false);
    expect(isRectVisible(camera, -45, 0, 2, 1)).toBe(false);

    expect(isCircleVisible(camera, 5, 2, 0.5)).toBe(true);
    expect(isCircleVisible(camera, 60, 0, 0.5)).toBe(false);
  });

  it('suppresses vertical jump bobbing within deadzone, peeks only near mouse edges, and frames portrait ahead', () => {
    const spec = {
      mode: 'follow-local' as const,
      viewportWorldHeight: 13,
      minViewportWorldWidth: 11.5,
      followDamping: 7.5,
      verticalFollowDamping: 3.2,
      verticalDeadzoneMeters: 2.8,
      verticalBiasMeters: -0.6,
      lookAheadMeters: 2.2,
      edgePeekMeters: 2.2,
      edgePeekDeadzone: 0.68,
    };

    // 1. Portrait phone (390x844) preserves at least 11.5 m horizontal view and frames rider ahead of center.
    const portraitTarget = stepFollowCamera(undefined, { x: 0, y: 2.2, vx: 0, vy: 0, facingDx: 1 }, 11.5, 0, spec);
    const portraitCam = createCameraState({ width: 96, height: 20 }, 390, 844, portraitTarget, 1, spec);
    expect(390 / portraitCam.scale).toBeCloseTo(11.5, 4);
    const riderScreen = worldToViewport(portraitCam, 0, 2.2);
    // Rider should sit comfortably in the left ~35% of the portrait viewport, leaving >60% visible ahead.
    expect(riderScreen.x).toBeLessThan(390 * 0.4);
    expect(riderScreen.x).toBeGreaterThan(390 * 0.2);

    // 2. Normal airborne jump (including exact zero-velocity apex!) inside deadzone keeps camera Y steady.
    const startCam = { x: portraitTarget.x, y: portraitTarget.y };
    const midJump = stepFollowCamera(startCam, { x: 1.0, y: 0.3, vx: 4, vy: -8, facingDx: 1, anim: { clip: 'jump' } }, 16, 1 / 30, spec);
    expect(midJump.y).toBeCloseTo(startCam.y, 6);
    const jumpApex = stepFollowCamera(startCam, { x: 1.4, y: 0.2, vx: 4, vy: 0.0, facingDx: 1, anim: { clip: 'jump' } }, 16, 1 / 30, spec);
    expect(jumpApex.y).toBeCloseTo(startCam.y, 6);

    // Landing on a higher ledge (idle/land clip with vy=0) gently settles camera Y upward.
    const landedHigh = stepFollowCamera(startCam, { x: 1.4, y: 0.2, vx: 0, vy: 0, facingDx: 1, anim: { clip: 'land' } }, 16, 0.1, spec);
    expect(landedHigh.y).toBeLessThan(startCam.y - 0.1);

    // Climbing well beyond vertical deadzone smoothly tracks upward.
    const highClimb = stepFollowCamera(startCam, { x: 1.0, y: -3.5, vx: 0, vy: -6, facingDx: 1, anim: { clip: 'jump' } }, 16, 0.1, spec);
    expect(highClimb.y).toBeLessThan(startCam.y - 0.2);

    // 3. Mouse movement inside the inner 68% viewport deadzone causes zero camera peek; near edge peeks smoothly.
    expect(computeEdgePeekOffset({ x: 0.5, y: -0.4 }, 2.2, 0.68)).toEqual({ x: 0, y: 0 });
    expect(computeEdgePeekOffset({ x: -0.65, y: 0.65 }, 2.2, 0.68)).toEqual({ x: 0, y: 0 });
    const rightEdgePeek = computeEdgePeekOffset({ x: 0.96, y: 0 }, 2.2, 0.68);
    expect(rightEdgePeek.x).toBeGreaterThan(1.4);
    expect(rightEdgePeek.y).toBe(0);
  });
});
