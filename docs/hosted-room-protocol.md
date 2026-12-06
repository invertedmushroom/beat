# Hosted Room Protocol

## Client To Host

```ts
type ClientToHost =
  | { type: 'hello'; displayName: string; snapshotWireVersion: 4 }
  | { type: 'ping'; sentAtMs: number }
  | { type: 'snapshot-ack'; tick: number }
  | { type: 'quick-chat'; presetId: 'gg' | 'wait' | 'switch' | 'on-me' | 'ready' | 'nice' }
  | { type: 'leave' }
  | {
      type: 'input';
      input: {
        sequence: number;
        moveX: number;
        moveY: number;
        aimDx: number;
        aimDy: number;
        castSlots: number[];
        slotPresses: number[];
        slotReleases: number[];
        sampledAtMs: number;
      };
      redundantInputs?: {
        sequence: number;
        moveX: number;
        moveY: number;
        aimDx: number;
        aimDy: number;
        castSlots: number[];
        slotPresses: number[];
        slotReleases: number[];
        sampledAtMs: number;
      }[];
    };
```

## Host To Client

```ts
type HostToClient =
  | { type: 'welcome'; playerId: string; room: RoomInfo; setup: GameSetup; snapshotWireVersion: 4 }
  | { type: 'notice'; message: string }
  | { type: 'host-closed' }
  | { type: 'timing'; timing: EngineTickTiming }
  | { type: 'quick-chat'; messageId: string; fromPeerId: string; displayName: string; presetId: 'gg' | 'wait' | 'switch' | 'on-me' | 'ready' | 'nice'; sentAtMs: number }
  | { type: 'pong'; sentAtMs: number; receivedAtMs: number; serverSentAtMs?: number; timing?: EngineTickTiming };
```

The host sends the versioned game setup in `welcome`. The client checks its ID, version and content hash against the selected room. The decoder also accepts the older Arena Classic form carrying `ruleset`. [Message definitions](../src/net/messages.ts)

Snapshots include players and optional game-specific state. Arena Classic uses the shared projectile, effects and combat text fields. Its player snapshots include HP, alive/respawn state, last input sequence, four loadout slot cooldowns, aim direction, body facing direction, last-used slot, optional status effects, and optional charge state.

Both peers require wire version 4 in the handshake. After processing `welcome`, the client sends `snapshot-ack` with tick `-1` to request its first reliable keyframe on `beat-keyframe`. The host sends subsequent changes on `beat-snapshot` against the last tick that client acknowledged. Each packet carries the host's 64-bit fencing token. [Packet layout and recovery](networking.md#quantized-snapshots-and-acknowledged-baselines)

Reliable control also carries the four-timestamp clock exchange. Between exchanges, `timing` notices report changes to the worker's tick phase.

If a peer reaches the host when room capacity is already reached, the host sends a `notice` (`room is full`) followed by `host-closed` and closes that peer session. On `hello`, the host also validates `displayName` with the same name policy used by the directory, rejecting disallowed names before admission and locking the accepted name for subsequent `quick-chat` relays (rate-limited per peer on the host).

## Authority

The host's worker is the authority for:

- entity spawn/removal
- collision, movement mode, and facing
- hit detection
- ability cooldowns, charge timing, ability effects, projectile/melee resolution, HP, death, and respawn
- tick number
- snapshot publication

Peers are authority only for their own input stream. Rule/content hashes are advertised, not enforced by a central anti-cheat system.
