import { describe, expect, it } from 'vitest';
import { createCameraState } from './camera';
import { layoutSpeechBubbles, wrapSpeechLines } from './speechBubbles';

const fixedMeasure = (text: string) => text.length * 7;

describe('in-world speech bubble layout', () => {
  it('wraps long lines cleanly and clamps to three lines with an ellipsis', () => {
    const wrapped = wrapSpeechLines(
      'None cross the sluice unweighed! Watch the iron ram and lob powder barrels at the cracked archway.',
      110,
      fixedMeasure,
    );
    expect(wrapped.length).toBe(3);
    expect(wrapped[2].endsWith('…')).toBe(true);
    for (const line of wrapped) {
      expect(fixedMeasure(line)).toBeLessThanOrEqual(110);
    }
  });

  it('clamps off-edge speakers inside the viewport and nudges overlapping bubbles apart vertically', () => {
    const cam = createCameraState({ width: 40, height: 20 }, 360, 260, { x: 0, y: 0 }, 1, { mode: 'fit-world' });
    const placed = layoutSpeechBubbles(
      cam,
      [
        { id: 'off-left', speakerId: 'a', speakerName: 'Boss', text: 'Incoming!', tone: 'boss', worldPos: { x: -35, y: 0 } },
        { id: 'center-1', speakerId: 'b', speakerName: 'Keeper', text: 'Watch out!', tone: 'npc', worldPos: { x: 0, y: 0 } },
        { id: 'center-2', speakerId: 'c', speakerName: 'Rider', text: 'On my way!', tone: 'player', worldPos: { x: 0.2, y: 0 } },
      ],
      (b) => b.worldPos,
      fixedMeasure,
    );

    expect(placed).toHaveLength(3);
    // Off-left bubble clamps strictly inside left viewport margin.
    expect(placed[0].x).toBeGreaterThanOrEqual(10);
    expect(placed[0].x + placed[0].width).toBeLessThanOrEqual(350);
    // Two co-located center speakers must not overlap vertically.
    const [, first, second] = placed;
    const overlapY = second.y < first.y + first.height && second.y + second.height > first.y;
    expect(overlapY).toBe(false);
    expect(second.y).toBeLessThan(first.y);
  });
});
