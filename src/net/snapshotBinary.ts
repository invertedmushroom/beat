// The fixed dictionary keeps field names out of routine snapshots. Unknown keys
// are still encoded as strings so adding a snapshot field cannot silently drop it.
const LEGACY_KEYS = ('tick nowMs rulesetId match objectives players projectiles physicsBodies constraints effects combatTexts ' +
  'elapsedTicks remainingTicks durationTicks scoreLimit finished winnerTeamId teams id name color score objectiveId kind bodyId ' +
  'x y vx vy radius activeZoneId lastScoredTeamId scoreCooldownTicks zones controllingTeamId contestProgress zoneId team points ' +
  'playerId displayName hue hp maxHp alive respawnTick slotCooldownTicks lastUsedSlot aimDx aimDy facingDx facingDy role status statuses resources charging lastInputSequence ' +
  'slowMultiplier slowTicks slowColor tags stacks movementMultiplier damageDealtMultiplier damageTakenMultiplier value max ' +
  'slot abilityId chargeTicks maxTicks ratio projectileId ownerId effectId ageTicks lifetimeTicks sourceAbilityId constraintId targetId ' +
  'anchorBodyId anchorX anchorY length textId amount').split(' ');
// V2+ appends jumpHeld as ID 88. V1 keeps the literal field name.
const KEYS = [...LEGACY_KEYS, 'jumpHeld'];
const KEY_IDS = new Map(KEYS.map((key, index) => [key, index + 1]));
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export const SNAPSHOT_WIRE_VERSION = 4;
export type CodecVersion = 1 | 2 | 3 | 4;
export type Value = null | undefined | boolean | number | string | Value[] | { [key: string]: Value };
export type PositionDequantizer = (raw: number, key: string) => number;

export const VELOCITY_SCALE = 256;
export const VELOCITY_MIN = -128;
export const VELOCITY_MAX = 32767 / VELOCITY_SCALE;
export const UNIT_SCALE = 32767;

const enum Tag {
  Same, Null, False, True, Int, Float, String, Array, Object, Undefined, U16,
  ObjectDelta, ArrayDelta, KeyedArrayDelta, I16Vel, I16Unit,
}
const MAX_ITEMS = 16_384;
const MAX_DEPTH = 24;
const MAX_BYTES = 256 * 1024;
const ENTITY_KEYS: Record<string, string> = { players: 'playerId', projectiles: 'projectileId', effects: 'effectId', combatTexts: 'textId',
  physicsBodies: 'bodyId', constraints: 'constraintId', objectives: 'objectiveId', zones: 'zoneId', statuses: 'id', resources: 'id', teams: 'id' };
const indices = new WeakMap<Value[], Map<string, number> | null>();

// Inside the module payload even names like x and vx are game-defined scalars.
function fieldEncoding(parent: string, field: string): string {
  return parent === 'gameState' ? parent : field;
}

export function quantizeVelocity(value: number): number {
  return Math.round(Math.max(VELOCITY_MIN, Math.min(VELOCITY_MAX, value)) * VELOCITY_SCALE);
}

export function dequantizeVelocity(raw: number): number {
  return raw / VELOCITY_SCALE;
}

export function quantizeUnit(value: number): number {
  return Math.round(Math.max(-1, Math.min(1, value)) * UNIT_SCALE);
}

export function dequantizeUnit(raw: number): number {
  return raw / UNIT_SCALE;
}

export function encodeSnapshotPatch(value: Value, baseline?: Value, version: CodecVersion = 2): Uint8Array {
  return new SnapshotPatchWriter().encode(value, baseline, version).slice();
}

export function decodeSnapshotPatch(
  bytes: Uint8Array,
  baseline?: Value,
  version: number = 2,
  dequantizeU16?: PositionDequantizer,
): Value {
  const reader = new Reader(bytes, version, dequantizeU16);
  const result = reader.value(baseline, 0, '');
  if (reader.offset !== bytes.length) throw new Error('Trailing snapshot bytes');
  return result;
}

function isObject(value: Value): value is { [key: string]: Value } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositionKey(key: string): boolean {
  return key === 'x' || key === 'y' || key === 'anchorX' || key === 'anchorY';
}

function isVelocityKey(key: string): boolean {
  return key === 'vx' || key === 'vy';
}

function isUnitKey(key: string): boolean {
  return key === 'aimDx' || key === 'aimDy' || key === 'facingDx' || key === 'facingDy' || key === 'ratio';
}

