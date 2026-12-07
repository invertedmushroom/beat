/**
 * Pure, orientation-aware HUD layout model for the Controls & HUD Customizer.
 * Stores per-widget offsets as normalized viewport fractions so layouts survive
 * screen size changes and keep portrait & landscape ergonomics independent.
 */

export type HudWidgetId = 'movePad' | 'firePad' | 'skillBar';
export type HudOrientation = 'portrait' | 'landscape';
export type HudLayoutPreset = 'thumb-cluster' | 'bottom-bar' | 'compact-strip' | 'side-rail';

export type HudWidgetOffset = {
  /** Horizontal offset as a fraction of viewport width, clamped to [-0.45, 0.45]. */
  x: number;
  /** Vertical offset as a fraction of viewport height, clamped to [-0.45, 0.45]. */
  y: number;
};

export type HudOrientationLayout = {
  preset?: HudLayoutPreset;
  offsets: Partial<Record<HudWidgetId, HudWidgetOffset>>;
};

export type HudCustomConfig = {
  portrait: HudOrientationLayout;
  landscape: HudOrientationLayout;
  forceTouchControls: boolean;
};

export const HUD_WIDGET_IDS: readonly HudWidgetId[] = Object.freeze(['movePad', 'firePad', 'skillBar']);
export const HUD_LAYOUT_PRESETS: readonly HudLayoutPreset[] = Object.freeze([
  'thumb-cluster',
  'bottom-bar',
  'compact-strip',
  'side-rail',
]);

export const MAX_HUD_OFFSET_FRACTION = 0.45;

export function defaultHudOrientationLayout(): HudOrientationLayout {
  return { offsets: {} };
}

export function defaultHudCustomConfig(): HudCustomConfig {
  return {
    portrait: defaultHudOrientationLayout(),
    landscape: defaultHudOrientationLayout(),
    forceTouchControls: false,
  };
}

export function detectHudOrientation(width: number, height: number): HudOrientation {
  return height > width ? 'portrait' : 'landscape';
}

export function clampHudOffset(offset: HudWidgetOffset): HudWidgetOffset {
  const x = Number.isFinite(offset.x) ? Math.max(-MAX_HUD_OFFSET_FRACTION, Math.min(MAX_HUD_OFFSET_FRACTION, offset.x)) : 0;
  const y = Number.isFinite(offset.y) ? Math.max(-MAX_HUD_OFFSET_FRACTION, Math.min(MAX_HUD_OFFSET_FRACTION, offset.y)) : 0;
  return {
    x: Math.round(x * 1000) / 1000,
    y: Math.round(y * 1000) / 1000,
  };
}

export function offsetToPixels(offset: HudWidgetOffset | undefined, viewportWidth: number, viewportHeight: number): { x: number; y: number } {
  if (!offset || viewportWidth <= 0 || viewportHeight <= 0) {
    return { x: 0, y: 0 };
  }
  const clamped = clampHudOffset(offset);
  return {
    x: Math.round(clamped.x * viewportWidth),
    y: Math.round(clamped.y * viewportHeight),
  };
}

export function pixelsToOffset(deltaX: number, deltaY: number, viewportWidth: number, viewportHeight: number): HudWidgetOffset {
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    return { x: 0, y: 0 };
  }
  return clampHudOffset({
    x: deltaX / viewportWidth,
    y: deltaY / viewportHeight,
  });
}

export function parseHudCustomConfig(value: unknown): HudCustomConfig {
  const defaults = defaultHudCustomConfig();
  if (!isRecord(value)) return defaults;
  return {
    portrait: parseOrientationLayout(value.portrait),
    landscape: parseOrientationLayout(value.landscape),
    forceTouchControls: typeof value.forceTouchControls === 'boolean' ? value.forceTouchControls : defaults.forceTouchControls,
  };
}

function parseOrientationLayout(value: unknown): HudOrientationLayout {
  if (!isRecord(value)) return defaultHudOrientationLayout();
  const preset = typeof value.preset === 'string' && HUD_LAYOUT_PRESETS.includes(value.preset as HudLayoutPreset)
    ? (value.preset as HudLayoutPreset)
    : undefined;
  const offsets: Partial<Record<HudWidgetId, HudWidgetOffset>> = {};
  if (isRecord(value.offsets)) {
    for (const id of HUD_WIDGET_IDS) {
      const raw = value.offsets[id];
      if (isRecord(raw) && typeof raw.x === 'number' && typeof raw.y === 'number') {
        const clamped = clampHudOffset({ x: raw.x, y: raw.y });
        if (Math.abs(clamped.x) > 0.001 || Math.abs(clamped.y) > 0.001) {
          offsets[id] = clamped;
        }
      }
    }
  }
  return preset ? { preset, offsets } : { offsets };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
