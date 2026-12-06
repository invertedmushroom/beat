import type { HostToClientMessage } from './messages';
import { createArenaClassicSetup, hashGameSetup, readMatchSetup, resolveSetupTickRate, resolveSetupWorldBounds } from '../games/registry';
import type { GameSetup, WorldBounds } from '../games/types';
import type { EngineClient } from '../engine/EngineClient';
import { hashRuleset } from '../engine/rulesHash';
import type { EngineSnapshot, EngineTickTiming, MatchConfigSource, PlayerInput, Ruleset } from '../engine/protocol';
import { readRoomCounter, wireRoomCounter, type RoomCounter } from '../rooms/roomCounter';
import { sameRoomSetup, type RoomDirectory, type RoomInfo, type RoomSignal } from '../rooms/directory';
import { createId } from '../utils/ids';
import { SNAPSHOT_WIRE_VERSION } from './snapshotBinary';
import { decodeClientMessage, decodeHostMessage, encodeMessage, type ClientToHostMessage } from './messages';
import { PendingInputQueue } from './pendingInputs';
import { AffineClockSync } from './clockSync';
import { prepareSnapshot, SnapshotDecoder, SnapshotEncoder, type PreparedSnapshot } from './snapshotCodec';
import { describeRtcConfig, getRtcConfig } from './rtcConfig';
import { consumeRateLimitToken, validateSafeName, type RateLimitBucket } from '../../spacetimedb/src/textModeration';
import type { QuickChatPresetId } from '../ui/chat/presets';

const CONTROL_CHANNEL_LABEL = 'beat-control';
const INPUT_CHANNEL_LABEL = 'beat-input';
const SNAPSHOT_CHANNEL_LABEL = 'beat-snapshot';
const KEYFRAME_CHANNEL_LABEL = 'beat-keyframe';
const MAX_SNAPSHOT_BUFFERED_AMOUNT = 64_000;
const CLIENT_CONNECT_TIMEOUT_MS = 15_000;
const HOST_PEER_TIMEOUT_MS = 60_000;
const CLIENT_RECONNECT_AFTER_SILENCE_MS = 5_000;
const CLIENT_ROOM_MISSING_GRACE_MS = 60_000;
const MAX_PEER_DISPLAY_NAME_LENGTH = 24;

type LogListener = (message: string) => void;
type SnapshotListener = (snapshot: EngineSnapshot) => void;
type WelcomeListener = (playerId: string, room: RoomInfo, ruleset: Ruleset | undefined, setup: GameSetup) => void;
type StatsListener = (stats: NetDiagnostics) => void;
export type QuickChatEvent = {
  messageId: string;
  fromPeerId: string;
  displayName: string;
  presetId: QuickChatPresetId;
  sentAtMs: number;
};
type QuickChatListener = (event: QuickChatEvent) => void;
type PeerState = {
  connection: RTCPeerConnection;
  controlChannel?: RTCDataChannel;
  inputChannel?: RTCDataChannel;
  snapshotChannel?: RTCDataChannel;
  keyframeChannel?: RTCDataChannel;
  keyframeReady?: boolean;
  keyframeTick?: number;
  keyframeSentAt?: number;
  playerId?: string;
  displayName?: string;
  sessionId: string;
  remoteDescriptionReady: boolean;
  pendingIce: RTCIceCandidateInit[];
  lastHeardAt: number;
  disconnectedAt?: number;
  lastReceivedInputSequence: number;
  lastSnapshotTick: number;
  droppedSnapshots: number;
  coalescedSnapshots: number;
  lastSnapshotBytes: number;
  maxBacklogBytes: number;
  candidateType?: string;
  rttMs?: number;
  quickChatBucket?: RateLimitBucket;
  snapshotEncoder: SnapshotEncoder;
};

function canSendKeyframe(peer: PeerState, now: number): boolean {
  const channel = peer.keyframeChannel;
  if (channel?.readyState !== 'open' || channel.bufferedAmount > MAX_SNAPSHOT_BUFFERED_AMOUNT) return false;
  if (peer.keyframeTick === undefined) return true;
  return channel.bufferedAmount === 0 && now - (peer.keyframeSentAt ?? now) >= 5_000;
}

export type NetDiagnostics = {
  role: 'host' | 'client';
  peers: number;
  candidateType: string;
  relay: boolean;
  rttMs?: number;
  bytesPerSecond: number;
  lastSnapshotBytes: number;
  droppedSnapshots: number;
  coalescedSnapshots: number;
  backlogBytes: number;
  pendingInputs?: number;
  clockRate?: number;
  clockOffsetMs?: number;
  clockJitterMs?: number;
  clockSamples?: number;
};

export class HostSession {
  private readonly peers = new Map<string, PeerState>();
  private readonly pendingIceByPeer = new Map<string, RoomSignal[]>();
  private readonly logListeners = new Set<LogListener>();
  private readonly statsListeners = new Set<StatsListener>();
  private readonly quickChatListeners = new Set<QuickChatListener>();
  private hostQuickChatBucket?: RateLimitBucket;
  private heartbeatHandle?: number;
  private statsHandle?: number;
  private unsubscribeSignals?: () => void;
  private currentPlayerCount = 1;
  private bytesSent = 0;
  private lastBytesSent = 0;
  private lastStatsAt = performance.now();
  private lastSnapshotBytes = 0;
  private droppedSnapshots = 0;
  private coalescedSnapshots = 0;
  private backlogBytes = 0;
  private lastPeerTimeoutCheckAt = Date.now();
  private destroyed = false;
  private unsubscribeTiming?: () => void;
  private lastTiming?: EngineTickTiming;
  private readonly fencingToken: bigint;
  private readonly setup: GameSetup;
  private readonly teams: Ruleset['match']['teams'];
  private readonly worldBounds: WorldBounds;
  private readonly tickRate: number;
  private contentHash: string;
  private readonly unclaimedRestoredPeers = new Map<string, { playerId: string; lastInputSequence: number; createdAt: number }>();

  constructor(
    private readonly options: {
      directory: RoomDirectory;
      engine: EngineClient;
      room: RoomInfo;
      hostPeerId: string;
      hostPlayerId?: string;
      relayOnly?: boolean;
      fencingToken?: RoomCounter;
      getCurrentTick?: () => number;
      restoredPeerPlayers?: Record<string, string>;
      restoredPlayerSequences?: Record<string, number>;
    } & MatchConfigSource,
  ) {
    const { setup, ruleset } = readMatchSetup(options.setup, options.ruleset);
    this.setup = setup;
    this.teams = ruleset?.match.teams ?? [];
    this.worldBounds = resolveSetupWorldBounds(this.setup);
    this.tickRate = resolveSetupTickRate(this.setup);
    this.contentHash = options.room.contentHash;
    this.fencingToken = readRoomCounter(options.fencingToken ?? options.room.fencingToken ?? 0);
    const now = Date.now();
    if (options.restoredPeerPlayers) {
      for (const [peerId, playerId] of Object.entries(options.restoredPeerPlayers)) {
        if (peerId === options.hostPeerId || !playerId || playerId === options.hostPlayerId) continue;
        this.unclaimedRestoredPeers.set(peerId, {
          playerId,
          lastInputSequence: options.restoredPlayerSequences?.[playerId] ?? 0,
          createdAt: now,
        });
      }
      this.currentPlayerCount = Math.min(options.room.maxPlayers, 1 + this.unclaimedRestoredPeers.size);
    }
  }

