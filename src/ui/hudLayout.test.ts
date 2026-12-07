import { describe, expect, it } from 'vitest';
import {
  clampHudOffset,
  defaultHudCustomConfig,
  detectHudOrientation,
  MAX_HUD_OFFSET_FRACTION,
  offsetToPixels,
  parseHudCustomConfig,
  pixelsToOffset,
} from './hudLayout';

describe('hudLayout', () => {
  it('detects portrait vs landscape orientation from viewport dimensions', () => {
    expect(detectHudOrientation(390, 844)).toBe('portrait');
    expect(detectHudOrientation(844, 390)).toBe('landscape');
    expect(detectHudOrientation(800, 800)).toBe('landscape');
  });

  it('clamps normalized widget offsets and rejects non-finite numbers', () => {
    expect(clampHudOffset({ x: 0.9, y: -1.5 })).toEqual({
      x: MAX_HUD_OFFSET_FRACTION,
      y: -MAX_HUD_OFFSET_FRACTION,
    });
    expect(clampHudOffset({ x: Number.NaN, y: Number.POSITIVE_INFINITY })).toEqual({
      x: 0,
      y: 0,
    });
  });

  it('converts between pixel deltas and normalized viewport offsets cleanly', () => {
    const offset = pixelsToOffset(100, -50, 1000, 500);
    expect(offset).toEqual({ x: 0.1, y: -0.1 });
    expect(offsetToPixels(offset, 1000, 500)).toEqual({ x: 100, y: -50 });
    expect(offsetToPixels(undefined, 1000, 500)).toEqual({ x: 0, y: 0 });
    expect(pixelsToOffset(100, 100, 0, 500)).toEqual({ x: 0, y: 0 });
  });

  it('parses portrait and landscape layouts independently while sanitizing invalid input', () => {
    const parsed = parseHudCustomConfig({
      forceTouchControls: true,
      portrait: {
        preset: 'compact-strip',
        offsets: {
          movePad: { x: 0.08, y: -0.12 },
          skillBar: { x: 2.0, y: 0.0 },
          firePad: { x: 0, y: 0 },
          unknownWidget: { x: 0.2, y: 0.2 },
        },
      },
      landscape: {
        preset: 'invalid-preset',
        offsets: {
          skillBar: { x: -0.15, y: 0.05 },
        },
      },
    });

    expect(parsed.forceTouchControls).toBe(true);
    expect(parsed.portrait.preset).toBe('compact-strip');
    expect(parsed.portrait.offsets).toEqual({
      movePad: { x: 0.08, y: -0.12 },
      skillBar: { x: MAX_HUD_OFFSET_FRACTION, y: 0 },
    });
    expect(parsed.landscape.preset).toBeUndefined();
    expect(parsed.landscape.offsets).toEqual({
      skillBar: { x: -0.15, y: 0.05 },
    });
    expect(parseHudCustomConfig(null)).toEqual(defaultHudCustomConfig());
  });
});
