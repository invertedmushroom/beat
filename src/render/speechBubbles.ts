import type { GameSpeechBubble, GameSpeechTone } from '../games/types';
import { worldToViewport, type CameraState, type Vec2 } from './camera';

export type SpeechBubbleLayout = {
  readonly bubble: GameSpeechBubble;
  readonly tone: GameSpeechTone;
  readonly lines: readonly string[];
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly tailX: number;
  readonly anchorY: number;
  readonly alpha: number;
};

type TonePalette = {
  bg: string;
  border: string;
  speaker: string;
  text: string;
};

const PALETTES: Record<GameSpeechTone, TonePalette> = {
  player: {
    bg: 'rgba(18, 22, 28, 0.90)',
    border: 'rgba(255, 230, 109, 0.72)',
    speaker: '#ffe66d',
    text: '#f5f3ed',
  },
  quick: {
    bg: 'rgba(14, 28, 24, 0.92)',
    border: 'rgba(47, 209, 124, 0.78)',
    speaker: '#2fd17c',
    text: '#ebfff5',
  },
  npc: {
    bg: 'rgba(15, 31, 40, 0.92)',
    border: 'rgba(158, 243, 206, 0.75)',
    speaker: '#9ef3ce',
    text: '#eefaf7',
  },
  boss: {
    bg: 'rgba(38, 14, 18, 0.94)',
    border: 'rgba(255, 132, 86, 0.85)',
    speaker: '#ff9c6e',
    text: '#fff2ec',
  },
  system: {
    bg: 'rgba(24, 26, 32, 0.88)',
    border: 'rgba(218, 206, 180, 0.65)',
    speaker: '#e2d8c5',
    text: '#f5f3ed',
  },
};

const BODY_FONT = '600 12px system-ui, -apple-system, BlinkMacSystemFont, sans-serif';
const SPEAKER_FONT = '700 10.5px system-ui, -apple-system, BlinkMacSystemFont, sans-serif';
const PAD_X = 10;
const PAD_Y = 7;
const LINE_H = 15;
const SPEAKER_H = 13;
const TAIL_H = 7;
const EDGE_MARGIN = 10;
const MAX_LINES = 3;

export function wrapSpeechLines(
  text: string,
  maxWidth: number,
  measureWidth: (s: string) => number,
): string[] {
  const cleaned = text.trim().replace(/\s+/g, ' ');
  if (!cleaned) return [];
  const words = cleaned.split(' ');
  const lines: string[] = [];
  let current = '';

  const pushWord = (word: string) => {
    const candidate = current ? `${current} ${word}` : word;
    if (!current || measureWidth(candidate) <= maxWidth) {
      current = candidate;
      return;
    }
    lines.push(current);
    current = word;
  };

  for (const word of words) {
    if (measureWidth(word) <= maxWidth) {
      pushWord(word);
      continue;
    }
    // Break overly long single tokens (URLs / long unbroken strings) cleanly.
    if (current) {
      lines.push(current);
      current = '';
    }
    let slice = '';
    for (const ch of word) {
      if (slice && measureWidth(slice + ch) > maxWidth) {
        lines.push(slice);
        slice = ch;
      } else {
        slice += ch;
      }
    }
    current = slice;
  }
  if (current) lines.push(current);

  if (lines.length <= MAX_LINES) return lines;
  const clamped = lines.slice(0, MAX_LINES);
  let tail = clamped[MAX_LINES - 1];
  while (tail.length > 1 && measureWidth(`${tail}…`) > maxWidth) {
    tail = tail.slice(0, -1);
  }
  clamped[MAX_LINES - 1] = `${tail}…`;
  return clamped;
}

/**
 * Pure screen-space layout for active speech bubbles: projects world anchors,
 * wraps lines, clamps inside viewport edges, and resolves vertical overlap.
 */
