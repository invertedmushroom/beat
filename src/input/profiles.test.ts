import { describe, expect, it } from 'vitest';
import {
  adaptProfileToRules,
  BUILTIN_PROFILE_IDS,
  defaultCustomProfile,
  defaultProfileForBucket,
  defaultProfileForCapabilities,
  getBuiltinProfile,
} from './profiles';

describe('profile presets', () => {
  it('exposes the four curated presets plus desktop default', () => {
    expect(BUILTIN_PROFILE_IDS).toContain('desktop-kbm');
    expect(BUILTIN_PROFILE_IDS).toContain('mmo-touch');
    expect(BUILTIN_PROFILE_IDS).toContain('tap-move');
    expect(BUILTIN_PROFILE_IDS).toContain('tap-fire');
    expect(BUILTIN_PROFILE_IDS).toContain('tank-touch');
    expect(BUILTIN_PROFILE_IDS).toContain('tank-single');
    expect(BUILTIN_PROFILE_IDS).toContain('tank-single-tap');
    expect(BUILTIN_PROFILE_IDS).toContain('platform-touch');
    expect(BUILTIN_PROFILE_IDS).toContain('platform-buttons');
    expect(BUILTIN_PROFILE_IDS).toContain('orthogonal-touch');
  });

  it('returns immutable preset copies', () => {
    const a = getBuiltinProfile('mmo-touch');
    const b = getBuiltinProfile('mmo-touch');
    a.widgetScale = 9;
    expect(b.widgetScale).not.toBe(9);
  });

  it('custom profile defaults from mmo-touch but reports id=custom', () => {
    expect(defaultCustomProfile().id).toBe('custom');
  });

  it('platform-buttons uses left stick with right-side skill buttons while platform-touch retains the right fire pad', () => {
    const buttons = getBuiltinProfile('platform-buttons');
    expect(buttons.showMovePad).toBe(true);
    expect(buttons.showFirePad).toBe(false);
    expect(buttons.aimWidget).toBe('skillDragOnly');
    expect(buttons.skillBarLayout).toBe('cluster-right');

    const twin = getBuiltinProfile('platform-touch');
    expect(twin.showMovePad).toBe(true);
    expect(twin.showFirePad).toBe(true);
    expect(twin.aimWidget).toBe('firePad');
  });
});

describe('defaultProfileForBucket', () => {
  it('picks desktop-kbm for fine-only and hybrid', () => {
    expect(defaultProfileForBucket('fine-only')).toBe('desktop-kbm');
    expect(defaultProfileForBucket('hybrid')).toBe('desktop-kbm');
  });

  it('picks mmo-touch for coarse-only', () => {
    expect(defaultProfileForBucket('coarse-only')).toBe('mmo-touch');
  });
});

describe('defaultProfileForCapabilities', () => {
  it('delegates to bucket-based default', () => {
    expect(
      defaultProfileForCapabilities({
        primaryPointer: 'coarse',
        anyFinePointer: false,
        anyCoarsePointer: true,
        maxTouchPoints: 5,
        bucket: 'coarse-only',
      }),
    ).toBe('mmo-touch');
  });
});

describe('adaptProfileToRules', () => {
  it('defaults touch to platform-buttons when rules say platform', () => {
    expect(adaptProfileToRules('mmo-touch', { movement: 'platform', aim: 'free' })).toBe('platform-buttons');
  });

  it('forces tank-touch when rules say tank', () => {
    expect(adaptProfileToRules('mmo-touch', { movement: 'tank', aim: 'facing' })).toBe('tank-touch');
  });

  it('switches mmo-touch to tap-move when twinStick aim mode is facing', () => {
    expect(adaptProfileToRules('mmo-touch', { movement: 'twinStick', aim: 'facing' })).toBe('tap-move');
  });

  it('switches tap-fire to tap-move when twinStick aim mode is facing', () => {
    expect(adaptProfileToRules('tap-fire', { movement: 'twinStick', aim: 'facing' })).toBe('tap-move');
  });

  it('switches platform-buttons and tank-single back to mmo-touch under twinStick free aim', () => {
    expect(adaptProfileToRules('platform-buttons', { movement: 'twinStick', aim: 'free' })).toBe('mmo-touch');
    expect(adaptProfileToRules('tank-single', { movement: 'twinStick', aim: 'free' })).toBe('mmo-touch');
  });

  it('preserves tap-fire under platform rules', () => {
    expect(adaptProfileToRules('tap-fire', { movement: 'platform', aim: 'free' })).toBe('tap-fire');
  });

  it('passes tap-fire through when rules already match', () => {
    expect(adaptProfileToRules('tap-fire', { movement: 'twinStick', aim: 'free' })).toBe('tap-fire');
  });

  it('preserves desktop-kbm regardless of rules', () => {
    expect(adaptProfileToRules('desktop-kbm', { movement: 'platform', aim: 'free' })).toBe('desktop-kbm');
    expect(adaptProfileToRules('desktop-kbm', { movement: 'tank', aim: 'facing' })).toBe('desktop-kbm');
  });

  it('preserves custom profile', () => {
    expect(adaptProfileToRules('custom', { movement: 'platform', aim: 'free' })).toBe('custom');
  });

  it('passes through when profile already matches rules', () => {
    expect(adaptProfileToRules('platform-touch', { movement: 'platform', aim: 'free' })).toBe('platform-touch');
    expect(adaptProfileToRules('platform-buttons', { movement: 'platform', aim: 'free' })).toBe('platform-buttons');
    expect(adaptProfileToRules('tap-move', { movement: 'twinStick', aim: 'free' })).toBe('tap-move');
  });

  it('preserves tank-single under tank rules', () => {
    expect(adaptProfileToRules('tank-single', { movement: 'tank', aim: 'facing' })).toBe('tank-single');
  });

  it('preserves tank-single-tap under tank rules with free aim', () => {
    expect(adaptProfileToRules('tank-single-tap', { movement: 'tank', aim: 'free' })).toBe('tank-single-tap');
  });

  it('switches tank-single-tap to tank-touch when aim is facing', () => {
    expect(adaptProfileToRules('tank-single-tap', { movement: 'tank', aim: 'facing' })).toBe('tank-touch');
  });

  it('forces orthogonal-touch when rules say orthogonal', () => {
    expect(adaptProfileToRules('mmo-touch', { movement: 'orthogonal', aim: 'free' })).toBe('orthogonal-touch');
  });

  it('preserves orthogonal-touch under orthogonal rules', () => {
    expect(adaptProfileToRules('orthogonal-touch', { movement: 'orthogonal', aim: 'free' })).toBe('orthogonal-touch');
  });
});