function entityIndex(values: Value[], key: string): Map<string, number> | null {
  const cached = indices.get(values);
  if (cached !== undefined) return cached;
  const result = new Map<string, number>();
  for (let i = 0; i < values.length; i++) {
    const entry = values[i];
    if (!isObject(entry) || typeof entry[key] !== 'string' || result.has(entry[key])) { indices.set(values, null); return null; }
    result.set(entry[key], i);
  }
  indices.set(values, result);
  return result;
}

function sameEntityOrder(value: Value[], baseline: Value[], idKey: string): boolean {
  if (value.length !== baseline.length) return false;
  for (let i = 0; i < value.length; i++) {
    const a = value[i];
    const b = baseline[i];
    if (!isObject(a) || !isObject(b)) return false;
    const id = a[idKey];
    if (typeof id !== 'string' || id !== b[idKey]) return false;
  }
  return true;
}

function uintSize(value: number): number {
  let size = 1;
  while (value >= 128) {
    value = Math.floor(value / 128);
    size++;
  }
  return size;
}

/** Reused per peer. The returned view is borrowed until the next encode call. */
export class SnapshotPatchWriter {
  private bytes = new Uint8Array(4096);
  private data = new DataView(this.bytes.buffer);
  private offset = 0;
  private version: CodecVersion = 2;
  private oldIndices = new Int32Array(256);

  encode(value: Value, baseline?: Value, version: CodecVersion = 2): Uint8Array {
    this.offset = 0;
    this.version = version;
    if (!this.patch(value, baseline, '')) this.byte(Tag.Same);
    return this.bytes.subarray(0, this.offset);
  }

  private ensure(size: number): void {
    const needed = this.offset + size;
    if (needed > MAX_BYTES) throw new Error('Snapshot exceeds frame budget');
    if (needed <= this.bytes.length) return;
    const grown = new Uint8Array(Math.min(MAX_BYTES, Math.max(needed, this.bytes.length * 2)));
    grown.set(this.bytes);
    this.bytes = grown;
    this.data = new DataView(grown.buffer);
  }
  private byte(value: number): void { this.ensure(1); this.bytes[this.offset++] = value; }
  private i16(value: number): void {
    this.ensure(2);
    this.bytes[this.offset++] = value & 255;
    this.bytes[this.offset++] = (value >>> 8) & 255;
  }
  private uint(value: number): void {
    do { const low = value % 128; value = Math.floor(value / 128); this.byte(low | (value > 0 ? 128 : 0)); } while (value > 0);
  }
  // Optimistically reserve 1 byte: counts < 128 patch in O(1) without copyWithin.
  private reserveCount(): number { this.ensure(1); const at = this.offset; this.bytes[this.offset++] = 0; return at; }
  private finishCount(at: number, count: number): void {
    if (count < 128) {
      this.bytes[at] = count;
      return;
    }
    const extra = uintSize(count) - 1;
    const end = this.offset;
    this.ensure(extra);
    this.bytes.copyWithin(at + 1 + extra, at + 1, end);
    this.offset = at;
    this.uint(count);
    this.offset = end + extra;
  }
  private string(value: string): void {
    const at = this.reserveCount();
    this.ensure(value.length * 3);
    const { written } = encoder.encodeInto(value, this.bytes.subarray(this.offset));
    this.offset += written;
    this.finishCount(at, written);
  }
  private key(value: string): void {
    const candidate = KEY_IDS.get(value);
    const id = candidate !== undefined && (candidate <= LEGACY_KEYS.length || this.version >= 2) ? candidate : 0;
    this.uint(id ?? 0);
    if (!id) this.string(value);
  }

  private valuesEqual(value: Value, baseline: Value, key: string): boolean {
    if (Object.is(value, baseline)) return true;
    if (this.version < 3 || typeof value !== 'number' || typeof baseline !== 'number') return false;
    if (isVelocityKey(key) && value >= VELOCITY_MIN && value <= VELOCITY_MAX && baseline >= VELOCITY_MIN && baseline <= VELOCITY_MAX) {
      return Math.round(value * VELOCITY_SCALE) === Math.round(baseline * VELOCITY_SCALE);
    }
    if (isUnitKey(key) && value >= -1 && value <= 1 && baseline >= -1 && baseline <= 1) {
      return Math.round(value * UNIT_SCALE) === Math.round(baseline * UNIT_SCALE);
    }
    return false;
  }