export function layoutSpeechBubbles(
  camera: CameraState,
  bubbles: readonly GameSpeechBubble[],
  resolveAnchor: (bubble: GameSpeechBubble) => Vec2 | undefined,
  measureText: (text: string, font: string) => number,
): SpeechBubbleLayout[] {
  if (!bubbles.length || camera.viewportWidth <= 0 || camera.viewportHeight <= 0) return [];
  const maxTextW = Math.max(96, Math.min(220, camera.viewportWidth - EDGE_MARGIN * 2 - PAD_X * 2));
  const placed: Array<{
    bubble: GameSpeechBubble;
    tone: GameSpeechTone;
    lines: string[];
    x: number;
    y: number;
    width: number;
    height: number;
    tailX: number;
    anchorY: number;
    alpha: number;
  }> = [];

  for (const bubble of bubbles) {
    const alpha = bubble.alpha === undefined ? 1 : Math.max(0, Math.min(1, bubble.alpha));
    if (alpha <= 0.02) continue;
    const anchor = resolveAnchor(bubble);
    if (!anchor) continue;
    const lines = wrapSpeechLines(bubble.text, maxTextW, (s) => measureText(s, BODY_FONT));
    if (!lines.length) continue;

    const tone: GameSpeechTone = bubble.tone ?? 'npc';
    const hasSpeaker = Boolean(bubble.speakerName && bubble.speakerName.trim().length > 0);
    const speakerW = hasSpeaker ? measureText(bubble.speakerName!.trim(), SPEAKER_FONT) : 0;
    let bodyW = 0;
    for (const line of lines) {
      bodyW = Math.max(bodyW, measureText(line, BODY_FONT));
    }
    const width = Math.ceil(Math.min(maxTextW + PAD_X * 2, Math.max(54, Math.max(speakerW, bodyW) + PAD_X * 2)));
    const height = Math.ceil(PAD_Y * 2 + (hasSpeaker ? SPEAKER_H + 2 : 0) + lines.length * LINE_H);

    const screen = worldToViewport(camera, anchor.x, anchor.y);
    const rawX = screen.x - width / 2;
    const minX = EDGE_MARGIN;
    const maxX = Math.max(minX, camera.viewportWidth - EDGE_MARGIN - width);
    const x = Math.max(minX, Math.min(maxX, rawX));

    const topClearance = Math.min(64, camera.viewportHeight * 0.14);
    const rawY = screen.y - height - TAIL_H - 6;
    const maxY = Math.max(topClearance, camera.viewportHeight - EDGE_MARGIN - height - TAIL_H);
    const y = Math.max(topClearance, Math.min(maxY, rawY));
    const tailX = Math.max(x + 12, Math.min(x + width - 12, screen.x));

    placed.push({
      bubble,
      tone,
      lines,
      x,
      y,
      width,
      height,
      tailX,
      anchorY: screen.y,
      alpha,
    });
  }

  // Nudge overlapping bubbles upward so multi-speaker banter never stacks on top of itself.
  for (let i = 1; i < placed.length; i++) {
    const cur = placed[i];
    for (let guard = 0; guard < 6; guard++) {
      let shifted = false;
      for (let j = 0; j < i; j++) {
        const prev = placed[j];
        const overlapX = cur.x < prev.x + prev.width + 6 && cur.x + cur.width + 6 > prev.x;
        const overlapY = cur.y < prev.y + prev.height + 6 && cur.y + cur.height + 6 > prev.y;
        if (overlapX && overlapY) {
          const nextY = prev.y - cur.height - 8;
          if (nextY >= EDGE_MARGIN) {
            cur.y = nextY;
            shifted = true;
          }
        }
      }
      if (!shifted) break;
    }
  }

  return placed;
}

export function drawSpeechBubbles(
  ctx: CanvasRenderingContext2D,
  camera: CameraState,
  bubbles: readonly GameSpeechBubble[],
  resolveAnchor: (bubble: GameSpeechBubble) => Vec2 | undefined,
): void {
  if (!bubbles.length) return;
  const measureText = (text: string, font: string): number => {
    ctx.font = font;
    return ctx.measureText(text).width;
  };
  const layouts = layoutSpeechBubbles(camera, bubbles, resolveAnchor, measureText);
  if (!layouts.length) return;

  ctx.save();
  for (const item of layouts) {
    const palette = PALETTES[item.tone];
    ctx.save();
    ctx.globalAlpha = item.alpha;

    const r = 9;
    const { x, y, width: w, height: h, tailX } = item;

    // Draw rounded bubble + downward tail toward the speaker.
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    const tailHalf = 5;
    const tRight = Math.min(x + w - r, tailX + tailHalf);
    const tLeft = Math.max(x + r, tailX - tailHalf);
    if (item.anchorY >= y + h) {
      ctx.lineTo(tRight, y + h);
      ctx.lineTo(tailX, y + h + TAIL_H);
      ctx.lineTo(tLeft, y + h);
    }
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();

    ctx.fillStyle = palette.bg;
    ctx.fill();
    ctx.lineWidth = item.tone === 'boss' ? 1.6 : 1.25;
    ctx.strokeStyle = palette.border;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    let textY = y + PAD_Y;
    if (item.bubble.speakerName && item.bubble.speakerName.trim().length > 0) {
      ctx.font = SPEAKER_FONT;
      ctx.fillStyle = palette.speaker;
      ctx.fillText(item.bubble.speakerName.trim(), x + PAD_X, textY);
      textY += SPEAKER_H + 2;
    }
    ctx.font = BODY_FONT;
    ctx.fillStyle = palette.text;
    for (const line of item.lines) {
      ctx.fillText(line, x + PAD_X, textY);
      textY += LINE_H;
    }
    ctx.restore();
  }
  ctx.restore();
}
