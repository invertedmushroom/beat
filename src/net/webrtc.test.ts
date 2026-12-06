import { afterEach, expect, it, vi } from 'vitest';
import { createDefaultRuleset } from '../engine/defaultRules';
import { hashRuleset } from '../engine/rulesHash';
import { createArenaClassicSetup, hashGameSetup } from '../games/registry';
import type { EngineSnapshot, EngineTickTiming, PlayerInput } from '../engine/protocol';
import type { EngineClient } from '../engine/EngineClient';
import type { RoomDirectory, RoomInfo, RoomSignal } from '../rooms/directory';
import { ClientSession, HostSession } from './webrtc';

vi.mock('./rtcConfig', () => ({ getRtcConfig: async () => ({ iceServers: [] }), describeRtcConfig: () => 'test ICE' }));

class Channel {
  readyState = 'open';
  bufferedAmount = 0;
  binaryType = 'blob';
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  readonly sent: Array<string | Uint8Array> = [];
  constructor(readonly label: string) {}
  send(data: string | Uint8Array): void { this.sent.push(data); }
  close(): void { this.readyState = 'closed'; }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function createTestClient(room: RoomInfo) {
  vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
  const channels = new Map<string, Channel>();
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel(label: string): Channel {
      const channel = new Channel(label);
      channels.set(label, channel);
      return channel;
    }
    async createOffer() { return { type: 'offer', sdp: 'test' }; }
    async setLocalDescription() {}
    close() {}
  });
  const directory: RoomDirectory = {
    advertiseRoom: () => {}, closeRoom: () => {}, listRooms: () => [room], destroy: () => {}, sendSignal: () => {},
    subscribeRooms: () => () => {}, subscribeSignals: () => () => {},
  };
  return { channels, directory, session: new ClientSession({ directory, peerId: 'client', displayName: 'Client' }) };
}

const clientRoom: RoomInfo = { roomId: 'room', hostPeerId: 'host', name: 'Room', gameId: 'arena-classic', gameVersion: 1, rulesetId: 'rules', rulesetHash: '', contentHash: '', mapBundleId: 'map',
  playerCount: 1, maxPlayers: 4, transport: 'webrtc', status: 'open', createdAt: 0, lastHeartbeat: 0 };

it('cancels a pending connection when a player leaves before RTC configuration is ready', async () => {
  const { channels, session } = createTestClient(clientRoom);
  const connecting = session.connect(clientRoom);
  session.destroy();
  await connecting;
  expect(channels.size).toBe(0);
});

it('retries unanswered offers within the initial connection deadline', async () => {
  vi.useFakeTimers();
  const { directory, session } = createTestClient(clientRoom);
  const signals = vi.spyOn(directory, 'sendSignal');
  const disconnected = vi.fn();
  session.onDisconnect(disconnected);
  try {
    await session.connect(clientRoom);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signals.mock.calls.filter(([signal]) => signal.kind === 'offer')).toHaveLength(2);
    expect(disconnected).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(disconnected).toHaveBeenCalledTimes(1);
  } finally { session.destroy(); }
});

it('declines a welcome for a different setup before acknowledging any snapshot', async () => {
  const setup = createArenaClassicSetup(createDefaultRuleset());
  const room = { ...clientRoom, contentHash: await hashGameSetup(setup) };
  const { channels, directory, session } = createTestClient(room);
  const changed = { ...setup, config: { ...setup.config, name: 'Different match' } };
  const replacedListing = { ...room, contentHash: await hashGameSetup(changed) };
  directory.subscribeRooms = listener => {
    listener([replacedListing]);
    return () => {};
  };
  try {
    await session.connect(room);
    const disconnected = new Promise(resolve => session.onDisconnect(resolve));
    const control = channels.get('beat-control')!;
    control.onmessage!({ data: JSON.stringify({ type: 'welcome', snapshotWireVersion: 4, playerId: 'local',
      room: replacedListing, setup: changed }) });
    expect(await disconnected).toMatch(/differs from the advertised room/);
    expect(control.sent).not.toContainEqual(expect.stringContaining('snapshot-ack'));
  } finally { session.destroy(); }
});

