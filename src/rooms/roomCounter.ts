/** JSON-safe representation of a directory u64. Older rooms use safe integers. */
export type RoomCounter = number | string;

const MAX_U64 = (1n << 64n) - 1n;

export function isRoomCounter(value: unknown): value is RoomCounter {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0;
  return typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= MAX_U64;
}

export function readRoomCounter(value: RoomCounter | bigint): bigint {
  if (typeof value === 'bigint' ? value < 0n || value > MAX_U64 : !isRoomCounter(value)) {
    throw new RangeError('Room counter is outside the u64 range');
  }
  return BigInt(value);
}

export function wireRoomCounter(value: bigint): RoomCounter {
  readRoomCounter(value);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

export function hasValidRoomCounters(room: { epoch?: unknown; fencingToken?: unknown }): boolean {
  return (room.epoch === undefined || isRoomCounter(room.epoch)) &&
    (room.fencingToken === undefined || isRoomCounter(room.fencingToken));
}
