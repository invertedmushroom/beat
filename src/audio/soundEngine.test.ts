import { afterEach, expect, it, vi } from 'vitest';
import { ProceduralSoundEngine } from './soundEngine';

const param = () => ({ value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
function node() {
  return { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(),
    frequency: param(), gain: param(), onended: null as (() => void) | null };
}
function audio() {
  const ctx = { state: 'suspended', currentTime: 0, sampleRate: 8000, destination: {},
    createGain: vi.fn(node), createOscillator: vi.fn(node), createBufferSource: vi.fn(node),
    createBuffer: vi.fn(() => ({ getChannelData: () => new Float32Array(1120) })),
    resume: vi.fn(async () => { ctx.state = 'running'; }), close: vi.fn(async () => {}) };
  const constructor = vi.fn(function () { return ctx; });
  vi.stubGlobal('AudioContext', constructor);
  return { ctx, constructor };
}
afterEach(() => vi.unstubAllGlobals());

it('waits for activation, applies saved volume and mute, and can resume again', () => {
  const { ctx, constructor } = audio();
  const sound = new ProceduralSoundEngine();
  sound.play('sweep');
  sound.setPreferences(0.35, true);
  sound.unlock();
  expect(constructor).not.toHaveBeenCalled();
  sound.setPreferences(0.35, false);
  sound.unlock();
  expect(ctx.resume).toHaveBeenCalledOnce();
  const master = ctx.createGain.mock.results[0].value;
  expect(master.gain.value).toBe(0.35);
  sound.play('sweep');
  expect(ctx.createOscillator).toHaveBeenCalledOnce();
  sound.setPreferences(0.9, true);
  sound.play('chime');
  expect(master.gain.value).toBe(0);
  expect(ctx.createOscillator).toHaveBeenCalledOnce();
  sound.setPreferences(0.35, false);
  ctx.state = 'suspended';
  sound.play('impact');
  expect(ctx.createOscillator).toHaveBeenCalledOnce();
  sound.unlock();
  expect(ctx.resume).toHaveBeenCalledTimes(2);
  sound.destroy();
});

it('bounds concurrent voices, frees ended nodes, reuses noise and releases the context', () => {
  const { ctx, constructor } = audio();
  const sound = new ProceduralSoundEngine();
  sound.unlock();
  for (let i = 0; i < 10; i++) sound.play('noise');
  const sources = ctx.createBufferSource.mock.results.map(call => call.value);
  expect(sources).toHaveLength(5);
  expect(ctx.createBuffer).toHaveBeenCalledOnce();
  sources[0].onended!();
  expect(sources[0].disconnect).toHaveBeenCalledOnce();
  sound.play('chime');
  expect(ctx.createOscillator).toHaveBeenCalledOnce();
  sound.destroy();
  sound.destroy();
  sound.unlock();
  sound.play('impact');
  expect(ctx.close).toHaveBeenCalledOnce();
  expect(constructor).toHaveBeenCalledOnce();
  expect(sources[1].stop).toHaveBeenCalledTimes(2);
  expect(ctx.createOscillator.mock.results[0].value.disconnect).toHaveBeenCalledOnce();
});

it('keeps play usable when Web Audio is unavailable or resume is denied', async () => {
  vi.stubGlobal('AudioContext', undefined);
  const sound = new ProceduralSoundEngine();
  sound.unlock();
  const { ctx } = audio();
  ctx.resume.mockRejectedValueOnce(new Error('Autoplay disabled'));
  sound.unlock();
  await Promise.resolve();
  sound.play('noise');
  expect(ctx.createBufferSource).not.toHaveBeenCalled();
  sound.destroy();
});