it.each([
  { listing: { gameId: 'arena-classic' }, header: {} },
  { listing: { gameVersion: 1 }, header: {} },
  { listing: {}, header: { gameId: 'arena-classic' } },
  { listing: {}, header: { gameVersion: 1 } },
  { listing: { gameVersion: 1 }, header: { gameVersion: 1 } },
])('checks both advertised identities against the validated setup: %j', async ({ listing, header }) => {
  const setup = { gameId: 'platformer', version: 2, config: { levelId: 'floodgate' } };
  const room = { ...clientRoom, gameId: setup.gameId, gameVersion: setup.version, contentHash: await hashGameSetup(setup) };
  const advertised = { ...room, ...listing };
  const { channels, session } = createTestClient(advertised);
  try {
    await session.connect(advertised);
    const welcomed = vi.fn();
    session.onWelcome(welcomed);
    const disconnected = new Promise(resolve => session.onDisconnect(resolve));
    const control = channels.get('beat-control')!;
    control.onmessage!({ data: JSON.stringify({ type: 'welcome', snapshotWireVersion: 4, playerId: 'local',
      room: { ...room, ...header }, setup }) });
    expect(await disconnected).toMatch(/differs from the advertised room/);
    expect(welcomed).not.toHaveBeenCalled();
    expect(control.sent).not.toContainEqual(expect.stringContaining('snapshot-ack'));
  } finally { session.destroy(); }
});

