export const RIDER_GRAVITY = 27;
export const RIDER_RADIUS = 0.32;
export const RIDER_CAPSULE_SEGMENT = 0.37;
export const RUN_SPEED = 6.4;
export const JUMP_SPEED = 10.2;
export const SWIFT_SPEED_MULTIPLIER = 1.38;
export const FEATHER_JUMP_MULTIPLIER = 1.14;

export function riderRunSpeed(boostUntil: number | undefined, tick: number): number {
  return RUN_SPEED * ((boostUntil ?? -1) > tick ? SWIFT_SPEED_MULTIPLIER : 1);
}