  async start(): Promise<void> {
    this.contentHash = await hashGameSetup(this.setup);
    this.log(describeRtcConfig(await getRtcConfig({ relayOnly: this.options.relayOnly })));
    if (this.destroyed) return;
    try {
      await this.options.directory.advertiseRoom(this.currentRoomInfo());
    } catch (error: unknown) {
      this.log(`room advertise failed: ${readError(error)}`);
    }
    if (this.destroyed) {
      await this.options.directory.closeRoom(this.options.room.roomId, this.fencingToken > 0n ? wireRoomCounter(this.fencingToken) : undefined);
      return;
    }
    this.lastPeerTimeoutCheckAt = Date.now();
    this.heartbeatHandle = window.setInterval(() => this.heartbeat(), 2_000);
    this.statsHandle = window.setInterval(() => void this.reportStats(), 1_000);
    this.unsubscribeSignals = this.options.directory.subscribeSignals(this.options.hostPeerId, (signal) => {
      void this.handleSignal(signal);
    });
    this.lastTiming = this.options.engine.tickTiming();
    this.unsubscribeTiming = this.options.engine.onTiming((timing) => this.handleTickTiming(timing));
  }

  broadcastSnapshot(snapshot: EngineSnapshot): void {
    if (this.destroyed) return;
    const now = performance.now();
    const prepared = prepareSnapshot(snapshot, this.worldBounds);
    for (const peer of this.peers.values()) this.sendPeerSnapshot(peer, prepared, now);
  }

  onLog(listener: LogListener): () => void {
    this.logListeners.add(listener);
    return () => this.logListeners.delete(listener);
  }

  onStats(listener: StatsListener): () => void {
    this.statsListeners.add(listener);
    return () => this.statsListeners.delete(listener);
  }

  onQuickChat(listener: QuickChatListener): () => void {
    this.quickChatListeners.add(listener);
    return () => this.quickChatListeners.delete(listener);
  }

  sendQuickChat(presetId: QuickChatPresetId): { ok: true } | { ok: false; error: string } {
    if (this.destroyed) {
      return { ok: false, error: 'Room closed' };
    }
    const nowMs = Date.now();
    const limit = consumeRateLimitToken(this.hostQuickChatBucket, nowMs);
    if (!limit.allowed) {
      return { ok: false, error: `Slow down — try again in ${Math.ceil(limit.retryAfterMs / 1000)}s` };
    }
    this.hostQuickChatBucket = limit.next;
    this.broadcastQuickChat({
      messageId: createId('qchat'),
      fromPeerId: this.options.hostPeerId,
      displayName: this.options.room.hostDisplayName?.trim().slice(0, MAX_PEER_DISPLAY_NAME_LENGTH) || 'Host',
      presetId,
      sentAtMs: nowMs,
    });
    return { ok: true };
  }

