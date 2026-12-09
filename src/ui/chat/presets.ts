export const QUICK_CHAT_PRESETS = [
  { id: 'gg', label: 'GG' },
  { id: 'wait', label: 'Wait!' },
  { id: 'switch', label: 'Switch!' },
  { id: 'on-me', label: 'On me' },
  { id: 'ready', label: 'Ready' },
  { id: 'nice', label: 'Nice!' },
] as const;

export type QuickChatPresetId = (typeof QUICK_CHAT_PRESETS)[number]['id'];

const QUICK_CHAT_LABELS = new Map<string, string>(
  QUICK_CHAT_PRESETS.map((preset) => [preset.id, preset.label]),
);

export function isQuickChatPresetId(value: unknown): value is QuickChatPresetId {
  return typeof value === 'string' && QUICK_CHAT_LABELS.has(value);
}

export function quickChatLabel(presetId: QuickChatPresetId): string {
  return QUICK_CHAT_LABELS.get(presetId) ?? presetId;
}

export type ChatMessage = {
  messageId: string;
  roomId: string;
  fromPeerId: string;
  displayName: string;
  text: string;
  sentAtMs: number;
  kind: 'text' | 'quick' | 'npc' | 'boss';
  presetId?: QuickChatPresetId;
};
