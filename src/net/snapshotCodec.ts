import { readRoomCounter } from '../rooms/roomCounter';
import type { EngineSnapshot, Ruleset } from '../engine/protocol';
import { ARENA_CLASSIC_GAME_ID } from '../games/arenaClassic/descriptor';
import { fromNetworkSnapshot, isNetworkSnapshot } from './compactSnapshot';
import {
  decodeSnapshotPatch,
  dequantizeUnit,
  dequantizeVelocity,
  quantizeUnit,
  quantizeVelocity,
  SNAPSHOT_WIRE_VERSION,
  SnapshotPatchWriter,
  type CodecVersion,
  type Value,
} from './snapshotBinary';

export { dequantizeUnit, dequantizeVelocity, quantizeUnit, quantizeVelocity, type CodecVersion };
export const SNAPSHOT_PACKET_BYTES = 1_000;
const HEADER_BYTES = 24;
const EXTENDED_HEADER_BYTES = 32;
const HEADER_FLAG_FENCING_U64 = 1;
export const MAX_SNAPSHOT_FRAME_BYTES = 256 * 1024;
const MAX_HISTORY = 64;
const NO_BASELINE = 0xffffffff;
const MAGIC = 0x4253;
type Arena = Ruleset['arena'];
type EncodedPayload = Readonly<{ bytes: Uint8Array; hash: number }>;
type PreparedInternal = PreparedSnapshot & {
  encodeCached?: (version: CodecVersion, baseline: Value | undefined, writer: SnapshotPatchWriter) => EncodedPayload;
};
export type PreparedSnapshot = Readonly<{ tick: number; value: Value }>;
export type SnapshotFrame = { tick: number; keyframe: boolean; packets: Uint8Array[] };

/** One immutable quantized tree shared by every peer. Lazy for throttled ticks. */
export function prepareSnapshot(snapshot: EngineSnapshot, arena: Arena): PreparedSnapshot {
  let value: Value;
  let cache: Map<number, Map<Value | undefined, EncodedPayload>> | undefined;
  const prepared: PreparedInternal = {
    tick: snapshot.tick,
    get value() { return value ??= cloneQuantizedRoot(snapshot, arena); },
    encodeCached(version, baseline, writer) {
      let byBaseline = cache?.get(version);
      const hit = byBaseline?.get(baseline);
      if (hit) return hit;
      const encoded = writer.encode(prepared.value, baseline, version);
      if (encoded.length > MAX_SNAPSHOT_FRAME_BYTES) throw new Error('Snapshot exceeds frame budget');
      const entry: EncodedPayload = { bytes: encoded.slice(), hash: checksum(encoded) };
      if (!cache) cache = new Map();
      if (!byBaseline) {
        byBaseline = new Map();
        cache.set(version, byBaseline);
      }
      byBaseline.set(baseline, entry);
      return entry;
    },
  };
  return prepared;
}

export function quantizePosition(value: number, extent: number): number {
  return Math.round(Math.max(0, Math.min(1, value / extent + 0.5)) * 65535);
}

export function dequantizePosition(value: number, extent: number): number {
  return (value / 65535 - 0.5) * extent;
}

function cloneQuantizedRoot(snapshot: EngineSnapshot, arena: Arena): Value {
  const result: { [key: string]: Value } = {};
  const source = snapshot as unknown as Record<string, Value>;
  for (const field in source) {
    if (!Object.hasOwn(source, field) || field === 'mechanicTraces' || field === 'aiTraces') continue;
    result[field] = field === 'gameState' ? structuredClone(source[field]) : cloneQuantized(source[field], arena, field);
  }
  return result;
}

function cloneQuantized(value: Value, arena: Arena, key: string): Value {
  if (typeof value === 'number') {
    if (key === 'x' || key === 'anchorX') return quantizePosition(value, arena.width);
    if (key === 'y' || key === 'anchorY') return quantizePosition(value, arena.height);
    return value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array<Value>(len);
    for (let i = 0; i < len; i++) out[i] = cloneQuantized(value[i], arena, '');
    return out;
  }
  const out: { [key: string]: Value } = {};
  for (const field in value) {
    if (!Object.hasOwn(value, field)) continue;
    out[field] = cloneQuantized(value[field], arena, field);
  }
  return out;
}

function checksum(bytes: Uint8Array): number {
  let hash = 2166136261;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 16777619);
  return hash >>> 0;
}

function remember(history: Map<number, Value>, tick: number, value: Value, pinned = NO_BASELINE): void {
  history.set(tick, value);
  for (const id of history.keys()) {
    if (history.size <= MAX_HISTORY) break;
    if (id !== pinned) history.delete(id);
  }
}

/** One instance per transport peer; only an acknowledged, actually sent frame is a baseline. */
export class SnapshotEncoder {
  private readonly history = new Map<number, Value>();
  private ackedTick = NO_BASELINE;
  private lastKeyframeTick = -Infinity;
  private lastEncodedTick = -1;
  private readonly fencingToken: bigint;
  private readonly writer = new SnapshotPatchWriter();
  constructor(private readonly arena: Arena, private readonly keyframeTicks: number, private readonly version: CodecVersion = SNAPSHOT_WIRE_VERSION, fencingToken: number | bigint = 0) {
    this.fencingToken = readRoomCounter(fencingToken);
  }