it('paces the actual input channel, preserves coalesced skill events, and cancels sends at teardown', async () => {
  vi.useFakeTimers();
  let now = 1_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const ruleset = createDefaultRuleset();
  const room = { ...clientRoom, rulesetId: ruleset.id, rulesetHash: await hashRuleset(ruleset), contentHash: await hashGameSetup(createArenaClassicSetup(ruleset)) };
  const { channels, session } = createTestClient(room);
  try {
    await session.connect(room);
    const control = channels.get('beat-control')!;
    const inputChannel = channels.get('beat-input')!;
    control.onopen!();
    inputChannel.onopen!();
    expect(control.sent.filter((message) => typeof message === 'string' && JSON.parse(message).type === 'hello')
      .map((message) => JSON.parse(message as string))).toContainEqual({ type: 'hello', displayName: 'Client',
        snapshotWireVersion: 4 });
    const welcomed = new Promise<void>(resolve => session.onWelcome(() => resolve()));
    control.onmessage!({ data: JSON.stringify({ type: 'welcome', snapshotWireVersion: 4, playerId: 'local', room, ruleset }) });
    await welcomed;
    now = 1_045;
    control.onmessage!({ data: JSON.stringify({ type: 'pong', sentAtMs: 1_000, receivedAtMs: 51_020, serverSentAtMs: 51_025,
      timing: { tick: 30, nextTickAtMs: 51_100, intervalMs: 1_000 / 30 } }) });
    now = 1_046;
    session.submitInput(input(1, [0]));
    now = 1_048;
    session.submitInput(input(2));
    expect(inputChannel.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(14);
    expect(inputChannel.sent).toHaveLength(1);
    const message = JSON.parse(inputChannel.sent[0] as string);
    expect(message.input.sequence).toBe(2);
    expect(message.redundantInputs).toContainEqual(input(1, [0]));
    now = 1_070;
    session.submitInput(input(3));
    now = 1_071;
    control.onmessage!({ data: JSON.stringify({ type: 'timing', timing: { tick: 31, nextTickAtMs: 51_140, intervalMs: 1_000 / 30 } }) });
    await vi.advanceTimersByTimeAsync(24);
    expect(inputChannel.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6);
    expect(inputChannel.sent).toHaveLength(2);
    now = 1_105;
    session.submitInput(input(4));
    session.destroy();
    await vi.advanceTimersByTimeAsync(100);
    expect(inputChannel.sent).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally { session.destroy(); }
});

it('shares host preparation, bounds reliable keyframes, and pushes only phase changes', async () => {
  vi.useFakeTimers();
  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
  class Connection {
    ondatachannel?: (event: { channel: Channel }) => void;
    constructor() { connections.push(this); }
    async setRemoteDescription() {}
    async createAnswer() { return { type: 'answer', sdp: 'test' }; }
    async setLocalDescription() {}
    close() {}
  }
  const connections: Connection[] = [];
  vi.stubGlobal('RTCPeerConnection', Connection);
  let deliverSignal!: (signal: RoomSignal) => void;
  let answerSent: () => void = () => {};
  const room: RoomInfo = { ...clientRoom, rulesetHash: 'hash', contentHash: 'hash',
    playerCount: 1, maxPlayers: 6, transport: 'webrtc', status: 'open', createdAt: 0, lastHeartbeat: 0 };
  const directory: RoomDirectory = {
    advertiseRoom: () => {}, closeRoom: () => {}, listRooms: () => [room], destroy: () => {},
    sendSignal: (signal) => { if (signal.kind === 'answer') answerSent(); }, subscribeRooms: () => () => {},
    subscribeSignals: (_id, listener) => { deliverSignal = listener; return () => {}; },
  };
  let deliverTiming: ((timing: EngineTickTiming) => void) | undefined;
  const engine = { tickTiming: () => ({ tick: 1, nextTickAtMs: 1_000, intervalMs: 1_000 / 30 }),
    onTiming: (listener: (timing: EngineTickTiming) => void) => { deliverTiming = listener; return () => { deliverTiming = undefined; }; },
    addPlayer: () => {}, removePlayer: () => {},
  } as unknown as EngineClient;
  const ruleset = createDefaultRuleset();
  const host = new HostSession({ directory, room, ruleset, engine, hostPeerId: 'host', fencingToken: 7 });
  const peers: Array<{ control: Channel; snapshots: Channel; keyframes: Channel }> = [];
  try {
    await host.start();
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve) => {
        answerSent = resolve;
        deliverSignal({ signalId: `offer-${i}`, roomId: room.roomId, fromPeerId: `peer-${i}`, toPeerId: 'host', kind: 'offer', payload: { type: 'offer', sdp: 'test' }, createdAt: 0 });
      });
      const connection = connections[i];
      const peer = { control: new Channel('beat-control'), snapshots: new Channel('beat-snapshot'), keyframes: new Channel('beat-keyframe') };
      peers.push(peer);
      for (const channel of Object.values(peer)) connection.ondatachannel!({ channel });
      peer.control.onmessage!({ data: JSON.stringify({ type: 'hello', displayName: `Client-${i}`, snapshotWireVersion: 4 }) });
      peer.control.onmessage!({ data: '{"type":"snapshot-ack","tick":-1}' });
    }
    let reads = 0;
    const frame: EngineSnapshot = { tick: 1, nowMs: 0, rulesetId: ruleset.id,
      match: { elapsedTicks: 1, remainingTicks: 100, durationTicks: 100, scoreLimit: 10, finished: false, teams: [] },
      get players() { reads++; return []; }, objectives: [], projectiles: [], physicsBodies: [], constraints: [], effects: [], combatTexts: [], mechanicTraces: [], aiTraces: [] };
    host.broadcastSnapshot(frame);
    expect(reads).toBe(1);
    for (const peer of peers) {
      expect(peer.keyframes.sent).toHaveLength(1);
      expect(peer.snapshots.sent).toHaveLength(0);
      const packet = peer.keyframes.sent[0] as Uint8Array;
      expect(packet[2]).toBe(4);
      expect(new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getBigUint64(24)).toBe(7n);
    }
    now = 200;
    host.broadcastSnapshot({ ...frame, tick: 2 });
    expect(peers[0].keyframes.sent).toHaveLength(1);
    for (const peer of peers) peer.control.onmessage!({ data: '{"type":"snapshot-ack","tick":1}' });
    now = 300;
    host.broadcastSnapshot({ ...frame, tick: 3 });
    expect(peers[0].snapshots.sent).toHaveLength(1);
    now = 400;
    host.broadcastSnapshot({ ...frame, tick: 64 });
    expect(peers[0].keyframes.sent).toHaveLength(2);
    now = 500;
    host.broadcastSnapshot({ ...frame, tick: 65 });
    expect(peers[0].snapshots.sent).toHaveLength(2); // Deltas continue during periodic keyframe delivery.
    // Every simulation tick is eligible, including high-rate rulesets. A repeat
    // of the same tick is coalesced and backpressure never advances the sent tick.
    for (const [tick, at] of [[66, 533.3], [67, 566.6], [68, 574.9], [69, 583.2]]) {
      now = at;
      host.broadcastSnapshot({ ...frame, tick });
    }
    expect(peers[0].snapshots.sent).toHaveLength(6);
    host.broadcastSnapshot({ ...frame, tick: 69 });
    expect(peers[0].snapshots.sent).toHaveLength(6);
    peers[0].snapshots.bufferedAmount = 64_001;
    host.broadcastSnapshot({ ...frame, tick: 70 });
    expect(peers[0].snapshots.sent).toHaveLength(6);
    peers[0].snapshots.bufferedAmount = 0;
    host.broadcastSnapshot({ ...frame, tick: 70 });
    expect(peers[0].snapshots.sent).toHaveLength(7);
    peers[0].keyframes.close();
    host.broadcastSnapshot({ ...frame, tick: 140 });
    expect(peers[0].snapshots.sent).toHaveLength(8);
    const notices = () => peers[0].control.sent.filter((message) => typeof message === 'string' && JSON.parse(message).type === 'timing');
    deliverTiming!({ tick: 2, nextTickAtMs: 1_000 + 1_000 / 30, intervalMs: 1_000 / 30 });
    expect(notices()).toHaveLength(0);
    deliverTiming!({ tick: 3, nextTickAtMs: 1_000 + 2_000 / 30 + 8, intervalMs: 1_000 / 30 });
    expect(notices()).toHaveLength(1);
    deliverTiming!({ tick: 4, nextTickAtMs: 1_108, intervalMs: 1_000 / 30 });
    expect(notices()).toHaveLength(1);
  } finally { host.destroy(); }
  expect(deliverTiming).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

function input(sequence: number, castSlots: number[] = []): PlayerInput {
  return { sequence, moveX: 1, moveY: 0, aimDx: 1, aimDy: 0, castSlots, slotPresses: [], slotReleases: [], sampledAtMs: sequence * 10 };
}

it('carries peer-to-player roster through promotion and reclaims restored actors without duplicating them', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
  const connections: Array<{ ondatachannel?: (event: { channel: Channel }) => void }> = [];
  vi.stubGlobal('RTCPeerConnection', class {
    ondatachannel?: (event: { channel: Channel }) => void;
    constructor() { connections.push(this); }
    async setRemoteDescription() {}
    async createAnswer() { return { type: 'answer', sdp: 'test' }; }
    async setLocalDescription() {}
    close() {}
  });

  let deliverSignal!: (signal: RoomSignal) => void;
  const sentSignals: RoomSignal[] = [];
  const closedCalls: Array<{ roomId: string; fencingToken?: RoomInfo['fencingToken'] }> = [];
  const room: RoomInfo = {
    roomId: 'room-mig',
    hostPeerId: 'peer-cand',
    name: 'Migrated Arena', gameId: 'arena-classic', gameVersion: 1,
    rulesetId: 'rules',
    rulesetHash: 'rh',
    contentHash: 'ch',
    mapBundleId: 'map',
    playerCount: 3,
    maxPlayers: 4,
    transport: 'webrtc',
    status: 'open',
    epoch: 3,
    fencingToken: 3,
    createdAt: 0,
    lastHeartbeat: 0,
  };
  const directory: RoomDirectory = {
    advertiseRoom: () => {},
    closeRoom: (roomId, fencingToken) => { closedCalls.push({ roomId, fencingToken }); },
    listRooms: () => [room],
    destroy: () => {},
    sendSignal: (signal) => { sentSignals.push(signal); },
    subscribeRooms: () => () => {},
    subscribeSignals: (_id, listener) => { deliverSignal = listener; return () => {}; },
  };
  const addPlayer = vi.fn();
  const removePlayer = vi.fn();
  const submitInput = vi.fn();
  const engine = {
    tickTiming: () => ({ tick: 50, nextTickAtMs: 2_000, intervalMs: 1_000 / 30 }),
    onTiming: () => () => {},
    addPlayer,
    removePlayer,
    submitInput,
  } as unknown as EngineClient;

  const ruleset = createDefaultRuleset();
  const promotedHost = new HostSession({
    directory,
    engine,
    room,
    ruleset,
    hostPeerId: 'peer-cand',
    hostPlayerId: 'player-cand',
    fencingToken: 3,
    restoredPeerPlayers: {
      'peer-old-host': 'player-old-host',
      'peer-cand': 'player-cand',
      'peer-follower': 'player-follower',
    },
    restoredPlayerSequences: { 'player-follower': 42 },
  });

  try {
    await promotedHost.start();
    // Follower reconnects with offer + hello.
    deliverSignal({
      signalId: 'offer-follower',
      roomId: room.roomId,
      fromPeerId: 'peer-follower',
      toPeerId: 'peer-cand',
      kind: 'offer',
      payload: { type: 'offer', sdp: 'test' },
      createdAt: 0,
    });
    await vi.waitFor(() => expect(sentSignals.some((s) => s.kind === 'answer')).toBe(true));
    // Answer signal carries the host's fencingToken (3) for STDB acceptJoinHostedRoom.
    expect(sentSignals.find((s) => s.kind === 'answer')?.fencingToken).toBe(3);

    const followerControl = new Channel('beat-control');
    const followerInput = new Channel('beat-input');
    connections[0].ondatachannel!({ channel: followerControl });
    connections[0].ondatachannel!({ channel: followerInput });
    followerControl.onmessage!({
      data: JSON.stringify({ type: 'hello', displayName: 'Follower', snapshotWireVersion: 4 }),
    });

    // Must reclaim existing restored actor without creating a duplicate via engine.addPlayer!
    expect(addPlayer).not.toHaveBeenCalled();
    const welcome = JSON.parse(followerControl.sent[0] as string) as { type: string; playerId: string; room: RoomInfo; snapshotWireVersion: number };
    expect(welcome.type).toBe('welcome');
    expect(welcome.playerId).toBe('player-follower');
    expect(welcome.room.playerCount).toBe(3);
    expect(welcome.snapshotWireVersion).toBe(4);

    // Reclaimed follower's stale sequence (<= 42) is ignored, while new sequence 43 routes to restored playerId.
    const baseInput = { moveX: 1, moveY: 0, aimDx: 1, aimDy: 0, castSlots: [], slotPresses: [], slotReleases: [], sampledAtMs: 100 };
    followerInput.onmessage!({ data: JSON.stringify({ type: 'input', input: { ...baseInput, sequence: 42 } }) });
    expect(submitInput).not.toHaveBeenCalled();
    followerInput.onmessage!({ data: JSON.stringify({ type: 'input', input: { ...baseInput, sequence: 43 } }) });
    expect(submitInput).toHaveBeenCalledWith('player-follower', expect.objectContaining({ sequence: 43 }));

    // Closing the host session passes its fencingToken (3) to directory.closeRoom.
    promotedHost.destroy();
    expect(closedCalls).toEqual([{ roomId: 'room-mig', fencingToken: 3 }]);
  } finally {
    promotedHost.destroy({ closeRoom: false });
  }
});