  private patch(value: Value, baseline: Value, key: string): boolean {
    if (this.valuesEqual(value, baseline, key)) return false;
    if (Array.isArray(value) && Array.isArray(baseline)) {
      const entityKey = ENTITY_KEYS[key];
      if (this.version >= 2 && entityKey) {
        if (sameEntityOrder(value, baseline, entityKey)) {
          return this.keyedArraySameOrder(value, baseline);
        }
        const oldIds = entityIndex(baseline, entityKey);
        if (oldIds && entityIndex(value, entityKey)) {
          return this.keyedArrayReordered(value, baseline, entityKey, oldIds);
        }
      }
      const start = this.offset;
      this.byte(Tag.ArrayDelta);
      this.uint(value.length);
      const at = this.reserveCount();
      let count = 0;
      for (let i = 0; i < value.length; i++) {
        const entryStart = this.offset;
        this.uint(i);
        if (this.patch(value[i], baseline[i], fieldEncoding(key, ''))) count++;
        else this.offset = entryStart;
      }
      if (count === 0 && value.length === baseline.length) { this.offset = start; return false; }
      this.finishCount(at, count);
      return true;
    }
    if (isObject(value) && isObject(baseline)) {
      let headerAt = -1;
      let count = 0;
      for (const field in value) {
        if (!Object.hasOwn(value, field)) continue;
        const nextVal = value[field];
        const baseVal = baseline[field];
        const encoding = fieldEncoding(key, field);
        if (this.valuesEqual(nextVal, baseVal, encoding)) continue;
        if (headerAt < 0) {
          this.byte(Tag.ObjectDelta);
          headerAt = this.reserveCount();
        }
        const entryStart = this.offset;
        this.key(field);
        if (this.patch(nextVal, baseVal, encoding)) count++;
        else this.offset = entryStart;
      }
      for (const field in baseline) {
        if (!Object.hasOwn(baseline, field) || Object.hasOwn(value, field) || baseline[field] === undefined) continue;
        if (headerAt < 0) {
          this.byte(Tag.ObjectDelta);
          headerAt = this.reserveCount();
        }
        this.key(field);
        this.byte(Tag.Undefined);
        count++;
      }
      if (count === 0) {
        if (headerAt >= 0) this.offset = headerAt - 1;
        return false;
      }
      this.finishCount(headerAt, count);
      return true;
    }
    this.value(value, key);
    return true;
  }

  private keyedArraySameOrder(value: Value[], baseline: Value[]): boolean {
    const start = this.offset;
    this.byte(Tag.KeyedArrayDelta);
    this.uint(value.length);
    if (value.length === 0) {
      this.offset = start;
      return false;
    }
    this.uint(1); // 1 contiguous run covering 0..length-1
    this.uint(1); // base + 1 = 0 + 1
    this.uint(value.length);
    const changesAt = this.reserveCount();
    let count = 0;
    for (let i = 0; i < value.length; i++) {
      const entryStart = this.offset;
      this.uint(i);
      if (this.patch(value[i], baseline[i], '')) count++;
      else this.offset = entryStart;
    }
    if (count === 0) { this.offset = start; return false; }
    this.finishCount(changesAt, count);
    return true;
  }

  private keyedArrayReordered(value: Value[], baseline: Value[], idKey: string, oldIds: Map<string, number>): boolean {
    const start = this.offset;
    const len = value.length;
    if (this.oldIndices.length < len) this.oldIndices = new Int32Array(Math.max(len, this.oldIndices.length * 2));
    const oldIndices = this.oldIndices;
    for (let i = 0; i < len; i++) {
      oldIndices[i] = oldIds.get((value[i] as Record<string, Value>)[idKey] as string) ?? -1;
    }
    this.byte(Tag.KeyedArrayDelta);
    this.uint(len);
    const runsAt = this.reserveCount();
    let runs = 0;
    let sameOrder = len === baseline.length;
    // Contiguous baseline runs make a head despawn constant-size, preserving
    // exact order even when a collection is reordered or new entities inserted.
    for (let i = 0; i < len;) {
      const base = oldIndices[i];
      let length = 1;
      while (i + length < len && oldIndices[i + length] === (base < 0 ? -1 : base + length)) length++;
      if (base !== i) sameOrder = false;
      this.uint(base + 1);
      this.uint(length);
      runs++;
      i += length;
    }
    this.finishCount(runsAt, runs);
    const changesAt = this.reserveCount();
    let count = 0;
    for (let i = 0; i < len; i++) {
      const entryStart = this.offset;
      this.uint(i);
      // Recursive patches reuse the run scratch buffer for nested entity arrays.
      const oldIdx = oldIds.get((value[i] as Record<string, Value>)[idKey] as string);
      if (this.patch(value[i], oldIdx === undefined ? undefined : baseline[oldIdx], '')) count++;
      else this.offset = entryStart;
    }
    if (sameOrder && count === 0) { this.offset = start; return false; }
    this.finishCount(changesAt, count);
    return true;
  }