  destroy(options: { closeRoom?: boolean } = {}): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.heartbeatHandle !== undefined) {
      window.clearInterval(this.heartbeatHandle);
    }
    if (this.statsHandle !== undefined) {
      window.clearInterval(this.statsHandle);
    }
    this.unsubscribeSignals?.();
    this.unsubscribeTiming?.();
    if (options.closeRoom !== false) {
      void Promise.resolve(this.options.directory.closeRoom(this.options.room.roomId, this.fencingToken > 0n ? wireRoomCounter(this.fencingToken) : undefined)).catch((error: unknown) => this.log(`room close failed: ${readError(error)}`));
    }
    for (const [peerId, peer] of Array.from(this.peers)) {
      this.closePeer(peerId, peer, options.closeRoom !== false);
    }
  }

  private sendPeerSnapshot(peer: PeerState, prepared: PreparedSnapshot, now: number): void {
    if (peer.disconnectedAt !== undefined || !peer.playerId || !peer.keyframeReady) {
      return;
    }
    const channel = peer.snapshotChannel;
    if (channel?.readyState !== 'open') {
      return;
    }
    peer.maxBacklogBytes = Math.max(peer.maxBacklogBytes, channel.bufferedAmount);
    this.backlogBytes = Math.max(this.backlogBytes, channel.bufferedAmount);
    if (prepared.tick <= peer.lastSnapshotTick) {
      peer.coalescedSnapshots += 1;
      this.coalescedSnapshots += 1;
      return;
    }
    if (channel.bufferedAmount > MAX_SNAPSHOT_BUFFERED_AMOUNT) {
      peer.droppedSnapshots += 1;
      this.droppedSnapshots += 1;
      return;
    }
    try {
      const frame = peer.snapshotEncoder.encodePrepared(prepared, canSendKeyframe(peer, now));
      if (!frame) return;
      const target = frame.keyframe ? peer.keyframeChannel! : channel;
      for (const packet of frame.packets) target.send(packet as Uint8Array<ArrayBuffer>);
      if (frame.keyframe) {
        peer.keyframeTick = frame.tick;
        peer.keyframeSentAt = now;
      }
      this.bytesSent += frame.packets.reduce((sum, packet) => sum + packet.byteLength, 0);
      peer.lastSnapshotBytes = Math.max(...frame.packets.map(packet => packet.byteLength));
    } catch (error: unknown) {
      peer.droppedSnapshots += 1;
      this.droppedSnapshots += 1;
      this.log(`snapshot send failed: ${readError(error)}`);
      return;
    }
    peer.lastSnapshotTick = prepared.tick;
    this.lastSnapshotBytes = peer.lastSnapshotBytes;
  }

  private handleTickTiming(timing: EngineTickTiming): void {
    if (this.destroyed) return;
    const previous = this.lastTiming;
    this.lastTiming = timing;
    if (previous && previous.intervalMs === timing.intervalMs) {
      const elapsed = timing.nextTickAtMs - previous.nextTickAtMs;
      const phaseShift = Math.abs(elapsed - Math.round(elapsed / timing.intervalMs) * timing.intervalMs);
      if (phaseShift <= 3) return;
    }
    const message = encodeMessage({ type: 'timing', timing });
    for (const peer of this.peers.values()) {
      if (peer.controlChannel?.readyState === 'open') { peer.controlChannel.send(message); this.bytesSent += message.length; }
    }
  }

  private heartbeat(): void {
    this.checkPeerTimeouts();
    if (this.options.directory.heartbeatRoom && this.fencingToken > 0) {
      const info = this.currentRoomInfo();
      const currentTick = this.options.getCurrentTick?.() ?? this.lastTiming?.tick ?? 0;
      void Promise.resolve(
        this.options.directory.heartbeatRoom(info.roomId, info.playerCount, info.status, wireRoomCounter(this.fencingToken), currentTick),
      ).catch((error: unknown) => this.log(`room heartbeat failed: ${readError(error)}`));
      return;
    }
    this.publishRoomState('room heartbeat failed');
  }

  private currentRoomInfo(): RoomInfo {
    return {
      ...this.options.room,
      gameId: this.setup.gameId,
      gameVersion: this.setup.version,
      contentHash: this.contentHash,
      playerCount: this.currentPlayerCount,
      status: this.currentPlayerCount >= this.options.room.maxPlayers ? 'full' : 'open',
      fencingToken: this.fencingToken > 0n ? wireRoomCounter(this.fencingToken) : this.options.room.fencingToken,
      lastHeartbeat: Date.now(),
    };
  }

  private publishRoomState(errorPrefix: string): void {
    if (this.destroyed) return;
    void Promise.resolve(this.options.directory.advertiseRoom(this.currentRoomInfo())).catch((error: unknown) => this.log(`${errorPrefix}: ${readError(error)}`));
  }

  private async handleSignal(signal: RoomSignal): Promise<void> {
    if (signal.roomId !== this.options.room.roomId) {
      return;
    }
    if (signal.kind === 'offer') {
      await this.acceptOffer(signal);
      return;
    }
    const peer = this.peers.get(signal.fromPeerId);
    if (signal.kind !== 'ice') {
      return;
    }
    if (!peer) {
      this.queuePendingIce(signal);
      return;
    }
    await this.addIceToPeer(peer, signal);
  }

  private async acceptOffer(signal: RoomSignal): Promise<void> {
    const offerPayload = unwrapSignalPayload<RTCSessionDescriptionInit>(signal.payload);
    const sessionId = offerPayload.sessionId ?? signal.signalId;
    const existing = this.peers.get(signal.fromPeerId);
    if (existing) {
      this.closePeerTransport(existing, false);
    }

    const connection = new RTCPeerConnection(await getRtcConfig({ relayOnly: this.options.relayOnly }));
    const peerState: PeerState = {
      connection,
      snapshotEncoder: new SnapshotEncoder(this.worldBounds, this.tickRate * 2, SNAPSHOT_WIRE_VERSION, this.fencingToken),
      playerId: existing?.playerId,
      displayName: existing?.displayName,
      sessionId,
      remoteDescriptionReady: false,
      pendingIce: [],
      lastHeardAt: Date.now(),
      lastReceivedInputSequence: existing?.lastReceivedInputSequence ?? 0,
      lastSnapshotTick: -1,
      droppedSnapshots: 0,
      coalescedSnapshots: 0,
      lastSnapshotBytes: 0,
      maxBacklogBytes: 0,
    };
    this.peers.set(signal.fromPeerId, peerState);
    if (existing?.playerId) {
      this.log(`peer reconnected: ${shortPeer(signal.fromPeerId)}`);
    }
    this.bindConnectionLogs(connection, `host<-${shortPeer(signal.fromPeerId)}`);

    connection.onicecandidate = (event) => {
      if (event.candidate) {
        void Promise.resolve(
          this.options.directory.sendSignal(
            makeSignal(this.options.room.roomId, this.options.hostPeerId, signal.fromPeerId, 'ice', wrapSignalPayload(sessionId, event.candidate.toJSON())),
          ),
        ).catch((error: unknown) => this.log(`ice send failed: ${readError(error)}`));
      }
    };
    connection.onicecandidateerror = (event) => {
      this.log(`${shortPeer(signal.fromPeerId)} ice candidate error ${event.errorCode}: ${event.errorText || 'unknown error'}`);
    };
    connection.ondatachannel = (event) => {
      this.configureHostChannel(signal.fromPeerId, peerState, event.channel);
    };

    await connection.setRemoteDescription(offerPayload.value);
    peerState.remoteDescriptionReady = true;
    await this.flushPeerIce(peerState);
    const answer = await connection.createAnswer();
    await connection.setLocalDescription(answer);
    await this.options.directory.sendSignal(
      makeSignal(
        this.options.room.roomId,
        this.options.hostPeerId,
        signal.fromPeerId,
        'answer',
        wrapSignalPayload(sessionId, answer),
        this.fencingToken > 0n ? wireRoomCounter(this.fencingToken) : undefined,
      ),
    );
    this.log(`answer sent to ${signal.fromPeerId}`);
    await this.flushQueuedIce(signal.fromPeerId, peerState);
  }

  private configureHostChannel(peerId: string, peer: PeerState, channel: RTCDataChannel): void {
    if (channel.label === CONTROL_CHANNEL_LABEL) {
      peer.controlChannel = channel;
    }
    if (channel.label === INPUT_CHANNEL_LABEL) {
      peer.inputChannel = channel;
    }
    if (channel.label === SNAPSHOT_CHANNEL_LABEL) {
      peer.snapshotChannel = channel;
    }
    if (channel.label === KEYFRAME_CHANNEL_LABEL) peer.keyframeChannel = channel;

    channel.onopen = () => {
      peer.lastHeardAt = Date.now();
      peer.disconnectedAt = undefined;
      this.log(`${channel.label} open: ${peerId}`);
    };
    channel.onerror = () => this.log(`${channel.label} error: ${peerId}`);
    channel.onmessage = (event: MessageEvent<string>) => {
      if (this.peers.get(peerId) !== peer || typeof event.data !== 'string') return;
      const receivedAtMs = performance.timeOrigin + performance.now();
      const message = decodeClientMessage(event.data);
      if (!message) {
        return;
      }
      this.handlePeerMessage(peerId, peer, channel, message, receivedAtMs);
    };
    channel.onclose = () => {
      if (this.peers.get(peerId) !== peer || channel !== peer.controlChannel) {
        return;
      }
      this.disconnectPeer(peerId, peer);
      this.log(`peer disconnected: ${peerId}`);
    };
  }

  private handlePeerMessage(peerId: string, peer: PeerState, channel: RTCDataChannel, message: ClientToHostMessage, receivedAtMs: number): void {
    peer.lastHeardAt = Date.now();
    peer.disconnectedAt = undefined;
    if (message.type === 'hello') {
      this.handleHello(peerId, peer, channel, message.displayName);
      return;
    }
    if (message.type === 'leave') {
      this.closePeer(peerId, peer, false);
      this.log(`peer left: ${peerId}`);
      return;
    }
    if (message.type === 'ping') {
      if (peer.controlChannel?.readyState === 'open') {
        const response = encodeMessage({ type: 'pong', sentAtMs: message.sentAtMs, receivedAtMs,
          serverSentAtMs: performance.timeOrigin + performance.now(), timing: this.options.engine.tickTiming() });
        peer.controlChannel.send(response);
        this.bytesSent += response.length;
      }
      return;
    }
    if (message.type === 'snapshot-ack' && channel === peer.controlChannel) {
      if (peer.snapshotEncoder.acknowledge(message.tick)) {
        peer.keyframeReady = true;
        if (message.tick === -1 || (peer.keyframeTick !== undefined && message.tick >= peer.keyframeTick)) peer.keyframeTick = undefined;
      }
      return;
    }
    if (message.type === 'quick-chat' && channel === peer.controlChannel && peer.playerId) {
      const nowMs = Date.now();
      const limit = consumeRateLimitToken(peer.quickChatBucket, nowMs);
      if (!limit.allowed) return;
      peer.quickChatBucket = limit.next;
      this.broadcastQuickChat({
        messageId: createId('qchat'),
        fromPeerId: peerId,
        displayName: peer.displayName || 'Player',
        presetId: message.presetId,
        sentAtMs: nowMs,
      });
      return;
    }
    if (message.type === 'input' && peer.playerId) {
      this.applyPeerInputs(peer, message);
    }
  }

  private broadcastQuickChat(event: QuickChatEvent): void {
    const encoded = encodeMessage({ type: 'quick-chat', ...event });
    for (const peer of this.peers.values()) {
      if (peer.controlChannel?.readyState === 'open') {
        peer.controlChannel.send(encoded);
        this.bytesSent += encoded.length;
      }
    }
    for (const listener of this.quickChatListeners) {
      listener(event);
    }
  }

  private handleHello(peerId: string, peer: PeerState, channel: RTCDataChannel, displayName: string): void {
    let validatedName: string;
    try {
      validatedName = validateSafeName(displayName, MAX_PEER_DISPLAY_NAME_LENGTH, 'displayName');
    } catch (error: unknown) {
      if (peer.playerId && peer.displayName) {
        return;
      }
      const reason = readError(error);
      const target = peer.controlChannel?.readyState === 'open' ? peer.controlChannel : channel;
      const notice = encodeMessage({ type: 'notice', message: reason });
      target.send(notice);
      this.bytesSent += notice.length;
      const closed = encodeMessage({ type: 'host-closed' });
      target.send(closed);
      this.bytesSent += closed.length;
      this.log(`join rejected (${reason}): ${shortPeer(peerId)}`);
      this.closePeer(peerId, peer, false);
      return;
    }
    const normalizedDisplayName = peer.displayName ?? validatedName;
    const reclaimed = !peer.playerId ? this.unclaimedRestoredPeers.get(peerId) : undefined;
    const rejoiningPlayer = Boolean(peer.playerId || reclaimed);
    peer.displayName = normalizedDisplayName;
    if (reclaimed) {
      this.unclaimedRestoredPeers.delete(peerId);
      peer.playerId = reclaimed.playerId;
      peer.lastReceivedInputSequence = Math.max(peer.lastReceivedInputSequence, reclaimed.lastInputSequence);
    }
    if (!peer.playerId && this.currentPlayerCount >= this.options.room.maxPlayers) {
      const target = peer.controlChannel?.readyState === 'open' ? peer.controlChannel : channel;
      const notice = encodeMessage({ type: 'notice', message: 'room is full' });
      target.send(notice);
      this.bytesSent += notice.length;
      const closed = encodeMessage({ type: 'host-closed' });
      target.send(closed);
      this.bytesSent += closed.length;
      this.log(`join rejected (room full): ${shortPeer(peerId)}`);
      this.closePeer(peerId, peer, false);
      return;
    }
    if (!peer.playerId) {
      peer.playerId = createId('player');
      const team = this.chooseTeamForNewPeer();
      this.currentPlayerCount += 1;
      this.options.engine.addPlayer({
        playerId: peer.playerId,
        peerId,
        displayName: normalizedDisplayName,
        hue: hueFromString(peer.playerId),
        local: false,
        team,
      });
      this.publishRoomState('room heartbeat failed');
    }
    const response = encodeMessage({ type: 'welcome', playerId: peer.playerId, room: this.currentRoomInfo(), setup: this.setup, snapshotWireVersion: SNAPSHOT_WIRE_VERSION });
    const target = peer.controlChannel?.readyState === 'open' ? peer.controlChannel : channel;
    target.send(response);
    this.bytesSent += response.length;
    this.log(`${normalizedDisplayName} ${rejoiningPlayer ? 'rejoined' : 'joined'}`);
  }

  private applyPeerInputs(peer: PeerState, message: Extract<ClientToHostMessage, { type: 'input' }>): void {
    const inputs = [...(message.redundantInputs ?? []), message.input].sort((a, b) => a.sequence - b.sequence);
    for (const input of inputs) {
      if (input.sequence <= peer.lastReceivedInputSequence) {
        continue;
      }
      peer.lastReceivedInputSequence = input.sequence;
      this.options.engine.submitInput(peer.playerId ?? '', input);
    }
  }

  private async addIceToPeer(peer: PeerState, signal: RoomSignal): Promise<void> {
    const icePayload = unwrapSignalPayload<RTCIceCandidateInit>(signal.payload);
    if (icePayload.sessionId && icePayload.sessionId !== peer.sessionId) {
      return;
    }
    if (!peer.remoteDescriptionReady) {
      peer.pendingIce.push(icePayload.value);
      return;
    }
    await peer.connection.addIceCandidate(icePayload.value).catch((error: unknown) => this.log(`host ice add failed: ${readError(error)}`));
  }

  private async flushPeerIce(peer: PeerState): Promise<void> {
    const pending = peer.pendingIce.splice(0);
    for (const candidate of pending) {
      await peer.connection.addIceCandidate(candidate).catch((error: unknown) => this.log(`host queued ice failed: ${readError(error)}`));
    }
  }

  private chooseTeamForNewPeer(): string {
    const teams = this.teams;
    if (teams.length === 0) {
      return 'players';
    }
    const index = this.currentPlayerCount % teams.length;
    return teams[index].id;
  }

  private queuePendingIce(signal: RoomSignal): void {
    const signals = this.pendingIceByPeer.get(signal.fromPeerId) ?? [];
    signals.push(signal);
    this.pendingIceByPeer.set(signal.fromPeerId, signals.slice(-16));
  }

  private async flushQueuedIce(peerId: string, peer: PeerState): Promise<void> {
    const signals = this.pendingIceByPeer.get(peerId) ?? [];
    this.pendingIceByPeer.delete(peerId);
    for (const signal of signals) {
      await this.addIceToPeer(peer, signal);
    }
  }

  private disconnectPeer(peerId: string, peer: PeerState): void {
    if (this.peers.get(peerId) !== peer) {
      return;
    }
    const now = Date.now();
    peer.lastHeardAt = now;
    peer.disconnectedAt = now;
    this.closePeerTransport(peer, false);
  }

  private closePeer(peerId: string, peer: PeerState, notifyHostClosed: boolean): void {
    let removedPlayer = false;
    if (peer.playerId) {
      removedPlayer = true;
      this.options.engine.removePlayer(peer.playerId);
      this.currentPlayerCount = Math.max(1, this.currentPlayerCount - 1);
    }
    this.closePeerTransport(peer, notifyHostClosed);
    this.peers.delete(peerId);
    this.pendingIceByPeer.delete(peerId);
    if (removedPlayer) {
      this.publishRoomState('room heartbeat failed');
    }
  }

  private closePeerTransport(peer: PeerState, notifyHostClosed: boolean): void {
    if (notifyHostClosed && peer.controlChannel?.readyState === 'open') {
      try {
        peer.controlChannel.send(encodeMessage({ type: 'host-closed' }));
      } catch {
        // The channel may already be closing.
      }
    }
    for (const channel of [peer.controlChannel, peer.inputChannel, peer.snapshotChannel, peer.keyframeChannel]) {
      if (channel) {
        channel.onclose = null;
        channel.onerror = null;
        channel.onmessage = null;
        channel.onopen = null;
        channel.close();
      }
    }
    peer.controlChannel = undefined;
    peer.inputChannel = undefined;
    peer.snapshotChannel = undefined;
    peer.keyframeChannel = undefined;
    peer.connection.onconnectionstatechange = null;
    peer.connection.onicecandidate = null;
    peer.connection.onicecandidateerror = null;
    peer.connection.oniceconnectionstatechange = null;
    peer.connection.ondatachannel = null;
    peer.connection.close();
  }

  private checkPeerTimeouts(): void {
    const now = Date.now();
    const elapsedSinceLastCheck = now - this.lastPeerTimeoutCheckAt;
    this.lastPeerTimeoutCheckAt = now;
    if (elapsedSinceLastCheck > HOST_PEER_TIMEOUT_MS) {
      for (const peer of this.peers.values()) {
        peer.lastHeardAt = now;
        if (peer.disconnectedAt !== undefined) {
          peer.disconnectedAt = now;
        }
      }
      return;
    }
    for (const [peerId, peer] of Array.from(this.peers)) {
      if (now - peer.lastHeardAt <= HOST_PEER_TIMEOUT_MS) {
        continue;
      }
      this.log(`peer timed out: ${peerId}`);
      this.closePeer(peerId, peer, false);
    }
    let expiredRestored = false;
    for (const [peerId, entry] of Array.from(this.unclaimedRestoredPeers)) {
      if (now - entry.createdAt <= HOST_PEER_TIMEOUT_MS) continue;
      this.unclaimedRestoredPeers.delete(peerId);
      this.options.engine.removePlayer(entry.playerId);
      this.currentPlayerCount = Math.max(1, this.currentPlayerCount - 1);
      expiredRestored = true;
      this.log(`unclaimed migrated peer timed out: ${peerId}`);
    }
    if (expiredRestored) {
      this.publishRoomState('room heartbeat failed');
    }
  }

  private bindConnectionLogs(connection: RTCPeerConnection, label: string): void {
    connection.onconnectionstatechange = () => this.log(`${label} connection ${connection.connectionState}`);
    connection.oniceconnectionstatechange = () => this.log(`${label} ice ${connection.iceConnectionState}`);
  }

  private async reportStats(): Promise<void> {
    await this.refreshConnectionStats();
    const now = performance.now();
    const elapsedSeconds = Math.max(0.001, (now - this.lastStatsAt) / 1000);
    const bytesPerSecond = (this.bytesSent - this.lastBytesSent) / elapsedSeconds;
    this.lastStatsAt = now;
    this.lastBytesSent = this.bytesSent;
    const peers = Array.from(this.peers.values()).filter((peer) => peer.disconnectedAt === undefined);
    const candidateType = peers.find((peer) => peer.candidateType === 'relay')?.candidateType ?? peers.find((peer) => peer.candidateType)?.candidateType ?? 'unknown';
    const rttMs = average(peers.map((peer) => peer.rttMs).filter((value): value is number => value !== undefined));
    const backlogBytes = Math.max(this.backlogBytes, ...peers.map((peer) => Math.max(peer.snapshotChannel?.bufferedAmount ?? 0, peer.keyframeChannel?.bufferedAmount ?? 0)));
    const stats: NetDiagnostics = {
      role: 'host',
      peers: peers.length,
      candidateType,
      relay: candidateType === 'relay',
      rttMs,
      bytesPerSecond,
      lastSnapshotBytes: this.lastSnapshotBytes,
      droppedSnapshots: this.droppedSnapshots,
      coalescedSnapshots: this.coalescedSnapshots,
      backlogBytes,
    };
    this.backlogBytes = 0;
    for (const listener of this.statsListeners) {
      listener(stats);
    }
  }

  private async refreshConnectionStats(): Promise<void> {
    for (const peer of this.peers.values()) {
      if (peer.disconnectedAt !== undefined) {
        continue;
      }
      await refreshPeerConnectionStats(peer.connection, (stats) => {
        peer.candidateType = stats.candidateType ?? peer.candidateType;
        peer.rttMs = stats.rttMs ?? peer.rttMs;
        if (peer.playerId && peer.rttMs !== undefined) {
          this.options.engine.setPlayerLatency?.(peer.playerId, peer.rttMs);
        }
      });
    }
  }

  private log(message: string): void {
    for (const listener of this.logListeners) {
      listener(message);
    }
  }
}

