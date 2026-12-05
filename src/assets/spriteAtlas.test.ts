import { expect, it } from 'vitest';
import { SpriteAtlas, spriteFrame } from './spriteAtlas';

it('resolves loop and one-shot frames from the recorded tick on backward seeks', () => {
  const clip = { frames: [4, 7, 9], ticks: 2 };
  expect([18, 12, 8, 15].map(t => spriteFrame(clip, t, 10))).toEqual([7, 7, 4, 9]);
  expect(spriteFrame({ ...clip, once: true }, 250, 10)).toBe(9);
});

it('uses the geometric drawing path when bitmap decoding is unavailable', () => {
  const atlas = new SpriteAtlas('/rider.png', { width: 16, height: 20, clips: {} });
  expect(atlas.draw({} as CanvasRenderingContext2D, 'run', 0, 0, 0, 16, 20, false)).toBe(false);
});
