import { afterEach, expect, it, vi } from 'vitest';
import { triggerHaptic } from './haptics';
import { latestPointerSample } from './InputController';

afterEach(() => vi.unstubAllGlobals());
it('supports vibration where available and leaves unsupported browsers usable', () => {
  vi.stubGlobal('navigator', undefined);
  triggerHaptic('heavy');
  vi.stubGlobal('navigator', {});
  triggerHaptic('goal');
  vi.stubGlobal('navigator', { vibrate: () => { throw new Error('Blocked'); } });
  triggerHaptic('light');
  const vibrate = vi.fn();
  vi.stubGlobal('navigator', { vibrate });
  for (const kind of ['light', 'heavy', 'goal'] as const) triggerHaptic(kind);
  expect(vibrate.mock.calls).toEqual([[10], [32], [[18, 30, 18]]]);
});

it('reads the newest coalesced pointer position with a fallback to the dispatched event', () => {
  const last = { clientX: 9 };
  const event = { getCoalescedEvents: () => [{ clientX: 1 }, last] };
  expect(latestPointerSample(event as PointerEvent)).toBe(last);
  for (const fallback of [{}, { getCoalescedEvents: () => [] }])
    expect(latestPointerSample(fallback as unknown as PointerEvent)).toBe(fallback);
});