export class ClientSession {
  private connection?: RTCPeerConnection;
  private controlChannel?: RTCDataChannel;
  private inputChannel?: RTCDataChannel;
  private snapshotChannel?: RTCDataChannel;
  private keyframeChannel?: RTCDataChannel;
  private unsubscribeSignals?: () => void;
  private unsubscribeRooms?: () => void;
  private hostSilenceHandle?: number;
  private statsHandle?: number;
  private currentRoom?: RoomInfo;
  private advertisedRoom?: RoomInfo;
  private sessionId = createId('session');
  private readonly pendingIce: RTCIceCandidateInit[] = [];
  private readonly pendingInputQueue = new PendingInputQueue();
  private remoteDescriptionReady = false;
  private readonly snapshotListeners = new Set<SnapshotListener>();
  private readonly welcomeListeners = new Set<WelcomeListener>();
  private readonly logListeners = new Set<LogListener>();
  private readonly disconnectListeners = new Set<(reason?: string) => void>();
  private readonly statsListeners = new Set<StatsListener>();
  private readonly quickChatListeners = new Set<QuickChatListener>();
  private localPlayerId?: string;
  private disconnected = false;
  private lastHostMessageAt = 0;
  private firstSnapshotDeadline = 0;
  private sawRoomInDirectory = false;
  private roomMissingSince: number | undefined;
  private receivedFirstSnapshot = false;
  private reconnectPromise?: Promise<void>;
  private bytesReceived = 0;
  private lastBytesReceived = 0;
  private lastStatsAt = performance.now();
  private lastSnapshotBytes = 0;
  private backlogBytes = 0;
  private candidateType = 'unknown';
  private rttMs: number | undefined;
  private readonly clock = new AffineClockSync();
  private readonly outstandingPings = new Set<number>();
  private snapshotDecoder?: SnapshotDecoder;
  private inputSendHandle?: number;
  private lastSentInputSequence = -1;
  private latestSnapshotTick = -1;
  private lastKeyframeRequestAt = -Infinity;
  private minFencingToken = 0n;
  private transportHostPeerId?: string;