it('relays and rate-limits quick-chat presets over the control channel', async () => {
  vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
  const connections: Array<{ ondatachannel?: (event: { channel: Channel }) => void }> = [];
  vi.stubGlobal('RTCPeerConnection', class {
    ondatachannel?: (event: { channel: Channel }) => void;
    constructor() { connections.push(this); }
    async setRemoteDescription() {}
    async createAnswer() { return { type: 'answer', sdp: 'test' }; }
    async setLocalDescription() {}
    close() {}
  });
  let deliverSignal!: (signal: RoomSignal) => void;
  const directory: RoomDirectory = {
    advertiseRoom: () => {},
    closeRoom: () => {},
    listRooms: () => [],
    destroy: () => {},
    sendSignal: () => {},
    subscribeRooms: () => () => {},
    subscribeSignals: (_peerId, listener) => {
      deliverSignal = listener;
      return () => {};
    },
  };
  const engine = {
    addPlayer: vi.fn(),
    removePlayer: vi.fn(),
    submitInput: vi.fn(),
    tickTiming: () => ({ tick: 0, nextTickAtMs: 0, intervalMs: 33 }),
    onTiming: () => () => {},
  } as unknown as EngineClient;
  const ruleset = createDefaultRuleset();
  const room: RoomInfo = { ...clientRoom, roomId: 'room-qc', hostPeerId: 'host', hostDisplayName: 'Captain' };
  const host = new HostSession({ directory, engine, room, hostPeerId: 'host', ruleset });
  const hostReceived: Array<{ fromPeerId: string; displayName: string; presetId: string }> = [];
  host.onQuickChat((event) => hostReceived.push({ fromPeerId: event.fromPeerId, displayName: event.displayName, presetId: event.presetId }));

  try {
    await host.start();
    deliverSignal({
      signalId: 'offer-qc',
      roomId: room.roomId,
      fromPeerId: 'peer-1',
      toPeerId: 'host',
      kind: 'offer',
      payload: { type: 'offer', sdp: 'test' },
      createdAt: 0,
    });
    await vi.waitFor(() => expect(connections).toHaveLength(1));

    const control = new Channel('beat-control');
    connections[0].ondatachannel!({ channel: control });
    control.onmessage!({ data: JSON.stringify({ type: 'hello', displayName: 'Scout', snapshotWireVersion: 4 }) });

    // Host sends quick-chat -> emitted locally and sent to connected client.
    expect(host.sendQuickChat('ready').ok).toBe(true);
    expect(hostReceived[0]).toEqual({ fromPeerId: 'host', displayName: 'Captain', presetId: 'ready' });
    expect(control.sent.some((msg) => typeof msg === 'string' && msg.includes('"type":"quick-chat"') && msg.includes('"presetId":"ready"'))).toBe(true);

    // Client sends 3 quick-chats within burst -> relayed; 4th is dropped by rate limit.
    control.onmessage!({ data: JSON.stringify({ type: 'quick-chat', presetId: 'wait' }) });
    control.onmessage!({ data: JSON.stringify({ type: 'quick-chat', presetId: 'switch' }) });
    control.onmessage!({ data: JSON.stringify({ type: 'quick-chat', presetId: 'gg' }) });
    control.onmessage!({ data: JSON.stringify({ type: 'quick-chat', presetId: 'nice' }) });

    expect(hostReceived.slice(1)).toEqual([
      { fromPeerId: 'peer-1', displayName: 'Scout', presetId: 'wait' },
      { fromPeerId: 'peer-1', displayName: 'Scout', presetId: 'switch' },
      { fromPeerId: 'peer-1', displayName: 'Scout', presetId: 'gg' },
    ]);

    // A second hello from the admitted peer cannot overwrite its accepted name.
    control.onmessage!({ data: JSON.stringify({ type: 'hello', displayName: 'sh1thead', snapshotWireVersion: 4 }) });
    control.onmessage!({ data: JSON.stringify({ type: 'hello', displayName: 'Impostor', snapshotWireVersion: 4 }) });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2_000);
    control.onmessage!({ data: JSON.stringify({ type: 'quick-chat', presetId: 'nice' }) });
    expect(hostReceived.at(-1)).toEqual({ fromPeerId: 'peer-1', displayName: 'Scout', presetId: 'nice' });

    // A new peer sending a disallowed displayName at hello is rejected before admission.
    deliverSignal({
      signalId: 'offer-bad-name',
      roomId: room.roomId,
      fromPeerId: 'peer-bad',
      toPeerId: 'host',
      kind: 'offer',
      payload: { type: 'offer', sdp: 'test' },
      createdAt: 0,
    });
    await vi.waitFor(() => expect(connections).toHaveLength(2));
    const badControl = new Channel('beat-control');
    connections[1].ondatachannel!({ channel: badControl });
    badControl.onmessage!({ data: JSON.stringify({ type: 'hello', displayName: 'sh1thead', snapshotWireVersion: 4 }) });
    expect(badControl.sent.some((msg) => typeof msg === 'string' && msg.includes('disallowed language'))).toBe(true);
    expect(badControl.sent.some((msg) => typeof msg === 'string' && msg.includes('"type":"host-closed"'))).toBe(true);
    expect(badControl.readyState).toBe('closed');
    expect(badControl.onmessage).toBeNull();
    expect(engine.addPlayer).toHaveBeenCalledTimes(1);
  } finally {
    host.destroy({ closeRoom: false });
  }
});
