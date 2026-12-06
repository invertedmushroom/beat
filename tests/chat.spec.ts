import { expect, test } from '@playwright/test';

test('room chat masks free text, relays quick chat over WebRTC, rejects disallowed names, and stays hidden in solo', async ({ context, page }) => {
  await page.goto('/');

  // 1. Disallowed room name is rejected before launching host.
  await page.locator('#display-name').fill('Captain');
  await page.locator('#room-name').fill('Bad Fuck Room');
  await page.getByRole('button', { name: 'Host', exact: true }).click();
  await expect(page.locator('#menu-status-line')).toContainText('disallowed language');
  await expect(page.locator('#arena-view')).toBeHidden();

  // 2. Solo mode hides room chat controls.
  await page.locator('#room-name').fill('Ferry Chat Room');
  await page.getByRole('button', { name: 'Solo', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__BEAT_SNAPSHOT__?.tick ?? 0)).toBeGreaterThan(1);
  await expect(page.locator('#chat-toggle')).toBeHidden();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: 'Leave solo game' }).click();

  // 3. Host a room and join with a second tab.
  await page.getByRole('button', { name: 'Host', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__BEAT_SNAPSHOT__?.tick ?? 0)).toBeGreaterThan(1);
  await expect(page.locator('#chat-toggle')).toBeVisible();

  const client = await context.newPage();
  await client.goto('/');
  await expect(client.locator('.room-row')).toContainText('Ferry Chat Room');

  // Disallowed display name is rejected on join.
  await client.locator('#display-name').fill('sh1thead');
  await client.locator('.room-row').click();
  await expect(client.locator('#menu-status-line')).toContainText('disallowed language');
  await expect(client.locator('#arena-view')).toBeHidden();

  // Valid display name joins cleanly.
  await client.locator('#display-name').fill('Scout');
  await client.locator('.room-row').click();
  await expect.poll(() => client.evaluate(() => window.__BEAT_SNAPSHOT__?.tick ?? 0)).toBeGreaterThan(1);
  await expect(client.locator('#chat-toggle')).toBeVisible();

  // 4. Desktop host opens chat with Enter, sends masked free-text, closes & refocuses canvas.
  await page.locator('#arena').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#chat-panel')).toBeVisible();
  await expect(page.locator('#chat-input')).toBeFocused();
  await page.locator('#chat-input').fill('watch out, fuck!');
  await page.keyboard.press('Enter');

  await expect(page.locator('#chat-panel')).toBeHidden();
  await expect(page.locator('#arena')).toBeFocused();
  await expect(page.locator('#chat-ambient')).toContainText('Captain: watch out, ***!');
  await expect(client.locator('#chat-ambient')).toContainText('Captain: watch out, ***!');
  await expect(client.locator('#chat-toggle')).toHaveAttribute('data-unread', 'true');

  // 5. Client opens chat (clearing unread dot) and sends a WebRTC quick-chat preset.
  await client.locator('#chat-toggle').click();
  await expect(client.locator('#chat-toggle')).not.toHaveAttribute('data-unread', 'true');
  await expect(client.locator('#chat-history')).toContainText('Captain: watch out, ***!');
  await client.locator('[data-quick-chat="switch"]').click();
  await expect(client.locator('#chat-panel')).toBeHidden();
  await expect(page.locator('#chat-ambient')).toContainText('Scout: Switch!');
  await expect(client.locator('#chat-ambient')).toContainText('Scout: Switch!');

  // 6. Burst rate limiting keeps the user's draft intact and reports retry status.
  await page.locator('#chat-toggle').click();
  await page.locator('#chat-input').fill('burst two');
  await page.keyboard.press('Enter');
  await page.locator('#chat-toggle').click();
  await page.locator('#chat-input').fill('burst three');
  await page.keyboard.press('Enter');
  await page.locator('#chat-toggle').click();
  await page.locator('#chat-input').fill('burst four blocked');
  await page.keyboard.press('Enter');
  await expect(page.locator('#chat-panel')).toBeVisible();
  await expect(page.locator('#chat-status')).toContainText('Slow down');
  await expect(page.locator('#chat-input')).toHaveValue('burst four blocked');
});

test('drafts and pending sends stay in the room where they started', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Host', exact: true }).click();
  await page.locator('#chat-toggle').click();
  const input = page.getByRole('textbox', { name: 'Chat message' });
  await input.fill('For the first room');
  await page.locator('#chat-close').click();
  await page.locator('#chat-toggle').click();
  await expect(input).toHaveValue('For the first room');

  const finishSend = await page.evaluateHandle(async modulePath => {
    const { LocalRoomDirectory } = await import(modulePath);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    LocalRoomDirectory.prototype.sendChat = () => pending;
    return finish;
  }, '/src/rooms/localDirectory.ts');
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-send')).toBeDisabled();
  await page.locator('#chat-close').click();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('#end-match').click();
  await page.locator('#confirm-end-match').click();

  await page.getByRole('button', { name: 'Host', exact: true }).click();
  await page.locator('#chat-toggle').click();
  await expect(input).toHaveValue('');
  await expect(page.locator('#chat-send')).toBeEnabled();
  await input.fill('For the second room');
  await finishSend.evaluate(finish => finish());
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('For the second room');
});

test('mobile chat opens without auto-focusing OSK, hides touch controls, and sends 1-tap quick chat', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const page = await context.newPage();
    await page.goto('/');
    await page.locator('#display-name').fill('MobilePilot');
    await page.locator('#room-name').fill('Mobile Room');
    await page.getByRole('button', { name: 'Host', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__BEAT_SNAPSHOT__?.tick ?? 0)).toBeGreaterThan(1);

    await expect(page.locator('#touch-joystick')).toBeVisible();
    await expect(page.locator('#skill-bar')).toBeVisible();
    await page.locator('#chat-toggle').click();
    await expect(page.locator('#chat-panel')).toBeVisible();

    // Does not auto-focus the text field on mobile so 1-tap quick chat avoids summoning the OSK.
    await expect(page.locator('#chat-input')).not.toBeFocused();
    await expect(page.locator('#touch-joystick')).toBeHidden();
    await expect(page.locator('#skill-bar')).toBeHidden();

    // Font size >= 16px prevents iOS Safari auto-zoom when tapping the input.
    const fontSize = await page.locator('#chat-input').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(fontSize).toBeGreaterThanOrEqual(16);

    // 1-tap quick chat sends, closes sheet, and restores touch controls.
    await page.locator('[data-quick-chat="ready"]').click();
    await expect(page.locator('#chat-panel')).toBeHidden();
    await expect(page.locator('#touch-joystick')).toBeVisible();
    await expect(page.locator('#skill-bar')).toBeVisible();
    await expect(page.locator('#chat-ambient')).toContainText('MobilePilot: Ready');
  } finally {
    await context.close();
  }
});
