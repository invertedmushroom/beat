import { describe, expect, it } from 'vitest';
import { describeRtcConfig, getRtcConfig, hasTurnServer } from './rtcConfig';

describe('rtcConfig relay-only privacy mode', () => {
  it('sets iceTransportPolicy=relay without mutating the cached default config', async () => {
    const standard = await getRtcConfig();
    const relayOnly = await getRtcConfig({ relayOnly: true });
    const after = await getRtcConfig();

    expect(standard.iceTransportPolicy).toBeUndefined();
    expect(relayOnly.iceTransportPolicy).toBe('relay');
    expect(after.iceTransportPolicy).toBeUndefined();
  });

  it('describes relay-only mode clearly with and without TURN servers', () => {
    const withTurn: RTCConfiguration = {
      iceServers: [{ urls: 'turns:turn.example.com:443', username: 'u', credential: 'p' }],
      iceTransportPolicy: 'relay',
    };
    const withoutTurn: RTCConfiguration = {
      iceServers: [{ urls: 'stun:stun.example.com:3478' }],
      iceTransportPolicy: 'relay',
    };
    expect(hasTurnServer(withTurn)).toBe(true);
    expect(hasTurnServer(withoutTurn)).toBe(false);
    expect(describeRtcConfig(withTurn)).toContain('relay-only IP privacy');
    expect(describeRtcConfig(withoutTurn)).toContain('no TURN server is configured');
  });
});