  constructor(
    private readonly options: {
      directory: RoomDirectory;
      peerId: string;
      displayName: string;
      relayOnly?: boolean;
    },
  ) {}

  setMinFencingToken(token: RoomCounter | bigint): void {
    const next = readRoomCounter(token);
    if (next > this.minFencingToken) {
      this.minFencingToken = next;
      this.snapshotDecoder?.setMinFencingToken(this.minFencingToken);
      this.latestSnapshotTick = -1;
    }
  }

  latestTick(): number {
    return Math.max(0, this.latestSnapshotTick);
  }

  currentRttMs(): number {
    return this.rttMs ?? this.clock.stats().rttMs ?? 0;
  }

  async retargetHost(room: RoomInfo): Promise<void> {
    if (room.fencingToken !== undefined) {
      this.setMinFencingToken(room.fencingToken);
    }
    await this.reconnectPromise;
    if (!this.disconnected && this.transportHostPeerId !== room.hostPeerId) {
      await this.requestReconnect('host migrated');
    }
  }

  async connect(room: RoomInfo, options: { preserveSnapshotState?: boolean } = {}): Promise<void> {
    this.cleanupTransport();
    this.currentRoom = room;
    this.setMinFencingToken(room.fencingToken ?? 0);
    this.disconnected = false;
    const sessionId = createId('session');
    this.sessionId = sessionId;
    this.remoteDescriptionReady = false;
    this.pendingIce.length = 0;
    this.lastHostMessageAt = Date.now();
    this.sawRoomInDirectory = options.preserveSnapshotState ? this.sawRoomInDirectory : false;
    this.roomMissingSince = undefined;
    if (!options.preserveSnapshotState) {
      this.advertisedRoom = room;
      this.receivedFirstSnapshot = false;
      this.firstSnapshotDeadline = this.lastHostMessageAt + CLIENT_CONNECT_TIMEOUT_MS;
    }
    const rtcConfig = await getRtcConfig({ relayOnly: this.options.relayOnly });
    if (this.disconnected || this.sessionId !== sessionId) return;
    this.log(describeRtcConfig(rtcConfig));
    const connection = new RTCPeerConnection(rtcConfig);
    this.connection = connection;
    this.controlChannel = this.connection.createDataChannel(CONTROL_CHANNEL_LABEL);
    this.inputChannel = this.connection.createDataChannel(INPUT_CHANNEL_LABEL, { ordered: false, maxRetransmits: 1 });
    this.snapshotChannel = this.connection.createDataChannel(SNAPSHOT_CHANNEL_LABEL, { ordered: false, maxRetransmits: 0 });
    this.keyframeChannel = this.connection.createDataChannel(KEYFRAME_CHANNEL_LABEL, { ordered: true });
    this.bindConnectionLogs(this.connection, `client->${shortPeer(room.hostPeerId)}`);
    this.configureClientChannels();
    this.unsubscribeRooms = this.options.directory.subscribeRooms((rooms) => this.handleRooms(rooms));
    this.hostSilenceHandle = window.setInterval(() => this.checkHostSilence(), 1_000);
    this.statsHandle = window.setInterval(() => void this.reportStats(), 1_000);

    this.connection.onicecandidate = (event) => {
      if (event.candidate) {
        void Promise.resolve(
          this.options.directory.sendSignal(makeSignal(room.roomId, this.options.peerId, room.hostPeerId, 'ice', wrapSignalPayload(sessionId, event.candidate.toJSON()))),
        ).catch((error: unknown) => this.log(`ice send failed: ${readError(error)}`));
      }
    };
    this.connection.onicecandidateerror = (event) => {
      this.log(`client ice candidate error ${event.errorCode}: ${event.errorText || 'unknown error'}`);
    };

    await this.sendJoinOffer(room, connection, sessionId);
  }

