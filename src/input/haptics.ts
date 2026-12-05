import type { FeedbackCue } from '../games/types';

const pulses = { light: 10, heavy: 32, goal: [18, 30, 18] };

export function triggerHaptic(kind: NonNullable<FeedbackCue['haptic']>): void {
  if (typeof navigator === 'undefined') return;
  try { navigator.vibrate?.(pulses[kind]); } catch { /* Device policy may block haptics. */ }
}
