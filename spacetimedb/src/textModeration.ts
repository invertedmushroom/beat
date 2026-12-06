export const MAX_ROOM_NAME_LENGTH = 36;
export const MAX_DISPLAY_NAME_LENGTH = 24;
export const MAX_CHAT_TEXT_LENGTH = 140;

export const CHAT_RATE_BURST = 3;
export const CHAT_RATE_REFILL_MS = 1_500;
export const CHAT_RATE_ENTRY_TTL_MS = 120_000;

export type RateLimitBucket = {
  tokensMilli: number;
  updatedAtMs: number;
  mutedUntilMs: number;
};

export type RateLimitConfig = {
  burst: number;
  refillMs: number;
};

const DEFAULT_RATE_CONFIG: RateLimitConfig = {
  burst: CHAT_RATE_BURST,
  refillMs: CHAT_RATE_REFILL_MS,
};

// Reviewed whole-word list (including common inflections/compounds) matched after
// case-folding and leetspeak normalization to avoid substring false positives
// like "Scunthorpe", "Shiitake", "class", "document", "title", and "cockpit".
const BLOCKED_WORDS = new Set([
  'ass',
  'asses',
  'asshole',
  'assholes',
  'bastard',
  'bastards',
  'bitch',
  'bitches',
  'bitching',
  'bitchy',
  'bullshit',
  'bullshitting',
  'cock',
  'cocks',
  'cocksucker',
  'cocksuckers',
  'cocksucking',
  'cum',
  'cums',
  'cumming',
  'cunt',
  'cunts',
  'dick',
  'dicks',
  'dickhead',
  'dickheads',
  'fag',
  'fags',
  'faggot',
  'faggots',
  'fuck',
  'fucked',
  'fucker',
  'fuckers',
  'fucking',
  'fucks',
  'kys',
  'motherfucker',
  'motherfuckers',
  'motherfucking',
  'nigga',
  'niggas',
  'nigger',
  'niggers',
  'prick',
  'pricks',
  'pussy',
  'pussies',
  'retard',
  'retards',
  'retarded',
  'shit',
  'shitbox',
  'shithead',
  'shitheads',
  'shits',
  'shitted',
  'shitter',
  'shitters',
  'shitting',
  'shitty',
  'slut',
  'sluts',
  'slutty',
  'tit',
  'tits',
  'twat',
  'twats',
  'wank',
  'wanker',
  'wankers',
  'whore',
  'whores',
]);

const LEET_MAP: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  $: 's',
  '!': 'i',
};

const TOKEN_PATTERN = /[A-Za-z0-9@$*']+(?:![A-Za-z0-9@$*']+)*/g;

export function normalizeSingleLine(raw: string): string {
  // Strip ASCII control characters (including CR/LF/TAB) and collapse whitespace.
  let cleaned = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      cleaned += ' ';
    } else {
      cleaned += raw[i];
    }
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

function normalizeToken(token: string): string {
  const lower = token.toLowerCase();
  let mapped = '';
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    if (ch === "'" || ch === '*') continue;
    mapped += LEET_MAP[ch] ?? ch;
  }
  return mapped;
}

function squeezeRepeats(word: string, maxRun: number): string {
  let out = '';
  let prev = '';
  let run = 0;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === prev) {
      run += 1;
      if (run <= maxRun) out += ch;
    } else {
      prev = ch;
      run = 1;
      out += ch;
    }
  }
  return out;
}

function isDisallowedToken(token: string): boolean {
  const normalized = normalizeToken(token);
  if (normalized.length < 3) return false;
  return (
    BLOCKED_WORDS.has(normalized) ||
    BLOCKED_WORDS.has(squeezeRepeats(normalized, 2)) ||
    BLOCKED_WORDS.has(squeezeRepeats(normalized, 1))
  );
}

export function containsDisallowedLanguage(raw: string): boolean {
  const normalized = normalizeSingleLine(raw);
  TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_PATTERN.exec(normalized)) !== null) {
    if (isDisallowedToken(match[0])) return true;
  }
  return false;
}

/**
 * Validates room names and player display names.
 * Rejects empty, over-length, or disallowed names rather than silently rewriting them.
 */
export function validateSafeName(raw: string, maxLength: number, label: string): string {
  const text = normalizeSingleLine(raw);
  if (text.length === 0 || text.length > maxLength) {
    throw new Error(`${label} must be 1-${maxLength} characters`);
  }
  if (containsDisallowedLanguage(text)) {
    throw new Error(`${label} contains disallowed language`);
  }
  return text;
}

/**
 * Sanitizes chat text: normalizes to single line, enforces length limits,
 * and masks disallowed tokens with `***`.
 */
export function sanitizeChatText(
  raw: string,
  maxLength = MAX_CHAT_TEXT_LENGTH,
): { text: string; masked: boolean } {
  const normalized = normalizeSingleLine(raw);
  if (normalized.length === 0 || normalized.length > maxLength) {
    throw new Error(`message must be 1-${maxLength} characters`);
  }
  let masked = false;
  const text = normalized.replace(TOKEN_PATTERN, (token) => {
    if (!isDisallowedToken(token)) return token;
    masked = true;
    return '***';
  });
  return { text, masked };
}

/**
 * Pure integer-milli token bucket for chat and quick-chat rate limiting.
 * Default: burst of 3 messages, refilling 1 message every 1.5s.
 */
export function consumeRateLimitToken(
  state: RateLimitBucket | undefined,
  nowMs: number,
  config: RateLimitConfig = DEFAULT_RATE_CONFIG,
): { allowed: boolean; retryAfterMs: number; next: RateLimitBucket } {
  const maxMilli = config.burst * 1_000;
  const mutedUntilMs = state?.mutedUntilMs ?? 0;
  if (mutedUntilMs > nowMs) {
    return {
      allowed: false,
      retryAfterMs: mutedUntilMs - nowMs,
      next: {
        tokensMilli: state?.tokensMilli ?? 0,
        updatedAtMs: state?.updatedAtMs ?? nowMs,
        mutedUntilMs,
      },
    };
  }

  const prevTokens = state ? state.tokensMilli : maxMilli;
  const elapsedMs = state ? Math.max(0, nowMs - state.updatedAtMs) : 0;
  const refilled = Math.min(maxMilli, prevTokens + Math.floor((elapsedMs * 1_000) / config.refillMs));

  if (refilled < 1_000) {
    const missingMilli = 1_000 - refilled;
    const retryAfterMs = Math.max(1, Math.ceil((missingMilli * config.refillMs) / 1_000));
    return {
      allowed: false,
      retryAfterMs,
      next: { tokensMilli: refilled, updatedAtMs: nowMs, mutedUntilMs },
    };
  }

  return {
    allowed: true,
    retryAfterMs: 0,
    next: { tokensMilli: refilled - 1_000, updatedAtMs: nowMs, mutedUntilMs },
  };
}
