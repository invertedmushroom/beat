import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type * as Artwork from '../src/games/platformer/render/artwork';

test('the game draws every SVG in the Tiled collection', async ({ page }) => {
  const collection = JSON.parse(await readFile('tiled/art/Floodgate-Ferry.tsj', 'utf8'));
  const tiles: { image: string }[] = collection.tiles;
  const requested = new Set<string>();
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/tiled/art/')) requested.add(path);
  });
  await page.goto('/');
  const visible = await page.evaluate(async () => {
    const path = '/src/games/platformer/render/artwork.ts';
    const { createArtwork } = await import(path) as typeof Artwork;
    const entries = Object.entries(createArtwork());
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext('2d')!;
    const seen: string[] = [];
    const deadline = performance.now() + 5000;
    while (seen.length < entries.length && performance.now() < deadline) {
      for (const [name, art] of entries) {
        if (seen.includes(name)) continue;
        ctx.clearRect(0, 0, 64, 64);
        if (!art.draw(ctx, 32, 32, 64, 64)) continue;
        if (ctx.getImageData(0, 0, 64, 64).data.some(value => value > 0)) seen.push(name);
      }
      await new Promise(requestAnimationFrame);
    }
    return seen;
  });
  expect([...requested].sort()).toEqual(tiles.map(tile => '/tiled/art/' + tile.image).sort());
  expect(visible).toHaveLength(tiles.length);
});
