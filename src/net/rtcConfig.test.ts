import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeRtcConfig, hasTurnServer } from './rtcConfig';

describe('rtcConfig relay-only privacy mode', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('sets iceTransportPolicy=relay without mutating the cached default config', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_ICE_SERVERS_URL', '');
    vi.stubEnv('VITE_TURN_URLS', 'turn:relay.example.test');
    const { getRtcConfig } = await import('./rtcConfig');
    const standard = await getRtcConfig();
    const relayOnly = await getRtcConfig({ relayOnly: true });
    const after = await getRtcConfig();

    expect(standard.iceTransportPolicy).toBeUndefined();
    expect(relayOnly.iceTransportPolicy).toBe('relay');
    expect(after.iceTransportPolicy).toBeUndefined();
  });

  it('rejects relay-only sessions without TURN and lets a later attempt load a relay', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_ICE_SERVERS_URL', '');
    vi.stubEnv('VITE_TURN_URLS', '');
    vi.stubEnv('VITE_TURN_URL', '');
    const { getRtcConfig } = await import('./rtcConfig');
    expect((await getRtcConfig()).iceTransportPolicy).toBeUndefined();
    await expect(getRtcConfig({ relayOnly: true })).rejects.toThrow('no TURN relay is available');
    vi.stubEnv('VITE_TURN_URLS', 'turn:relay.example.test');
    expect((await getRtcConfig({ relayOnly: true })).iceTransportPolicy).toBe('relay');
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
