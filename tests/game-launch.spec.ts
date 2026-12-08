import { openArenaHome } from './fixtures/arenaHome';
import { expect, test } from '@playwright/test';

test('solo and host launch the selected module while preserving the Arena draft', async ({ context, page }) => {
  // Register the worker probe in both entry points without shipping a second game.
  await context.route('**/src/main.ts*', async route => {
    const response = await route.fetch();
    const register = `import { registerGame } from '/src/games/registry.ts';
      import { probeGame } from '/tests/fixtures/rngGame.ts';
      registerGame(probeGame, () => ({ ...probeGame, render() {} }));`;
    await route.fulfill({ response, body: register + await response.text() });
  });
  await context.route('**/src/engine/worker.ts*', route => route.fulfill({
    contentType: 'application/javascript', body: "import '/tests/fixtures/rng.worker.ts';",
  }));
  await openArenaHome(page);
  await page.getByRole('button', { name: 'Choose match / experiment' }).click();
  await page.getByRole('tab', { name: 'Advanced JSON' }).click();
  await page.locator('#rules-json').fill('{"unfinished":');
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const game = page.getByRole('combobox', { name: 'Game', exact: true });
  await game.selectOption('rng-probe');
  await expect(page.getByRole('button', { name: 'Lab', exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Solo', exact: true }).click();
  const activeGame = () => page.evaluate(() => window.__BEAT_SNAPSHOT__?.gameId);
  await expect.poll(activeGame).toBe('rng-probe');
  await expect(page.locator('#skill-bar')).toBeHidden();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: 'Leave solo game' }).click();
  await page.getByRole('button', { name: 'Host', exact: true }).click();
  await expect.poll(activeGame).toBe('rng-probe');
  const client = await context.newPage();
  await client.goto('/');
  await expect(client.locator('.room-row')).toContainText('1/2');
  await client.locator('.room-row').click();
  await expect.poll(() => client.evaluate(() => window.__BEAT_SNAPSHOT__?.gameId)).toBe('rng-probe');
  await client.getByRole('button', { name: 'Menu', exact: true }).click();
  const tick = await client.evaluate(() => window.__BEAT_SNAPSHOT__!.tick);
  await expect.poll(() => client.evaluate(() => window.__BEAT_SNAPSHOT__?.tick ?? 0)).toBeGreaterThan(tick);
  await client.getByRole('button', { name: 'Leave room' }).click();
  await expect.poll(activeGame).toBe('rng-probe');
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: 'End match for everyone' }).click();
  await page.getByRole('button', { name: 'End match', exact: true }).click();
  await game.selectOption('arena-classic');
  await page.getByRole('button', { name: 'Solo', exact: true }).click();
  await expect(page.locator('#rules-json')).toBeVisible();
  await expect(page.locator('#rules-json')).toHaveValue('{"unfinished":');
});