  private async sendJoinOffer(room: RoomInfo, connection: RTCPeerConnection, sessionId: string): Promise<void> {
    await this.options.directory.requestJoinRoom?.(room.roomId, this.options.peerId, this.options.displayName);
    if (this.connection !== connection) return;

    this.unsubscribeSignals = this.options.directory.subscribeSignals(this.options.peerId, (signal) => {
      void this.handleSignal(signal);
    });

    const offer = await connection.createOffer();
    if (this.connection !== connection) return;
    await connection.setLocalDescription(offer);
    if (this.connection !== connection) return;
    await this.options.directory.sendSignal(makeSignal(room.roomId, this.options.peerId, room.hostPeerId, 'offer', wrapSignalPayload(sessionId, offer)));
    if (this.connection !== connection) return;
    this.transportHostPeerId = room.hostPeerId;
    this.log(`offer sent to ${room.name}`);
  }

  submitInput(input: PlayerInput): void {
    this.pendingInputQueue.push(input);
    this.scheduleInputSend();
  }

  private scheduleInputSend(): void {
    if (this.inputSendHandle !== undefined || this.inputChannel?.readyState !== 'open') return;
    const delay = this.clock.inputDelayMs(performance.now());
    if (delay < 1) { this.flushInput(); return; }
    this.inputSendHandle = window.setTimeout(() => {
      this.inputSendHandle = undefined;
      this.flushInput();
    }, delay);
  }

  private flushInput(): void {
    const channel = this.inputChannel;
    const input = this.pendingInputQueue.snapshot().at(-1);
    if (!input || input.sequence <= this.lastSentInputSequence) return;
    if (channel?.readyState === 'open') {
      const message = encodeMessage({ type: 'input', input, redundantInputs: this.pendingInputQueue.redundantEventInputs() });
      channel.send(message);
      this.lastSentInputSequence = input.sequence;
      this.backlogBytes = Math.max(this.backlogBytes, channel.bufferedAmount);
    }
  }

  pendingInputs(): PlayerInput[] {
    return this.pendingInputQueue.snapshot();
  }

  onSnapshot(listener: SnapshotListener): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  onWelcome(listener: WelcomeListener): () => void {
    this.welcomeListeners.add(listener);
    return () => this.welcomeListeners.delete(listener);
  }

  onLog(listener: LogListener): () => void {
    this.logListeners.add(listener);
    return () => this.logListeners.delete(listener);
  }

  onStats(listener: StatsListener): () => void {
    this.statsListeners.add(listener);
    return () => this.statsListeners.delete(listener);
  }

