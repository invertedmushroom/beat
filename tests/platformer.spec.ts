import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { parseReplay } from '../src/replay/archive';
import type { PlatformerState } from '../src/games/platformer/state';
import { ferryX } from '../src/games/platformer/levelSchema';
import { floodgate } from '../src/games/platformer/levels/floodgate';

async function start(page: Page, mode: 'Host' | 'Solo') {
  await page.getByRole('combobox', { name: 'Game', exact: true }).selectOption('platformer');
  await page.getByRole('button', { name: mode, exact: true }).click();
  await page.waitForFunction(() => window.__BEAT_SNAPSHOT__?.gameId === 'platformer');
}

async function walkTo(page: Page, name: string, right: boolean, x: number) {
  const key = right ? 'ArrowRight' : 'ArrowLeft';
  await page.keyboard.down(key);
  try {
    await page.waitForFunction(({ name, right, x }) => {
      const rider = window.__BEAT_SNAPSHOT__?.players.find(p => p.displayName === name);
      return rider && (right ? rider.x >= x : rider.x <= x);
    }, { name, right, x }, { timeout: 12_000 });
  } finally { await page.keyboard.up(key); }
}

async function landAtBeacon(page: Page, name: string) {
  await page.waitForFunction(name => {
    const s = window.__BEAT_SNAPSHOT__;
    return s?.players.some(p => p.displayName === name && p.x >= 6.7) && (s.gameState as PlatformerState).riders.some(r => r.support === 'ferry');
  }, name, { timeout: 20_000 });
  await walkTo(page, name, true, 15);
  await expect.poll(() => page.evaluate(() => window.__BEAT_SNAPSHOT__?.match.finished)).toBe(true);
}

async function deckOffset(page: Page) {
  const snapshot = await page.evaluate(() => window.__BEAT_SNAPSHOT__!);
  const state = snapshot.gameState as PlatformerState;
  const player = snapshot.players.find(p => p.displayName === 'Rider')!;
  expect(state.riders.find(r => r.playerId === player.playerId)?.support).toBe('ferry');
  return player.x - ferryX(floodgate.movingPlatforms[0], snapshot.tick, state.switches.sluice);
}

test('plays Floodgate Ferry in Solo with the shipped module and atlas', async ({ page }) => {
  await page.goto('/');
  await page.locator('#display-name').fill('Rider');
  const atlas = page.waitForResponse(r => r.url().includes('ferry-riders') && r.headers()['content-type']?.includes('image/png'));
  await start(page, 'Solo');
  expect((await atlas).ok()).toBe(true);
  await walkTo(page, 'Rider', false, -17);
  await walkTo(page, 'Rider', true, -2.5);
  await landAtBeacon(page, 'Rider');
});

for (const departure of ['menu', 'crash'] as const) {
  test('continues a mid-ferry crossing after host ' + departure, async ({ browser, page: host }) => {
    test.skip(!process.env.BEAT_TEST_STDB_HANDOFF, 'Requires an isolated SpacetimeDB room directory.');
    test.setTimeout(75_000);
    const rider = await browser.newPage();
    const roomName = 'Ferry ' + departure + Date.now();
    try {
      await host.goto('/');
      await host.locator('#display-name').fill('Keeper');
      await host.locator('#room-name').fill(roomName);
      await start(host, 'Host');
      await rider.goto('/');
      await rider.locator('#display-name').fill('Rider');
      await rider.locator('.room-row').filter({ hasText: roomName }).click();
      await rider.waitForFunction(() => window.__BEAT_SNAPSHOT__?.players.length === 2);
      await walkTo(host, 'Keeper', false, -17);
      await walkTo(rider, 'Rider', true, -2.5);
      await rider.waitForFunction(() => {
        const s = window.__BEAT_SNAPSHOT__!;
        return s.players.some(p => p.displayName === 'Rider' && p.x > -1) && (s.gameState as PlatformerState).riders.some(r => r.support === 'ferry');
      });
      const offset = await deckOffset(rider);
      if (departure === 'menu') {
        await host.getByRole('button', { name: 'Menu', exact: true }).click();
        await host.getByRole('button', { name: 'Leave and pass hosting' }).click();
        await expect(host.locator('#menu-view')).toBeVisible();
      } else {
        const cdp = await host.context().newCDPSession(host);
        void cdp.send('Page.crash').catch(() => undefined);
      }
      await rider.waitForFunction(() => window.__BEAT_NET_STATS__?.role === 'host', undefined, { timeout: 30_000 });
      await expect.poll(() => rider.evaluate(() => (window.__BEAT_SNAPSHOT__!.gameState as PlatformerState).switches.sluice)).toBeGreaterThan(0);
      expect(await deckOffset(rider)).toBeCloseTo(offset, 1);
      await landAtBeacon(rider, 'Rider');

      const download = rider.waitForEvent('download');
      await rider.locator('#export-live-replay').click();
      const path = (await (await download).path())!;
      const clip = parseReplay(Uint8Array.from(await readFile(path)).buffer);
      expect(clip.metadata.setup).toEqual({ gameId: 'platformer', version: 1, config: { levelId: 'floodgate' } });
      const fresh = await browser.newPage();
      try {
        await fresh.goto('/');
        await fresh.locator('#replay-file').setInputFiles(path);
        await expect(fresh.locator('#replay-controls')).toBeVisible();
        const timeline = fresh.locator('#replay-timeline');
        const end = (await timeline.getAttribute('max'))!;
        await timeline.fill(end);
        await expect.poll(() => fresh.evaluate(() => window.__BEAT_SNAPSHOT__?.match.finished)).toBe(true);
        await timeline.fill('0');
        await expect.poll(() => fresh.evaluate(() => (window.__BEAT_SNAPSHOT__?.gameState as PlatformerState)?.switches.sluice)).toBeUndefined();
        const switchTick = await rider.evaluate(() => (window.__BEAT_SNAPSHOT__!.gameState as PlatformerState).switches.sluice);
        await timeline.fill(String(Math.ceil((switchTick + 3 - clip.frames[0].tick) * 1000 / 30)));
        await expect.poll(() => fresh.evaluate(() => (window.__BEAT_SNAPSHOT__?.gameState as PlatformerState)?.switches.sluice)).toBe(switchTick);
        await timeline.fill(end);
        await expect.poll(() => fresh.evaluate(() => window.__BEAT_SNAPSHOT__?.match.finished)).toBe(true);
      } finally { await fresh.close(); }
    } finally { await rider.close(); }
  });
}