  acknowledge(tick: number): boolean {
    if (tick === -1) { this.ackedTick = NO_BASELINE; return true; }
    if (!this.history.has(tick)) return false;
    if (this.ackedTick === NO_BASELINE || tick > this.ackedTick) this.ackedTick = tick;
    return true;
  }

  encode(snapshot: EngineSnapshot): Uint8Array[] {
    return this.encodePrepared(prepareSnapshot(snapshot, this.arena))?.packets ?? [];
  }

  encodePrepared(snapshot: PreparedSnapshot, keyframesAvailable = true): SnapshotFrame | undefined {
    if (!Number.isInteger(snapshot.tick) || snapshot.tick < 0 || snapshot.tick >= NO_BASELINE) throw new Error('Snapshot tick out of range');
    // Tick IDs are immutable baseline identities, including while paused.
    if (snapshot.tick <= this.lastEncodedTick) return undefined;
    const keyframe = keyframesAvailable && snapshot.tick - this.lastKeyframeTick >= this.keyframeTicks;
    const baseline = keyframe ? undefined : this.history.get(this.ackedTick);
    if (baseline === undefined && !keyframesAvailable) return undefined;
    const baseTick = baseline === undefined ? NO_BASELINE : this.ackedTick;
    const value = snapshot.value;
    const cached = (snapshot as PreparedInternal).encodeCached?.(this.version, baseline, this.writer);
    let bytes: Uint8Array;
    let hash: number;
    if (cached) {
      bytes = cached.bytes;
      hash = cached.hash;
    } else {
      bytes = this.writer.encode(value, baseline, this.version);
      if (bytes.length > MAX_SNAPSHOT_FRAME_BYTES) throw new Error('Snapshot exceeds frame budget');
      hash = checksum(bytes);
    }
    const frame = { version: this.version, tick: snapshot.tick, base: baseTick, hash, bytes };
    const packets = packetize(frame, this.fencingToken);
    remember(this.history, snapshot.tick, value, this.ackedTick);
    this.lastEncodedTick = snapshot.tick;
    if (baseTick === NO_BASELINE) this.lastKeyframeTick = snapshot.tick;
    return { tick: snapshot.tick, keyframe: baseTick === NO_BASELINE, packets };
  }
}

type FramePayload = { version: CodecVersion; tick: number; base: number; hash: number; bytes: Uint8Array };

function packetize(frame: FramePayload, token: bigint): Uint8Array[] {
  const extended = frame.version === SNAPSHOT_WIRE_VERSION;
  const headerBytes = extended ? EXTENDED_HEADER_BYTES : HEADER_BYTES;
  const chunkBytes = SNAPSHOT_PACKET_BYTES - headerBytes;
  const count = Math.ceil(frame.bytes.length / chunkBytes);
  return Array.from({ length: count }, (_, index) => {
    const chunk = frame.bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes);
    const packet = new Uint8Array(headerBytes + chunk.length);
    const header = new DataView(packet.buffer);
    header.setUint16(0, MAGIC);
    header.setUint8(2, frame.version);
    header.setUint8(3, extended ? HEADER_FLAG_FENCING_U64 : 0);
    header.setUint32(4, frame.tick);
    header.setUint32(8, frame.base);
    header.setUint32(12, frame.bytes.length);
    header.setUint16(16, index);
    header.setUint16(18, count);
    header.setUint32(20, frame.hash);
    if (extended) header.setBigUint64(24, token);
    packet.set(chunk, headerBytes);
    return packet;
  });
}

type Assembly = {
  tick: number;
  base: number;
  size: number;
  hash: number;
  version: number;
  fencingToken: bigint;
  chunkBytes: number;
  createdAt: number;
  chunks: Map<number, Uint8Array>;
};
export type SnapshotDecodeResult = { snapshot?: EngineSnapshot; ackTick?: number; needsKeyframe?: boolean };

export class SnapshotDecoder {
  private readonly history = new Map<number, Value>();
  private readonly pending = new Map<string, Assembly>();
  private latestTick = -1;
  private reliableFrame?: Assembly;
  private referencedBaseline = NO_BASELINE;
  private minFencingToken = 0n;
  private readonly dequantizeField: (raw: number, key: string) => number;

  constructor(arena: Arena, minFencingToken: number | bigint = 0, private readonly expectedVersion?: CodecVersion,
    private readonly expectedGameId?: string, private readonly expectedGameVersion?: number) {
    const width = arena.width;
    const height = arena.height;
    this.dequantizeField = (raw, key) => dequantizePosition(raw, key === 'x' || key === 'anchorX' ? width : height);
    this.setMinFencingToken(minFencingToken);
  }