  onDisconnect(listener: (reason?: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  onQuickChat(listener: QuickChatListener): () => void {
    this.quickChatListeners.add(listener);
    return () => this.quickChatListeners.delete(listener);
  }

  sendQuickChat(presetId: QuickChatPresetId): { ok: true } | { ok: false; error: string } {
    if (this.disconnected || this.controlChannel?.readyState !== 'open') {
      return { ok: false, error: 'Not connected to host yet' };
    }
    this.controlChannel.send(encodeMessage({ type: 'quick-chat', presetId }));
    return { ok: true };
  }

  destroy(): void {
    const shouldLeaveRoom = !this.disconnected;
    const room = this.currentRoom;
    if (shouldLeaveRoom) {
      this.sendLeave();
      if (room) {
        void Promise.resolve(this.options.directory.leaveRoom?.(room.roomId, this.options.peerId)).catch((error: unknown) => this.log(`room leave failed: ${readError(error)}`));
      }
    }
    this.disconnected = true;
    this.cleanupTransport();
    this.pendingIce.length = 0;
    this.currentRoom = undefined;
    this.localPlayerId = undefined;
    this.sawRoomInDirectory = false;
    this.roomMissingSince = undefined;
    this.receivedFirstSnapshot = false;
    this.lastHostMessageAt = 0;
  }

  private handleRooms(rooms: RoomInfo[]): void {
    if (this.disconnected || !this.currentRoom) {
      return;
    }
    const currentRoom = rooms.find((room) => room.roomId === this.currentRoom?.roomId);
    if (currentRoom && currentRoom.status !== 'closed') {
      this.currentRoom = currentRoom;
      this.sawRoomInDirectory = true;
      this.roomMissingSince = undefined;
      if (this.receivedFirstSnapshot && Date.now() - this.lastHostMessageAt > CLIENT_RECONNECT_AFTER_SILENCE_MS) {
        this.requestReconnect('room visible after host silence');
      }
      return;
    }
    if (!this.sawRoomInDirectory || !this.localPlayerId) {
      return;
    }
    if (currentRoom?.status === 'closed') {
      this.log('room closed');
      this.notifyDisconnect();
      return;
    }
    const now = Date.now();
    this.roomMissingSince ??= now;
    if (now - this.roomMissingSince > CLIENT_ROOM_MISSING_GRACE_MS) {
      this.log('room missing');
      this.notifyDisconnect();
    }
  }

  private async handleSignal(signal: RoomSignal): Promise<void> {
    if (!this.connection || signal.toPeerId !== this.options.peerId || signal.roomId !== this.currentRoom?.roomId) {
      return;
    }
    if (signal.kind === 'answer') {
      const answerPayload = unwrapSignalPayload<RTCSessionDescriptionInit>(signal.payload);
      if (answerPayload.sessionId && answerPayload.sessionId !== this.sessionId) {
        return;
      }
      await this.connection.setRemoteDescription(answerPayload.value);
      this.remoteDescriptionReady = true;
      await this.flushIce();
      this.log('answer received');
      return;
    }
    if (signal.kind === 'ice') {
      const icePayload = unwrapSignalPayload<RTCIceCandidateInit>(signal.payload);
      if (icePayload.sessionId && icePayload.sessionId !== this.sessionId) {
        return;
      }
      if (!this.remoteDescriptionReady) {
        this.pendingIce.push(icePayload.value);
        return;
      }
      await this.connection.addIceCandidate(icePayload.value).catch((error: unknown) => this.log(`client ice add failed: ${readError(error)}`));
    }
  }

  private configureClientChannels(): void {
    this.configureClientControlChannel();
    this.configureClientInputChannel();
    this.configureClientSnapshotChannel();
    this.configureClientSnapshotChannel(true);
    if (!this.connection) {
      return;
    }
    this.connection.onconnectionstatechange = () => {
      const state = this.connection?.connectionState;
      if (state === 'disconnected' || state === 'failed') {
        this.log(`connection ${state}`);
        this.requestReconnect(`connection ${state}`);
        return;
      }
      if (state === 'closed') {
        this.log('connection closed');
        this.requestReconnect('connection closed');
      }
    };
  }

  private configureClientControlChannel(): void {
    const channel = this.controlChannel;
    if (!channel) {
      return;
    }
    channel.onopen = () => {
      channel.send(encodeMessage({ type: 'hello', displayName: this.options.displayName, snapshotWireVersion: SNAPSHOT_WIRE_VERSION }));
      this.sendPing();
      this.log('control channel open');
    };
    channel.onerror = () => this.log('control channel error');
    channel.onclose = () => {
      this.log('control channel closed');
      if (this.receivedFirstSnapshot) {
        this.requestReconnect('control channel closed');
      }
    };
    channel.onmessage = (event: MessageEvent<string>) => this.handleHostMessage(event.data, event.data.length);
  }

  private configureClientInputChannel(): void {
    const channel = this.inputChannel;
    if (!channel) {
      return;
    }
    channel.onopen = () => { this.log('input channel open'); this.scheduleInputSend(); };
    channel.onerror = () => this.log('input channel error');
  }

  private configureClientSnapshotChannel(reliable = false): void {
    const channel = reliable ? this.keyframeChannel : this.snapshotChannel;
    if (!channel) {
      return;
    }
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => this.log(`${channel.label} channel open`);
    channel.onerror = () => this.log(`${channel.label} channel error`);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (channel !== (reliable ? this.keyframeChannel : this.snapshotChannel)) return;
      if (!(event.data instanceof ArrayBuffer) || !this.snapshotDecoder) return;
      this.bytesReceived += event.data.byteLength;
      const result = this.snapshotDecoder.receive(event.data, performance.now(), reliable);
      if (result.needsKeyframe && performance.now() - this.lastKeyframeRequestAt > 1_000) {
        this.sendSnapshotAck(-1);
        this.lastKeyframeRequestAt = performance.now();
      }
      if (result.ackTick !== undefined) this.sendSnapshotAck(result.ackTick);
      if (result.snapshot) this.acceptSnapshot(result.snapshot, event.data.byteLength);
    };
  }

  private sendSnapshotAck(tick: number): void {
    if (this.controlChannel?.readyState === 'open') this.controlChannel.send(encodeMessage({ type: 'snapshot-ack', tick }));
  }

  private async acceptWelcome(message: Extract<HostToClientMessage, { type: 'welcome' }>): Promise<void> {
    const channel = this.controlChannel;
    const setup = message.setup ?? createArenaClassicSetup(message.ruleset);
    try {
      const expectedContent = await hashGameSetup(setup);
      const expectedRules = message.setup ? undefined : await hashRuleset(message.ruleset);
      if (channel !== this.controlChannel || this.disconnected) return;
      if (!matchesAdvertisement(this.advertisedRoom, message.room, setup, expectedContent, expectedRules)) {
        throw new Error('Match setup differs from the advertised room');
      }
    } catch (error) {
      if (channel === this.controlChannel && !this.disconnected) this.notifyDisconnect(readError(error));
      return;
    }
    this.localPlayerId = message.playerId;
    this.snapshotDecoder = new SnapshotDecoder(resolveSetupWorldBounds(setup), this.minFencingToken, SNAPSHOT_WIRE_VERSION, setup.gameId, setup.version);
    for (const listener of this.welcomeListeners) listener(message.playerId, message.room, message.ruleset, setup);
    this.sendSnapshotAck(-1);
  }

  private handleHostMessage(raw: string, bytes: number): void {
    const receivedAt = performance.now();
    const message = decodeHostMessage(raw, reason => this.notifyDisconnect(reason));
    if (!message) {
      return;
    }
    this.bytesReceived += bytes;
    this.lastHostMessageAt = Date.now();
    if (message.type === 'host-closed') {
      this.log('host closed room');
      this.notifyDisconnect();
      return;
    }
    if (message.type === 'welcome') {
      void this.acceptWelcome(message);
      return;
    }
    if (message.type === 'notice') {
      this.log(message.message);
      return;
    }
    if (message.type === 'timing') {
      if (this.clock.updateTiming(message.timing)) {
        if (this.inputSendHandle !== undefined) window.clearTimeout(this.inputSendHandle);
        this.inputSendHandle = undefined;
        this.scheduleInputSend();
      }
      return;
    }
    if (message.type === 'quick-chat') {
      for (const listener of this.quickChatListeners) {
        listener({
          messageId: message.messageId,
          fromPeerId: message.fromPeerId,
          displayName: message.displayName,
          presetId: message.presetId,
          sentAtMs: message.sentAtMs,
        });
      }
      return;
    }
    if (message.type === 'pong') {
      if (!this.outstandingPings.delete(message.sentAtMs)) return;
      this.rttMs = Math.max(0, receivedAt - message.sentAtMs);
      if (message.serverSentAtMs !== undefined) {
        this.clock.observe(message.sentAtMs, message.receivedAtMs, message.serverSentAtMs, receivedAt, message.timing);
      }
    }
  }

  private acceptSnapshot(snapshot: EngineSnapshot, bytes: number): void {
    if (snapshot.tick <= this.latestSnapshotTick) return;
    this.latestSnapshotTick = snapshot.tick;
    this.receivedFirstSnapshot = true;
    this.lastHostMessageAt = Date.now();
    this.lastSnapshotBytes = bytes;
    const local = snapshot.players.find((player) => player.playerId === this.localPlayerId);
    if (local) this.pendingInputQueue.ackUpTo(local.lastInputSequence);
    for (const listener of this.snapshotListeners) listener(snapshot);
  }

  private sendPing(): void {
    if (this.controlChannel?.readyState !== 'open') return;
    const sentAtMs = performance.now();
    this.outstandingPings.add(sentAtMs);
    for (const timestamp of this.outstandingPings) if (sentAtMs - timestamp > 5_000) this.outstandingPings.delete(timestamp);
    this.controlChannel.send(encodeMessage({ type: 'ping', sentAtMs }));
  }

  private checkHostSilence(): void {
    if (this.disconnected) {
      return;
    }
    const now = Date.now();
    const silenceMs = now - this.lastHostMessageAt;
    if (!this.receivedFirstSnapshot) {
      if (now >= this.firstSnapshotDeadline) {
        this.log('connection timed out before first snapshot');
        this.notifyDisconnect();
      } else if (this.transportHostPeerId && !this.remoteDescriptionReady && silenceMs >= CLIENT_RECONNECT_AFTER_SILENCE_MS) {
        this.requestReconnect('offer unanswered');
      }
      return;
    }
    if (silenceMs > CLIENT_RECONNECT_AFTER_SILENCE_MS) {
      this.requestReconnect('host silent');
    }
    if (this.roomMissingSince !== undefined && now - this.roomMissingSince > CLIENT_ROOM_MISSING_GRACE_MS) {
      this.log('room missing');
      this.notifyDisconnect();
    }
  }

  private sendLeave(): void {
    const channel = this.controlChannel;
    if (channel?.readyState !== 'open') {
      return;
    }
    try {
      channel.send(encodeMessage({ type: 'leave' }));
    } catch {
      // The browser may already be tearing down the transport.
    }
  }

  private requestReconnect(reason: string): Promise<void> | undefined {
    if (this.disconnected || !this.currentRoom) return;
    // Refresh can synchronously notify room subscribers and request another reconnect.
    this.reconnectPromise ??= Promise.resolve().then(() => this.reconnect(reason)).finally(() => {
      this.reconnectPromise = undefined;
    });
    return this.reconnectPromise;
  }

  private async reconnect(reason: string): Promise<void> {
    const room = await this.findReconnectRoom();
    if (this.disconnected) {
      return;
    }
    if (!room || room.status === 'migrating') {
      if (!room) this.roomMissingSince ??= Date.now();
      return;
    }
    this.log(`reconnecting: ${reason}`);
    try {
      await this.connect(room, { preserveSnapshotState: true });
    } catch (error: unknown) {
      this.log(`reconnect failed: ${readError(error)}`);
    }
  }

  private async findReconnectRoom(): Promise<RoomInfo | undefined> {
    const roomId = this.currentRoom?.roomId;
    if (!roomId) {
      return undefined;
    }
    try {
      if (typeof this.options.directory.refreshRooms === 'function') {
        await Promise.resolve(this.options.directory.refreshRooms());
      }
    } catch (error: unknown) {
      this.log(`room refresh failed: ${readError(error)}`);
    }
    const room = this.options.directory.listRooms().find((candidate) => candidate.roomId === roomId && candidate.status !== 'closed');
    if (room) {
      this.currentRoom = room;
      this.roomMissingSince = undefined;
    }
    return room;
  }

  private async flushIce(): Promise<void> {
    if (!this.connection) {
      return;
    }
    const pending = this.pendingIce.splice(0);
    for (const candidate of pending) {
      await this.connection.addIceCandidate(candidate).catch((error: unknown) => this.log(`client queued ice failed: ${readError(error)}`));
    }
  }

  private bindConnectionLogs(connection: RTCPeerConnection, label: string): void {
    connection.onconnectionstatechange = () => this.log(`${label} connection ${connection.connectionState}`);
    connection.oniceconnectionstatechange = () => this.log(`${label} ice ${connection.iceConnectionState}`);
  }

  private async reportStats(): Promise<void> {
    this.sendPing();
    if (this.connection) {
      await refreshPeerConnectionStats(this.connection, (stats) => {
        this.candidateType = stats.candidateType ?? this.candidateType;
        this.rttMs = stats.rttMs ?? this.rttMs;
      });
    }
    const now = performance.now();
    const elapsedSeconds = Math.max(0.001, (now - this.lastStatsAt) / 1000);
    const bytesPerSecond = (this.bytesReceived - this.lastBytesReceived) / elapsedSeconds;
    this.lastStatsAt = now;
    this.lastBytesReceived = this.bytesReceived;
    const backlogBytes = Math.max(
      this.backlogBytes,
      this.controlChannel?.bufferedAmount ?? 0,
      this.inputChannel?.bufferedAmount ?? 0,
      this.snapshotChannel?.bufferedAmount ?? 0,
      this.keyframeChannel?.bufferedAmount ?? 0,
    );
    this.backlogBytes = 0;
    const stats: NetDiagnostics = {
      role: 'client',
      peers: this.connection ? 1 : 0,
      candidateType: this.candidateType,
      relay: this.candidateType === 'relay',
      rttMs: this.rttMs,
      bytesPerSecond,
      lastSnapshotBytes: this.lastSnapshotBytes,
      droppedSnapshots: 0,
      coalescedSnapshots: 0,
      backlogBytes,
      pendingInputs: this.pendingInputQueue.size(),
      clockRate: this.clock.stats().rate,
      clockOffsetMs: this.clock.stats().offsetMs,
      clockJitterMs: this.clock.stats().jitterMs,
      clockSamples: this.clock.stats().samples,
    };
    for (const listener of this.statsListeners) {
      listener(stats);
    }
  }

  private log(message: string): void {
    for (const listener of this.logListeners) {
      listener(message);
    }
  }

  private notifyDisconnect(reason?: string): void {
    if (this.disconnected) {
      return;
    }
    this.disconnected = true;
    this.cleanupTransport();
    this.roomMissingSince = undefined;
    for (const listener of this.disconnectListeners) {
      listener(reason);
    }
  }

  private cleanupTransport(): void {
    this.transportHostPeerId = undefined;
    if (this.inputSendHandle !== undefined) window.clearTimeout(this.inputSendHandle);
    this.inputSendHandle = undefined;
    this.lastSentInputSequence = -1;
    this.latestSnapshotTick = -1;
    this.lastKeyframeRequestAt = -Infinity;
    this.clock.reset();
    this.outstandingPings.clear();
    this.snapshotDecoder = undefined;
    this.unsubscribeSignals?.();
    this.unsubscribeSignals = undefined;
    this.unsubscribeRooms?.();
    this.unsubscribeRooms = undefined;
    if (this.hostSilenceHandle !== undefined) {
      window.clearInterval(this.hostSilenceHandle);
      this.hostSilenceHandle = undefined;
    }
    if (this.statsHandle !== undefined) {
      window.clearInterval(this.statsHandle);
      this.statsHandle = undefined;
    }
    for (const channel of [this.controlChannel, this.inputChannel, this.snapshotChannel, this.keyframeChannel]) {
      if (channel) {
        channel.onclose = null;
        channel.onerror = null;
        channel.onmessage = null;
        channel.onopen = null;
        channel.close();
      }
    }
    if (this.connection) {
      this.connection.onconnectionstatechange = null;
      this.connection.onicecandidate = null;
      this.connection.oniceconnectionstatechange = null;
    }
    this.connection?.close();
    this.controlChannel = undefined;
    this.inputChannel = undefined;
    this.snapshotChannel = undefined;
    this.keyframeChannel = undefined;
    this.connection = undefined;
  }
}

function matchesAdvertisement(room: RoomInfo | undefined, welcome: RoomInfo, setup: GameSetup, contentHash: string, rulesHash?: string): boolean {
  if (!room || room.roomId !== welcome.roomId) return false;
  return sameRoomSetup(room, welcome) && sameRoomSetup(welcome, { gameId: setup.gameId, gameVersion: setup.version, contentHash }) &&
    (rulesHash === undefined || (room.rulesetHash === rulesHash && welcome.rulesetHash === rulesHash));
}

function makeSignal(
  roomId: string,
  fromPeerId: string,
  toPeerId: string,
  kind: RoomSignal['kind'],
  payload: unknown,
  fencingToken?: RoomCounter,
): RoomSignal {
  return {
    signalId: createId('signal'),
    roomId,
    fromPeerId,
    toPeerId,
    kind,
    payload,
    ...(fencingToken !== undefined ? { fencingToken } : {}),
    createdAt: Date.now(),
  };
}

async function refreshPeerConnectionStats(connection: RTCPeerConnection, apply: (stats: { candidateType?: string; rttMs?: number }) => void): Promise<void> {
  try {
    const report = await connection.getStats();
    let selectedPairId: string | undefined;
    report.forEach((entry) => {
      const value = entry as RTCStats & Record<string, unknown>;
      if (value.type === 'transport' && typeof value['selectedCandidatePairId'] === 'string') {
        selectedPairId = value['selectedCandidatePairId'];
      }
    });
    let pair: (RTCStats & Record<string, unknown>) | undefined;
    report.forEach((entry) => {
      const value = entry as RTCStats & Record<string, unknown>;
      if (
        (selectedPairId && value.id === selectedPairId) ||
        (value.type === 'candidate-pair' && (value['selected'] === true || (value['nominated'] === true && value['state'] === 'succeeded')))
      ) {
        pair = value;
      }
    });
    if (!pair) {
      return;
    }
    const localCandidateId = typeof pair['localCandidateId'] === 'string' ? pair['localCandidateId'] : undefined;
    const remoteCandidateId = typeof pair['remoteCandidateId'] === 'string' ? pair['remoteCandidateId'] : undefined;
    const localCandidate = localCandidateId ? (report.get(localCandidateId) as (RTCStats & Record<string, unknown>) | undefined) : undefined;
    const remoteCandidate = remoteCandidateId ? (report.get(remoteCandidateId) as (RTCStats & Record<string, unknown>) | undefined) : undefined;
    const candidateType = readCandidateType(localCandidate) ?? readCandidateType(remoteCandidate);
    const rttSeconds = typeof pair['currentRoundTripTime'] === 'number' ? pair['currentRoundTripTime'] : undefined;
    apply({
      candidateType,
      rttMs: rttSeconds === undefined ? undefined : rttSeconds * 1000,
    });
  } catch {
    // Some browsers restrict getStats during early ICE states; diagnostics are best effort.
  }
}

function readCandidateType(candidate: (RTCStats & Record<string, unknown>) | undefined): string | undefined {
  if (!candidate) {
    return undefined;
  }
  const candidateType = candidate['candidateType'];
  return typeof candidateType === 'string' ? candidateType : undefined;
}

function average(values: number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function hueFromString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hash % 360;
}

function readError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function wrapSignalPayload<T>(sessionId: string, value: T): { sessionId: string; value: T } {
  return { sessionId, value };
}

function unwrapSignalPayload<T>(payload: unknown): { sessionId?: string; value: T } {
  if (isRecord(payload) && typeof payload.sessionId === 'string' && 'value' in payload) {
    return { sessionId: payload.sessionId, value: payload.value as T };
  }
  return { value: payload as T };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function shortPeer(peerId: string): string {
  return peerId.slice(-8);
}
