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

it('draws a rejected tap at its world point for 400 ms and replaces it on the next tap', () => {
  let now = 100;
  let frame = () => {};
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('window', { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frame = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const ctx = {
    clearRect() {}, fillRect() {}, fillText() {}, setTransform() {}, save() {}, restore() {},
    beginPath() {}, stroke() {}, fill() {}, moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(),
  };
  const canvas = {
    getContext: () => ctx, getBoundingClientRect: () => ({ width: 240, height: 240 }),
    clientWidth: 240, clientHeight: 240,
  };
  const renderer = new CanvasRenderer(canvas as unknown as HTMLCanvasElement);
  renderer.setGameModule({ id: 'test', version: 1, camera: { mode: 'fit-world' }, worldBounds: { width: 20, height: 20 }, render() {} });
  renderer.setTapTarget({ x: 0, y: 0 });
  renderer.flashRejectedTap({ x: 2, y: 1 });
  renderer.start();
  // (2, 1) projects to (140, 130) at this zoom.
  expect(ctx.moveTo.mock.calls).toEqual([[134, 124], [146, 124]]);
  expect(ctx.lineTo.mock.calls).toEqual([[146, 136], [134, 136]]);
  expect(ctx.arc).not.toHaveBeenCalled();
  now += 399;
  frame();
  expect(ctx.lineTo).toHaveBeenCalledTimes(4);
  now++;
  frame();
  expect(ctx.lineTo).toHaveBeenCalledTimes(4);
  renderer.flashRejectedTap({ x: 2, y: 1 });
  renderer.setTapTarget({ x: 0, y: 0 });
  frame();
  expect(ctx.arc).toHaveBeenCalledTimes(2);
  expect(ctx.lineTo).toHaveBeenCalledTimes(4);
  renderer.destroy();
});

it('renders player chat speech bubbles anchored above snapshot players and expires them after TTL', () => {
  let now = 1_000;
  let frame: () => void = () => {};
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('window', { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frame = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());

  const drawnTexts: string[] = [];
  const ctx = {
    clearRect() {}, fillRect() {}, setTransform() {}, save() {}, restore() {},
    beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {},
    fill() {}, stroke() {},
    measureText: (s: string) => ({ width: s.length * 7 }),
    fillText: (text: string) => { drawnTexts.push(text); },
  };
  const canvas = {
    getContext: vi.fn(() => ctx),
    getBoundingClientRect: () => ({ width: 400, height: 300 }),
    clientWidth: 400,
    clientHeight: 300,
  };
  const renderer = new CanvasRenderer(canvas as unknown as HTMLCanvasElement);
  renderer.setGameModule({
    id: 'arena-classic',
    version: 1,
    camera: { mode: 'fit-world' },
    worldBounds: { width: 20, height: 20 },
    render() {},
  });
  renderer.setSnapshotProvider(() => ({
    tick: 12,
    nowMs: 400,
    gameId: 'arena-classic',
    rulesetId: 'arena-classic',
    players: [{
      playerId: 'p1', peerId: 'peer-1', displayName: 'Nova', hue: 120,
      x: 0, y: 0, vx: 0, vy: 0, facingDx: 1, facingDy: 0, aimDx: 1, aimDy: 0,
      role: 'player', team: 'a', hp: 100, maxHp: 100, alive: true, respawnTick: 0,
      lastUsedSlot: -1, statuses: [], resources: [], slotCooldownTicks: [], lastInputSequence: 0,
    }],
    match: { elapsedTicks: 12, remainingTicks: 0, durationTicks: 0, scoreLimit: 1, finished: false, teams: [] },
    objectives: [], projectiles: [], physicsBodies: [], constraints: [], effects: [], combatTexts: [], mechanicTraces: [], aiTraces: [],
  }));

  renderer.pushChatBubble({ id: 'chat:1', speakerId: 'peer-1', speakerName: 'Nova', text: 'Wait for me!', tone: 'player', durationMs: 2_000 });
  renderer.start();
  expect(drawnTexts).toContain('Nova');
  expect(drawnTexts).toContain('Wait for me!');

  // Replacing with a new bubble from the same speaker swaps cleanly without duplicates.
  drawnTexts.length = 0;
  renderer.pushChatBubble({ id: 'chat:2', speakerId: 'peer-1', speakerName: 'Nova', text: 'Switch!', tone: 'quick', durationMs: 1_000 });
  now += 200;
  frame();
  expect(drawnTexts).toContain('Switch!');
  expect(drawnTexts).not.toContain('Wait for me!');

  // Past TTL -> bubble expires cleanly.
  drawnTexts.length = 0;
  now += 1_500;
  frame();
  expect(drawnTexts).not.toContain('Switch!');
  renderer.destroy();
});
