import { describe, expect, it } from 'vitest';
import { isQuickChatPresetId, QUICK_CHAT_PRESETS, quickChatLabel } from './presets';

describe('quick-chat presets', () => {
  it('validates only allowlisted preset IDs and maps each to a short label', () => {
    for (const preset of QUICK_CHAT_PRESETS) {
      expect(isQuickChatPresetId(preset.id)).toBe(true);
      expect(quickChatLabel(preset.id)).toBe(preset.label);
    }
    expect(isQuickChatPresetId('free-text')).toBe(false);
    expect(isQuickChatPresetId('')).toBe(false);
    expect(isQuickChatPresetId(42)).toBe(false);
  });
});