  private value(value: Value, key: string): void {
    if (value === undefined) { this.byte(Tag.Undefined); return; }
    if (value === null) { this.byte(Tag.Null); return; }
    if (typeof value === 'boolean') { this.byte(value ? Tag.True : Tag.False); return; }
    if (typeof value === 'number') {
      if (isPositionKey(key)) {
        this.byte(Tag.U16); this.byte(value & 255); this.byte(value >>> 8);
      } else if (this.version >= 3 && isVelocityKey(key) && value >= VELOCITY_MIN && value <= VELOCITY_MAX) {
        const q = Math.round(value * VELOCITY_SCALE);
        if (q % VELOCITY_SCALE === 0) {
          const intVal = q / VELOCITY_SCALE;
          this.byte(Tag.Int); this.uint(intVal >= 0 ? intVal * 2 : -intVal * 2 - 1);
        } else {
          this.byte(Tag.I16Vel); this.i16(q);
        }
      } else if (this.version >= 3 && isUnitKey(key) && value >= -1 && value <= 1) {
        const q = Math.round(value * UNIT_SCALE);
        if (q === 0) {
          this.byte(Tag.Int); this.byte(0);
        } else if (q === UNIT_SCALE) {
          this.byte(Tag.Int); this.byte(2);
        } else if (q === -UNIT_SCALE) {
          this.byte(Tag.Int); this.byte(1);
        } else {
          this.byte(Tag.I16Unit); this.i16(q);
        }
      } else if (Number.isSafeInteger(value) && Math.abs(value) < 0x40000000) {
        this.byte(Tag.Int); this.uint(value >= 0 ? value * 2 : -value * 2 - 1);
      } else {
        this.byte(Tag.Float);
        this.ensure(8);
        this.data.setFloat64(this.offset, value, true);
        this.offset += 8;
      }
      return;
    }
    if (typeof value === 'string') { this.byte(Tag.String); this.string(value); return; }
    if (Array.isArray(value)) {
      this.byte(Tag.Array); this.uint(value.length);
      for (let i = 0; i < value.length; i++) this.value(value[i], fieldEncoding(key, ''));
      return;
    }
    this.byte(Tag.Object);
    const at = this.reserveCount();
    let count = 0;
    for (const field in value) {
      if (!Object.hasOwn(value, field) || value[field] === undefined) continue;
      this.key(field); this.value(value[field], fieldEncoding(key, field)); count++;
    }
    this.finishCount(at, count);
  }
}

