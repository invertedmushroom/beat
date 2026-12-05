import { expect, it } from 'vitest';
import { LiveFeedback } from './liveFeedback';
import { RecentPresentationEvents } from '../games/presentationEvents';

it('plays new mapped events across skipped ticks, once per live timeline', () => {
  const cue = { sound: 'sweep' } as const;
  const live = new LiveFeedback({ switch: cue });
  const events = new RecentPresentationEvents();
  const read = (tick: number) => live.take({ tick, events: events.at(tick) });
  events.emit(3, 'switch', 0, 0);
  expect(new LiveFeedback({ switch: cue }, 0).take({ tick: 3, events: events.at(3) })).toEqual([cue]);
  expect(read(4)).toEqual([]);
  events.emit(5, 'switch', 0, 0);
  events.emit(5, 'toString', 0, 0);
  expect(read(6)).toEqual([cue]);
  expect(read(6)).toEqual([]);
  expect(read(5)).toEqual([]);
  expect(read(7)).toEqual([]);
  live.reset();
  events.emit(8, 'switch', 0, 0);
  expect(read(8)).toEqual([]);
});

it('bounds history and keeps event identities distinct after handoff', () => {
  const events = new RecentPresentationEvents();
  for (let i = 0; i < 80; i++) events.emit(5, 'impact', 0, 0);
  const restored = new RecentPresentationEvents(events.at(5));
  restored.emit(6, 'goal', 1, 0);
  const retained = restored.at(6);
  expect(retained.length).toBe(32);
  expect(new Set(retained.map(e => e.id)).size).toBe(retained.length);
  expect(restored.at(19)).toEqual([]);
});