  /** Advance monotonic 64-bit fencing-token watermark; stale/zombie host packets below this token are dropped immediately. */
  setMinFencingToken(token: number | bigint): void {
    const next = readRoomCounter(token);
    if (next > this.minFencingToken) {
      this.minFencingToken = next;
      this.resetForNewEpoch();
    }
  }

  fencingTokenWatermark(): bigint {
    return this.minFencingToken;
  }

  private resetForNewEpoch(): void {
    this.history.clear();
    this.pending.clear();
    this.reliableFrame = undefined;
    this.latestTick = -1;
    this.referencedBaseline = NO_BASELINE;
  }

  receive(packet: ArrayBuffer, nowMs = performance.now(), reliable = false): SnapshotDecodeResult {
    if (packet.byteLength < HEADER_BYTES || packet.byteLength > SNAPSHOT_PACKET_BYTES) return {};
    const header = new DataView(packet);
    const version = header.getUint8(2);
    const flags = header.getUint8(3);
    if (header.getUint16(0) !== MAGIC || version < 1 || version > SNAPSHOT_WIRE_VERSION) return {};
    if (this.expectedVersion !== undefined && version !== this.expectedVersion) return {};
    const hasExtendedFencing = version === SNAPSHOT_WIRE_VERSION;
    if (flags !== (hasExtendedFencing ? HEADER_FLAG_FENCING_U64 : 0)) return {};
    const headerBytes = hasExtendedFencing ? EXTENDED_HEADER_BYTES : HEADER_BYTES;
    if (packet.byteLength < headerBytes) return {};
    const chunkBytes = SNAPSHOT_PACKET_BYTES - headerBytes;
    const tick = header.getUint32(4), base = header.getUint32(8), size = header.getUint32(12);
    const index = header.getUint16(16), count = header.getUint16(18), hash = header.getUint32(20);
    if (tick === NO_BASELINE || (base !== NO_BASELINE && base >= tick)) return {};
    if (size < 1 || size > MAX_SNAPSHOT_FRAME_BYTES || count !== Math.ceil(size / chunkBytes) || index >= count) return {};
    if (packet.byteLength - headerBytes !== Math.min(chunkBytes, size - index * chunkBytes)) return {};
    if (reliable && base !== NO_BASELINE) return {};
    const fencingToken = hasExtendedFencing ? header.getBigUint64(24, false) : 0n;
    if (fencingToken < this.minFencingToken) return {};
    if (fencingToken === this.minFencingToken && tick <= this.latestTick) return {};
    if (fencingToken > this.minFencingToken && base !== NO_BASELINE) return { needsKeyframe: true };
    const frameId = `${fencingToken}:${tick}`;
    for (const [id, frame] of this.pending) if (nowMs - frame.createdAt > 1_000) this.pending.delete(id);
    let frame = reliable ? this.reliableFrame : this.pending.get(frameId);
    if (reliable && frame && (nowMs - frame.createdAt > 15_000 || frame.tick !== tick || frame.fencingToken !== fencingToken)) frame = undefined;
    if (!frame) {
      frame = { tick, base, size, hash, version, fencingToken, chunkBytes, createdAt: nowMs, chunks: new Map() };
      if (reliable) this.reliableFrame = frame;
      else {
        while (this.pending.size >= 4) this.pending.delete(this.pending.keys().next().value!);
        this.pending.set(frameId, frame);
      }
    }
    if (
      frame.base !== base ||
      frame.size !== size ||
      frame.hash !== hash ||
      frame.version !== version ||
      frame.fencingToken !== fencingToken ||
      frame.chunkBytes !== chunkBytes
    ) {
      return {};
    }
    frame.chunks.set(index, new Uint8Array(packet.slice(headerBytes)));
    if (frame.chunks.size !== count) return {};
    if (reliable) this.reliableFrame = undefined;
    else this.pending.delete(frameId);
    const baseline = this.history.get(base);
    if (base !== NO_BASELINE && baseline === undefined) return { needsKeyframe: true };
    const bytes = new Uint8Array(size);
    for (const [part, chunk] of frame.chunks) bytes.set(chunk, part * frame.chunkBytes);
    if (checksum(bytes) !== hash) return {};
    try {
      const decoded = decodeSnapshotPatch(bytes, baseline, version, this.dequantizeField);
      if (!isNetworkSnapshot(decoded, this.expectedGameVersion) || decoded.tick !== tick) return {};
      if (this.expectedGameId && (decoded.gameId ?? ARENA_CLASSIC_GAME_ID) !== this.expectedGameId) return {};
      this.setMinFencingToken(fencingToken);
      if (base !== NO_BASELINE) this.referencedBaseline = base;
      remember(this.history, tick, decoded, this.referencedBaseline);
      this.latestTick = tick;
      for (const [id, pending] of this.pending) if (pending.fencingToken === fencingToken && pending.tick <= tick) this.pending.delete(id);
      return { snapshot: fromNetworkSnapshot(decoded), ackTick: tick };
    } catch {
      return {};
    }
  }
}