class Reader {
  offset = 0;
  private budget = 100_000;
  private readonly data: DataView;
  constructor(
    private readonly bytes: Uint8Array,
    private readonly version: number,
    private readonly dequantizeU16?: PositionDequantizer,
  ) {
    this.data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  private byte(): number {
    if (this.offset >= this.bytes.length) throw new Error('Truncated snapshot');
    return this.bytes[this.offset++];
  }
  private i16(): number {
    const lo = this.byte();
    const hi = this.byte();
    return ((lo | (hi << 8)) << 16) >> 16;
  }
  private uint(): number {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      value += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid snapshot integer');
  }
  private count(): number {
    const count = this.uint();
    if (count > MAX_ITEMS) throw new Error('Snapshot collection too large');
    return count;
  }
  private string(): string {
    const size = this.count();
    if (size > this.bytes.length - this.offset) throw new Error('Truncated snapshot string');
    const value = decoder.decode(this.bytes.subarray(this.offset, this.offset + size));
    this.offset += size;
    return value;
  }
  private key(): string {
    const id = this.uint();
    if (id > LEGACY_KEYS.length && this.version < 2) throw new Error('Invalid snapshot field');
    const key = id === 0 ? this.string() : KEYS[id - 1];
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error('Invalid snapshot field');
    return key;
  }
  value(baseline: Value, depth: number, fieldKey: string): Value {
    if (depth > MAX_DEPTH || --this.budget < 0) throw new Error('Snapshot nesting too deep');
    const tag = this.byte();
    switch (tag) {
      case Tag.Same: return baseline;
      case Tag.Null: return null;
      case Tag.Undefined: return undefined;
      case Tag.False: return false;
      case Tag.True: return true;
      case Tag.Int: { const value = this.uint(); return value % 2 === 0 ? value / 2 : -(value + 1) / 2; }
      case Tag.U16: {
        const raw = this.byte() + this.byte() * 256;
        if (!this.dequantizeU16) return raw;
        if (!isPositionKey(fieldKey)) throw new Error('Invalid u16 snapshot field');
        return this.dequantizeU16(raw, fieldKey);
      }
      case Tag.I16Vel: {
        if (this.version < 3) throw new Error('Unknown snapshot tag');
        return this.i16() / VELOCITY_SCALE;
      }
      case Tag.I16Unit: {
        if (this.version < 3) throw new Error('Unknown snapshot tag');
        const raw = this.i16();
        if (raw < -UNIT_SCALE) throw new Error('Invalid quantized unit value');
        return raw / UNIT_SCALE;
      }
      case Tag.Float: {
        if (this.offset + 8 > this.bytes.length) throw new Error('Truncated snapshot float');
        const value = this.data.getFloat64(this.offset, true);
        this.offset += 8;
        if (!Number.isFinite(value)) throw new Error('Non-finite snapshot number');
        return value;
      }
      case Tag.String: return this.string();
      case Tag.Array: return Array.from({ length: this.count() }, () => this.value(undefined, depth + 1, ''));
      case Tag.Object:
      case Tag.ObjectDelta: {
        if (tag === Tag.ObjectDelta && !isObject(baseline)) throw new Error('Invalid object baseline');
        const result: { [key: string]: Value } = tag === Tag.ObjectDelta ? { ...baseline as object } : {};
        const count = this.count();
        const keys = new Set<string>();
        for (let i = 0; i < count; i++) {
          const key = this.key();
          if (keys.has(key)) throw new Error('Duplicate snapshot field');
          keys.add(key);
          const value = this.value(result[key], depth + 1, key);
          if (value === undefined) delete result[key];
          else result[key] = value;
        }
        return result;
      }
      case Tag.ArrayDelta: {
        if (!Array.isArray(baseline)) throw new Error('Invalid array baseline');
        const length = this.count();
        if ((this.budget -= length) < 0) throw new Error('Snapshot decode budget exceeded');
        const count = this.count();
        const result = baseline.slice(0, length);
        result.length = length;
        let previous = -1;
        for (let i = 0; i < count; i++) {
          const index = this.uint();
          if (index >= length || index <= previous) throw new Error('Invalid snapshot array index');
          previous = index;
          result[index] = this.value(result[index], depth + 1, '');
        }
        return result;
      }
      case Tag.KeyedArrayDelta: {
        if (this.version < 2 || !Array.isArray(baseline)) throw new Error('Invalid keyed array baseline');
        const length = this.count(), runs = this.count();
        if ((this.budget -= length) < 0) throw new Error('Snapshot decode budget exceeded');
        const result: Value[] = [];
        const used = new Uint8Array(baseline.length);
        for (let i = 0; i < runs; i++) {
          const base = this.uint() - 1, count = this.count();
          if (count < 1 || result.length + count > length || (base >= 0 && base + count > baseline.length)) throw new Error('Invalid snapshot entity run');
          for (let j = 0; j < count; j++) {
            if (base >= 0 && used[base + j]++) throw new Error('Duplicate snapshot entity reference');
            result.push(base < 0 ? undefined : baseline[base + j]);
          }
        }
        if (result.length !== length) throw new Error('Incomplete snapshot entity order');
        const changes = this.count();
        let previous = -1;
        for (let i = 0; i < changes; i++) {
          const index = this.uint();
          if (index >= length || index <= previous) throw new Error('Invalid snapshot entity index');
          previous = index;
          result[index] = this.value(result[index], depth + 1, '');
        }
        if (result.some((entry) => entry === undefined)) throw new Error('Missing new snapshot entity');
        return result;
      }
      default: throw new Error('Unknown snapshot tag');
    }
  }
}
