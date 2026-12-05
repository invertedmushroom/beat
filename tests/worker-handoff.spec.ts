import { expect, test } from '@playwright/test';
import type { EngineCommand, EngineEvent, EngineSnapshot } from '../src/engine/protocol';
import type * as SnapshotCodec from '../src/net/snapshotCodec';

test('a fresh worker continues the selected game from an acknowledged v4 delta', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const codecUrl = new URL('/src/net/snapshotCodec.ts', location.origin);
    const { SnapshotDecoder, SnapshotEncoder } = await import(codecUrl.href) as typeof SnapshotCodec;
    const bounds = { width: 20, height: 20 };
    const sender = new SnapshotEncoder(bounds, 60, 4, 1);
    const receiver = new SnapshotDecoder(bounds, 1, 4);
    let acked = -1;
    let baseline = -1;
    let recovered: EngineSnapshot | undefined;

    function receive(frame: EngineSnapshot) {
      if (frame.tick !== 1 && frame.tick !== 3) return;
      for (const packet of sender.encode(frame)) {
        const decoded = receiver.receive(packet.buffer as ArrayBuffer);
        if (frame.tick === 1 && decoded.ackTick !== undefined && sender.acknowledge(decoded.ackTick)) acked = decoded.ackTick;
        if (frame.tick === 3) {
          baseline = new DataView(packet.buffer).getUint32(8);
          if (decoded.snapshot) recovered = decoded.snapshot;
        }
      }
    }

    async function runWorker(command: EngineCommand, onFrame?: (frame: EngineSnapshot) => void): Promise<EngineSnapshot[]> {
      const worker = new Worker('/tests/fixtures/rng.worker.ts', { type: 'module' });
      try {
        return await new Promise<EngineSnapshot[]>((resolve, reject) => {
          const frames: EngineSnapshot[] = [];
          worker.onerror = event => reject(new Error(event.message));
          worker.onmessage = ({ data }: MessageEvent<EngineEvent>) => {
            if (data.type === 'error') reject(new Error(data.message));
            if (data.type !== 'snapshot') return;
            onFrame?.(data.snapshot);
            frames.push(data.snapshot);
            if (data.snapshot.tick === 7) resolve(frames);
          };
          worker.postMessage(command);
        });
      } finally { worker.terminate(); }
    }

    const setup = { gameId: 'rng-probe', version: 1, config: { draws: 2 } };
    const original = await runWorker({ type: 'init', setup, seed: 73849 }, receive);
    if (!recovered) throw new Error('Client did not decode tick 3');
    const successor = await runWorker({ type: 'restore-checkpoint',
      checkpoint: { version: 1, tick: recovered.tick, setup, snapshot: recovered } });
    const draws = (frames: EngineSnapshot[]) => frames.filter(frame => frame.tick > 3).map(frame => ({
      tick: frame.tick, gameId: frame.gameId, state: frame.rngState,
      draws: frame.events?.filter(event => event.kind === 'draw').map(event => event.scale),
    }));
    return { acked, baseline, recoveredTick: recovered.tick, initialState: original[0].rngState, restoredState: successor[0].rngState,
      contact: original.some(frame => frame.events?.some(event => event.kind === 'contact')),
      expected: draws(original), actual: draws(successor) };
  });
  expect(result).toMatchObject({ acked: 1, baseline: 1, recoveredTick: 3, contact: true });
  expect(result.restoredState).not.toBe(result.initialState);
  expect(result.expected).toHaveLength(4);
  expect(result.expected[0].draws).toHaveLength(2);
  expect(result.actual).toEqual(result.expected);
});
