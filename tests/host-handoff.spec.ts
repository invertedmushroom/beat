import { expect, test, type Page } from '@playwright/test';
import { openArenaHome } from './fixtures/arenaHome';
import { readFile } from 'node:fs/promises';
import { hashGameSetup } from '../src/games/registry';
import { parseReplay } from '../src/replay/archive';
import { ReplayPlayer } from '../src/replay/player';

test('host passes a running match from Menu and frees their seat', async ({ browser, page: host }) => {
  test.skip(!process.env.BEAT_TEST_STDB_HANDOFF, 'Run with an isolated SpacetimeDB directory.');
  test.setTimeout(60_000);
  const roomName = `Handoff ${Date.now()}`;
  const alice = await browser.newPage();
  const bob = await browser.newPage();
  const roster = (page: Page) => page.evaluate(() => window.__BEAT_SNAPSHOT__?.players
    .filter(player => player.role === 'player').map(player => [player.displayName, player.playerId]).sort());
  try {
    await openArenaHome(host);
    await host.locator('#room-name').fill(roomName);
    await host.locator('#display-name').fill('Original');
    await host.getByRole('button', { name: 'Host', exact: true }).click();
    await host.getByRole('button', { name: 'Menu' }).click();
    await expect(host.getByRole('button', { name: 'Leave and pass hosting' })).toBeHidden();
    await host.getByRole('button', { name: 'Resume match' }).click();
    for (const [page, name] of [[alice, 'Alice'], [bob, 'Bob']] as const) {
      await page.goto('/');
      await page.locator('#display-name').fill(name);
      await page.locator('.room-row').filter({ hasText: roomName }).click();
      await expect.poll(() => roster(page)).toContainEqual([name, expect.any(String)]);
    }
    await expect.poll(() => roster(alice)).toHaveLength(3);
    const advertised = await host.locator('#hash-line').innerText();
    const remaining = (await roster(alice))!.filter(([name]) => name !== 'Original');
    for (const peer of [alice, bob]) {
      await peer.getByRole('button', { name: 'Menu' }).click();
      await expect(peer.getByRole('button', { name: 'Leave room' })).toBeVisible();
    }
    await host.getByRole('button', { name: 'Menu' }).click();
    await host.getByRole('button', { name: 'Leave and pass hosting' }).click();
    await expect(host.locator('#menu-view')).toBeVisible();
    await expect(host.locator('#menu-status-line')).toHaveText(/(Alice|Bob) is now hosting/);
    const role = (page: Page) => page.evaluate(() => window.__BEAT_NET_STATS__?.role);
    await expect.poll(async () => (await Promise.all([role(alice), role(bob)])).sort()).toEqual(['client', 'host']);
    for (const page of [alice, bob]) {
      await expect.poll(() => roster(page)).toEqual(remaining);
      const tick = await page.evaluate(() => window.__BEAT_SNAPSHOT__!.tick);
      await expect.poll(() => page.evaluate(() => window.__BEAT_SNAPSHOT__!.tick)).toBeGreaterThan(tick + 5);
    }
    const [successor, follower, followerName] = await role(alice) === 'host' ? [alice, bob, 'Bob'] as const : [bob, alice, 'Alice'] as const;
    await expect(successor.getByRole('button', { name: 'End match for everyone' })).toBeVisible();
    await expect(successor.getByRole('button', { name: 'Leave room' })).toBeHidden();
    await expect(follower.getByRole('button', { name: 'Leave room' })).toBeVisible();
    for (const peer of [successor, follower]) await peer.getByRole('button', { name: 'Resume match' }).click();
    const sequence = () => successor.evaluate(name => window.__BEAT_SNAPSHOT__?.players.find(p => p.displayName === name)?.lastInputSequence ?? 0, followerName);
    const previous = await sequence();
    await follower.keyboard.press('KeyD');
    await expect.poll(sequence).toBeGreaterThan(previous);
    const downloadEvent = successor.waitForEvent('download');
    await successor.locator('#export-live-replay').click();
    const download = await downloadEvent;
    const clip = parseReplay(Uint8Array.from(await readFile((await download.path())!)).buffer);
    expect(clip.metadata.setup).toEqual({ gameId: 'arena-classic', version: 1, config: clip.metadata.ruleset });
    expect(advertised).toContain(`content ${(await hashGameSetup(clip.metadata.setup!)).slice(0, 12)}`);
    const replay = new ReplayPlayer(clip);
    replay.seek(clip.durationMs);
    expect(replay.frame(0).snapshot.players.some(p => p.displayName === 'Original')).toBe(false);
    replay.seek(0);
    expect(replay.frame(0).snapshot.players.some(p => p.displayName === 'Original')).toBe(true);
    await expect(host.locator('.room-row').filter({ hasText: roomName })).toContainText('2/');
  } finally {
    await alice.close();
    await bob.close();
  }
});
