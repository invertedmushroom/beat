import { describe, expect, it } from 'vitest';
import {
  consumeRateLimitToken,
  MAX_CHAT_TEXT_LENGTH,
  MAX_DISPLAY_NAME_LENGTH,
  normalizeSingleLine,
  sanitizeChatText,
  validateSafeName,
} from './textModeration';

describe('textModeration', () => {
  it('normalizes whitespace and control characters into a single trimmed line', () => {
    expect(normalizeSingleLine('  hello\tworld\n\r!  ')).toBe('hello world !');
    expect(normalizeSingleLine('line1\u0000line2')).toBe('line1 line2');
  });

  it('rejects disallowed names while accepting benign words that contain short substrings', () => {
    expect(validateSafeName('  Pilot One  ', MAX_DISPLAY_NAME_LENGTH, 'displayName')).toBe('Pilot One');
    expect(validateSafeName('Scunthorpe', MAX_DISPLAY_NAME_LENGTH, 'displayName')).toBe('Scunthorpe');
    expect(validateSafeName('Shiitake', MAX_DISPLAY_NAME_LENGTH, 'displayName')).toBe('Shiitake');
    expect(validateSafeName('Class Cockpit Title', 36, 'name')).toBe('Class Cockpit Title');
    expect(validateSafeName('Document Switch Grass', 36, 'name')).toBe('Document Switch Grass');
    expect(validateSafeName('Assassin Assessment', 36, 'name')).toBe('Assassin Assessment');

    expect(() => validateSafeName('   ', MAX_DISPLAY_NAME_LENGTH, 'displayName')).toThrow(/1-24/);
    expect(() => validateSafeName('Bad Fuck Name', 36, 'name')).toThrow(/disallowed language/);
    expect(() => validateSafeName('sh1tbox', 36, 'name')).toThrow(/disallowed language/);
  });

  it('masks disallowed chat tokens with *** without corrupting safe words', () => {
    expect(sanitizeChatText('gg nice switch!')).toEqual({ text: 'gg nice switch!', masked: false });
    expect(sanitizeChatText('Scunthorpe and Shiitake are safe')).toEqual({
      text: 'Scunthorpe and Shiitake are safe',
      masked: false,
    });
    expect(sanitizeChatText('what the fuck, sh1t!')).toEqual({ text: 'what the ***, ***!', masked: true });
    expect(sanitizeChatText('FUUUUCK that was close')).toEqual({ text: '*** that was close', masked: true });
    expect(sanitizeChatText('classic cockpit pass')).toEqual({ text: 'classic cockpit pass', masked: false });

    expect(() => sanitizeChatText('   \n  ')).toThrow(/1-140/);
    expect(() => sanitizeChatText('a'.repeat(MAX_CHAT_TEXT_LENGTH + 1))).toThrow(/1-140/);
  });

  it('enforces a token-bucket rate limit and mute window', () => {
    let bucket = consumeRateLimitToken(undefined, 10_000);
    expect(bucket.allowed).toBe(true);
    bucket = consumeRateLimitToken(bucket.next, 10_100);
    expect(bucket.allowed).toBe(true);
    bucket = consumeRateLimitToken(bucket.next, 10_200);
    expect(bucket.allowed).toBe(true);

    // 4th message within burst window is rejected with a positive retry delay.
    const blocked = consumeRateLimitToken(bucket.next, 10_300);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);

    // After 1.5s refill, one more message succeeds.
    const refilled = consumeRateLimitToken(blocked.next, 11_900);
    expect(refilled.allowed).toBe(true);

    // Muted sender is blocked until mutedUntilMs expires.
    const muted = consumeRateLimitToken({ ...refilled.next, mutedUntilMs: 20_000 }, 15_000);
    expect(muted.allowed).toBe(false);
    expect(muted.retryAfterMs).toBe(5_000);
  });
});
