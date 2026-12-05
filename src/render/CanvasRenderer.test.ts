import { afterEach, expect, it, vi } from 'vitest';
import { CanvasRenderer } from './CanvasRenderer';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it('shows the impact frame, holds it for at most 60 ms and continues sampling snapshots', () => {
  let now = 100;
  let frame: () => void = () => {};
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('window', { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frame = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const ctx = { clearRect() {}, fillRect() {}, fillText() {}, setTransform() {} };
  const canvas = { getContext: vi.fn(() => ctx), getBoundingClientRect: () => ({ width: 100, height: 100 }),
    clientWidth: 100, clientHeight: 100 };
  const renderer = new CanvasRenderer(canvas as unknown as HTMLCanvasElement);
  const render = vi.fn(), sample = vi.fn(() => undefined);
  const game = { id: 'test', version: 1, camera: { mode: 'fit-world' as const }, worldBounds: { width: 20, height: 20 }, render };
  renderer.setGameModule(game);
  renderer.setSnapshotProvider(sample);
  renderer.triggerHitStop(500);
  renderer.start();
  now += 59;
  renderer.triggerHitStop(50);
  frame();
  expect(render).toHaveBeenCalledTimes(1);
  expect(sample).toHaveBeenCalledTimes(2);
  now++;
  frame();
  expect(render).toHaveBeenCalledTimes(2);
  renderer.triggerHitStop(40);
  frame();
  renderer.setGameModule(game);
  frame();
  expect(render).toHaveBeenCalledTimes(4);
  expect(canvas.getContext).toHaveBeenCalledWith('2d', { alpha: false });
  renderer.destroy();
});
