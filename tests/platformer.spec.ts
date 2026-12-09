import { expect, test, type Browser, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { parseReplay, ReplayRecorder, serializeReplay } from '../src/replay/archive';
import type { PlatformerState } from '../src/games/platformer/state';
import { ferryX, type PlatformerLevel } from '../src/games/platformer/levelSchema';
import { platformer } from '../src/games/platformer/descriptor';
import { levelById, startingLevels } from '../src/games/platformer/levels';
import { createCameraState, stepFollowCamera, worldToViewport, type FollowTargetSample, type Vec2 } from '../src/render/camera';

const floodgate = levelById('floodgate');

function platformerTapPosition(
  level: PlatformerLevel, bounds: { width: number; height: number }, rider: FollowTargetSample, target: Vec2,
) {
  const cameraAt = (at: Vec2) =>
    createCameraState(level.worldBounds, bounds.width, bounds.height, at, 1, platformer.camera);
  const center = stepFollowCamera(undefined, rider, bounds.width / cameraAt(rider).scale, 0, platformer.camera);
  return worldToViewport(cameraAt(center), target.x, target.y);
}

async function start(page: Page, mode: 'Host' | 'Solo') {
  await page.getByRole('combobox', { name: 'Game', exact: true }).selectOption('platformer');
  await page.getByRole('button', { name: mode, exact: true }).click();
  await page.waitForFunction(() => window.__BEAT_SNAPSHOT__?.gameId === 'platformer');
}

async function openProfilePicker(page: Page) {
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByText('All control profiles', { exact: true }).click();
  return page.getByLabel('Control profile');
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
  await page.keyboard.down('ArrowRight');
  try {
    await page.waitForFunction(() => window.__BEAT_SNAPSHOT__?.gameState?.levelId === 'bellows');
  } finally { await page.keyboard.up('ArrowRight'); }
  expect(await page.evaluate(() => window.__BEAT_SNAPSHOT__?.match.finished)).toBe(false);
}

async function deckOffset(page: Page) {
  const snapshot = await page.evaluate(() => window.__BEAT_SNAPSHOT__!);
  const state = snapshot.gameState as PlatformerState;
  const player = snapshot.players.find(p => p.displayName === 'Rider')!;
  expect(state.riders.find(r => r.playerId === player.playerId)?.support).toBe('ferry');
  return player.x - ferryX(floodgate.movingPlatforms[0], snapshot.tick, state.switches.sluice);
}

async function trackVisibleSigns(fresh: Page) {
  // Observe the actual visible canvas sign on each frame, including after a backward seek.
  await fresh.addInitScript(() => {
    const proto = CanvasRenderingContext2D.prototype;
    const clear = proto.clearRect, draw = proto.fillText;
    proto.clearRect = function (...args) {
      delete this.canvas.dataset.waymark;
      clear.apply(this, args);
    };
    proto.fillText = function (text, x, y, maxWidth) {
      if (['Floodgate Ferry', 'Bellows Gallery'].includes(text) && x >= 0 && x <= this.canvas.clientWidth && y >= 0 && y <= this.canvas.clientHeight)
        this.canvas.dataset.waymark = text;
      draw.call(this, text, x, y, maxWidth);
    };
  });
}

async function verifySuccessorReplay(browser: Browser, rider: Page, switchTick: number) {
  const download = rider.waitForEvent('download');
  await rider.locator('#export-live-replay').click();
  const path = (await (await download).path())!;
  const clip = parseReplay(Uint8Array.from(await readFile(path)).buffer);
  expect(clip.metadata.setup).toEqual({ gameId: 'platformer', version: platformer.version, config: { levelId: 'floodgate' } });
  const fresh = await browser.newPage();
  try {
    await trackVisibleSigns(fresh);
    await fresh.goto('/');
    await fresh.locator('#replay-file').setInputFiles(path);
    await expect(fresh.locator('#replay-controls')).toBeVisible();
    const timeline = fresh.locator('#replay-timeline');
    const end = (await timeline.getAttribute('max'))!;
    await timeline.fill(end);
    await expect.poll(() => fresh.evaluate(() => window.__BEAT_SNAPSHOT__?.gameState?.levelId)).toBe('bellows');
    await timeline.fill('0');
    await expect.poll(() => fresh.evaluate(() => (window.__BEAT_SNAPSHOT__?.gameState as PlatformerState)?.switches.sluice)).toBeUndefined();
    await expect(fresh.locator('canvas[data-waymark="Floodgate Ferry"]')).toBeVisible();
    await timeline.fill(String(Math.ceil((switchTick + 3 - clip.frames[0].tick) * 1000 / 30)));
    await expect.poll(() => fresh.evaluate(() => (window.__BEAT_SNAPSHOT__?.gameState as PlatformerState)?.switches.sluice)).toBe(switchTick);
    const enteredAt = await rider.evaluate(() => window.__BEAT_SNAPSHOT__!.players[0].respawnTick);
    const arrival = clip.frames.find(f => f.tick >= enteredAt)!;
    await timeline.fill(String(Math.ceil((arrival.tick - clip.frames[0].tick) * 1000 / 30)));
    await expect(fresh.locator('canvas[data-waymark="Bellows Gallery"]')).toBeVisible();
  } finally { await fresh.close(); }
}

for (const { id: levelId } of startingLevels) {
  test('starts solo and joins a hosted match directly at ' + levelId, async ({ page, context, browser }) => {
    await page.goto('/');
    const game = page.getByRole('combobox', { name: 'Game', exact: true });
    const level = page.getByRole('combobox', { name: 'Starting level' });
    await game.selectOption('platformer');
    await level.selectOption(levelId);
    await game.selectOption('arena-classic');
    await expect(level).toBeHidden();
    await game.selectOption('platformer');
    await expect(level).toHaveValue(levelId);
    const stage = (p: Page) => p.evaluate(() => window.__BEAT_SNAPSHOT__?.gameState?.levelId);
    await page.getByRole('button', { name: 'Solo', exact: true }).click();
    await expect.poll(() => stage(page)).toBe(levelId);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('button', { name: 'Leave solo game' }).click();
    const roomName = levelId + Date.now();
    await page.getByLabel('Room', { exact: true }).fill(roomName);
    await page.getByRole('button', { name: 'Host', exact: true }).click();
    const guest = process.env.BEAT_TEST_STDB_HANDOFF ? await browser.newPage() : await context.newPage();
    try {
      await guest.goto('/');
      const room = guest.locator('.room-row').filter({ hasText: roomName });
      await expect(room).toContainText('v2');
      await room.click();
      await expect.poll(() => stage(guest)).toBe(levelId);
      if (levelId === 'pressworks') {
        const download = guest.waitForEvent('download');
        await guest.locator('#export-live-replay').click();
        const file = (await (await download).path())!;
        await guest.getByRole('button', { name: 'Menu', exact: true }).click();
        await guest.getByRole('button', { name: 'Leave room' }).click();
        await guest.locator('#replay-file').setInputFiles(file);
        await expect(guest.locator('#replay-controls')).toBeVisible();
        await expect.poll(() => stage(guest)).toBe(levelId);
      }
    } finally { await guest.close(); }
  });
}

test.describe('Floodgate touch controls', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('a level tap over open water jumps through the tapped point after the ferry leaves', async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/');
    await page.locator('#display-name').fill('Rider');
    await start(page, 'Solo');
    await (await openProfilePicker(page)).selectOption('tap-move');
    await page.locator('#controls-close').click();

    const bank = floodgate.solids.find(s => s.id === 'west-quay')!;
    const lip = bank.x + bank.width / 2;
    await walkTo(page, 'Rider', false, floodgate.switches[0].x);
    await walkTo(page, 'Rider', true, lip - 1.4);
    const ferry = floodgate.movingPlatforms[0];
    await expect.poll(async () => {
      const snap = await page.evaluate(() => window.__BEAT_SNAPSHOT__!);
      return ferryX(ferry, snap.tick, (snap.gameState as PlatformerState).switches.sluice);
    }, { timeout: 8_000 }).toBeGreaterThan(lip + 7);

    const rider = await page.evaluate(() => window.__BEAT_SNAPSHOT__!.players[0]);
    const target = { x: rider.x + 3, y: rider.y };
    const bounds = (await page.locator('#arena').boundingBox())!;
    const tap = platformerTapPosition(floodgate, bounds, rider, target);
    await page.touchscreen.tap(bounds.x + tap.x, bounds.y + tap.y);
    await page.waitForFunction(() => window.__BEAT_SNAPSHOT__!.players[0].vy < -1, undefined, { timeout: 2_000 });
    await page.waitForFunction(target => {
      const r = window.__BEAT_SNAPSHOT__!.players[0];
      return r.vy > 0 && Math.hypot(r.x - target.x, r.y - target.y) < 0.5;
    }, target, { timeout: 2_000 });
  });

  test('a tap beyond the closed sluice gate flashes at the finger and expires', async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/');
    await start(page, 'Solo');
    await (await openProfilePicker(page)).selectOption('tap-move');
    await page.locator('#controls-close').click();
    await page.waitForFunction(() => window.__BEAT_SNAPSHOT__?.players[0]?.anim?.clip === 'idle');

    const canvas = page.locator('#arena');
    const bounds = (await canvas.boundingBox())!;
    const rider = await page.evaluate(() => window.__BEAT_SNAPSHOT__!.players[0]);
    const tap = platformerTapPosition(floodgate, bounds, rider, { x: floodgate.doors[0].x + 1.5, y: rider.y });
    const hasCross = () => canvas.evaluate((el: HTMLCanvasElement, p) => {
      const x = Math.round(p.x * el.width / el.clientWidth);
      const y = Math.round(p.y * el.height / el.clientHeight);
      const [r, g, b] = el.getContext('2d')!.getImageData(x, y, 1, 1).data;
      return r === 255 && g === 130 && b === 122;
    }, tap);
    expect(await hasCross()).toBe(false);
    await page.touchscreen.tap(bounds.x + tap.x, bounds.y + tap.y);
    await expect.poll(hasCross, { intervals: [16], timeout: 1_000 }).toBe(true);
    await expect.poll(hasCross).toBe(false);
  });

  test('jumps up beside the Bellows bank and walks to a second tap on the shelf', async ({ page, context }) => {
    const level = levelById('bellows');
    const bank = level.solids.find(s => s.id === 'bank-top')!;
    const floor = level.solids.find(s => s.id === 'outflow')!;
    const lip = bank.x + bank.width / 2;
    const standY = bank.y - bank.height / 2 - 0.71;
    const spawn = { x: lip + 0.36, y: floor.y - floor.height / 2 - 0.71 };
    // Start beside the campaign ledge so the first tap launches the rider immediately.
    await context.route(/\/tiled\/levels\/bellows\.tmj(?:\?|$)/, route => route.fulfill({
      contentType: 'application/javascript', body: 'export default ' + JSON.stringify({ ...level, spawns: [spawn] }),
    }));
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/');
    await page.getByRole('combobox', { name: 'Game', exact: true }).selectOption('platformer');
    await page.getByRole('combobox', { name: 'Starting level' }).selectOption(level.id);
    await page.getByRole('button', { name: 'Solo', exact: true }).click();
    await (await openProfilePicker(page)).selectOption('tap-move');
    await page.locator('#controls-close').click();
    const rider = await page.evaluate(() => window.__BEAT_SNAPSHOT__!.players[0]);
    expect(rider.x).toBeCloseTo(spawn.x, 1);
    const target = { x: lip - 0.8, y: bank.y - bank.height / 2 + 0.05 };
    const bounds = (await page.locator('#arena').boundingBox())!;
    const tap = platformerTapPosition(level, bounds, rider, target);
    await page.touchscreen.tap(bounds.x + tap.x, bounds.y + tap.y);
    await page.waitForFunction(() => {
      const r = window.__BEAT_SNAPSHOT__!.players[0];
      return r.vy < -1 && Math.abs(r.vx) < 0.05;
    }, undefined, { timeout: 2_000 });
    const newTarget = { x: lip - 3, y: target.y };
    const retap = platformerTapPosition(level, bounds, rider, newTarget);
    await page.touchscreen.tap(bounds.x + retap.x, bounds.y + retap.y);
    await page.waitForFunction(({ target, standY }) => {
      const r = window.__BEAT_SNAPSHOT__!.players[0];
      return Math.abs(r.x - target.x) < 0.45 && Math.abs(r.y - standY) < 0.08 && r.vy === 0 && Math.abs(r.vx) < 0.05;
    }, { target: newTarget, standY }, { timeout: 2_000 });
  });

  test('starts with platform buttons and supports jumping from either pad with Platform touch', async ({ page, context }) => {
    await page.goto('/');
    await start(page, 'Solo');
    const picker = await openProfilePicker(page);
    await expect(picker).toHaveValue('platform-buttons');
    await picker.selectOption('platform-touch');
    await page.locator('#controls-close').click();
    const onGround = () => page.waitForFunction(() => {
      const frame = window.__BEAT_SNAPSHOT__;
      return frame && (frame.gameState as PlatformerState).riders[0]?.lastGroundTick === frame.tick;
    });
    await onGround();

    const stick = await page.locator('#touch-joystick').boundingBox();
    if (!stick) throw new Error('Movement stick is missing');
    const touch = await context.newCDPSession(page);
    const x = stick.x + stick.width * 0.75;
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x, y: stick.y + stick.height * 0.5 }],
    });
    await page.waitForFunction(() => (window.__BEAT_SNAPSHOT__?.players[0]?.vx ?? 0) > 0);
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove', touchPoints: [{ x, y: stick.y + stick.height * 0.16 }],
    });
    await page.waitForFunction(() => {
      const rider = window.__BEAT_SNAPSHOT__?.players[0];
      return rider && rider.vx > 0 && rider.vy < 0;
    });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await onGround();

    await page.locator('#touch-fire').tap();
    await page.waitForFunction(() => {
      const rider = window.__BEAT_SNAPSHOT__?.players[0];
      return rider && rider.vy < 0 && !rider.jumpHeld;
    });
  });

  test('applies every manual choice and remembers it across launches', async ({ page }) => {
    await page.goto('/');
    await start(page, 'Solo');
    const picker = await openProfilePicker(page);
    await expect(picker.locator('option:disabled')).toHaveCount(0);
    const profileIds = await picker.locator('option').evaluateAll(options => options.map(o => (o as HTMLOptionElement).value));
    for (const id of profileIds) {
      await picker.selectOption(id);
      await expect(page.locator('.app-shell')).toHaveAttribute('data-control-profile', id);
    }

    await picker.selectOption('desktop-kbm');
    await page.reload();
    await start(page, 'Solo');
    await expect(picker).toHaveValue('desktop-kbm');
    await expect(page.locator('.app-shell')).toHaveAttribute('data-control-profile', 'desktop-kbm');
  });
});

test('committing a control profile returns the arrow keys to the rider', async ({ page }) => {
  await page.goto('/');
  await start(page, 'Solo');
  const picker = await openProfilePicker(page);
  await picker.selectOption('platform-touch');
  await picker.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  await expect(picker).toHaveValue('desktop-kbm');
  await expect(page.locator('#arena')).toBeFocused();

  // Confirming the already-selected option does not emit a change event.
  await picker.click();
  await page.keyboard.press('Enter');
  await expect(page.locator('#arena')).toBeFocused();
  await page.keyboard.down('ArrowRight');
  try {
    await page.waitForFunction(() => (window.__BEAT_SNAPSHOT__?.players[0]?.vx ?? 0) > 0);
    await expect(picker).toHaveValue('desktop-kbm');
  } finally { await page.keyboard.up('ArrowRight'); }
});

test('a canvas click used to leave the picker only restores game focus', async ({ page }) => {
  await page.goto('/');
  await start(page, 'Solo');
  await page.waitForFunction(() => {
    const frame = window.__BEAT_SNAPSHOT__;
    return frame && (frame.gameState as PlatformerState).riders[0]?.lastGroundTick === frame.tick;
  });
  const canvas = page.locator('#arena');
  await (await openProfilePicker(page)).focus();
  const startTick = await page.evaluate(() => window.__BEAT_SNAPSHOT__!.tick);
  await canvas.click();
  await expect(canvas).toBeFocused();
  await page.waitForFunction(tick => window.__BEAT_SNAPSHOT__!.tick >= tick + 4, startTick);
  const frame = await page.evaluate(() => window.__BEAT_SNAPSHOT__!);
  expect((frame.gameState as PlatformerState).riders[0].lastGroundTick).toBe(frame.tick);
  await canvas.click();
  await page.waitForFunction(() => (window.__BEAT_SNAPSHOT__?.players[0]?.vy ?? 0) < 0);
});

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

test('the crossing clock seeks with the replay and stops at the recorded finish tick', async ({ page }) => {
  await page.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      if (/^(Finish time |\d+:\d\d · )/.test(text)) this.canvas.dataset.crossingTime = text;
      draw.call(this, text, ...args);
    };
  });
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Game', exact: true }).selectOption('platformer');
  await page.getByRole('combobox', { name: 'Starting level' }).selectOption('pressworks');
  await page.getByRole('button', { name: 'Solo', exact: true }).click();
  const canvas = page.locator('#arena');
  await expect(canvas).toHaveAttribute('data-crossing-time', /^0:\d\d · /);
  const frame = await page.evaluate(() => window.__BEAT_SNAPSHOT__!);
  const setup = { gameId: 'platformer', version: platformer.version, config: { levelId: 'pressworks' } };
  const recorder = new ReplayRecorder({ version: 1, source: 'solo', recordedAt: 0, setup });
  for (const tick of [1799, 1800, 1890]) {
    const finished = tick >= 1800;
    recorder.record({ ...frame, tick, nowMs: tick * 1000 / platformer.tickRate,
      match: { ...frame.match, elapsedTicks: tick, finished },
      gameState: { ...frame.gameState, finishedTick: finished ? 1800 : null } });
  }
  await page.reload();
  await page.locator('#replay-file').setInputFiles({ name: 'finish.beat', mimeType: 'application/octet-stream',
    buffer: Buffer.from(serializeReplay(recorder.clip()!)) });
  await expect(canvas).toHaveAttribute('data-crossing-time', /^0:59 · /);
  const next = page.getByRole('button', { name: 'Next replay frame' });
  await next.click();
  await expect(canvas).toHaveAttribute('data-crossing-time', 'Finish time 1:00');
  await next.click();
  await expect.poll(() => page.evaluate(() => window.__BEAT_SNAPSHOT__?.tick)).toBe(1890);
  await expect(canvas).toHaveAttribute('data-crossing-time', 'Finish time 1:00');
  await page.locator('#replay-timeline').fill('0');
  await expect(canvas).toHaveAttribute('data-crossing-time', /^0:59 · /);
});

test('a guest unlocks audio on join and resumes suspended audio from gameplay keys', async ({ context, page: host }) => {
  await host.goto('/');
  const roomName = 'Sound check ' + Date.now();
  await host.locator('#room-name').fill(roomName);
  await start(host, 'Host');
  const guest = await context.newPage();
  await guest.goto('/');
  const room = guest.locator('.room-row').filter({ hasText: roomName });
  await expect(room).toBeVisible();
  const audio = await guest.evaluateHandle(async (directoryModule) => {
    let context: AudioContext | undefined;
    window.AudioContext = new Proxy(AudioContext, {
      construct(target, args) {
        context = Reflect.construct(target, args) as AudioContext;
        return context;
      },
    });
    // Exercise a pending directory round trip even with the synchronous local adapter.
    const { LocalRoomDirectory } = await import(directoryModule);
    const refresh = LocalRoomDirectory.prototype.refreshRooms;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    LocalRoomDirectory.prototype.refreshRooms = async function () {
      await pending;
      return refresh.call(this);
    };
    return { state: () => context?.state, suspend: () => context!.suspend(), release };
  }, '/src/rooms/localDirectory.ts');
  await room.click();
  expect(await audio.evaluate(a => a.state())).toBeDefined();
  await audio.evaluate(a => a.release());
  await expect.poll(() => guest.evaluate(() => window.__BEAT_SNAPSHOT__?.players.length)).toBe(2);
  await expect.poll(() => audio.evaluate(a => a.state())).toBe('running');
  await audio.evaluate(a => a.suspend());
  await expect(guest.locator('body')).toBeFocused();
  await guest.keyboard.press('ArrowRight');
  await expect.poll(() => audio.evaluate(a => a.state())).toBe('running');
});

test('plays the live switch once and seeks over it silently in replay', async ({ page }) => {
  await page.addInitScript(() => {
    const startTone = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (when) {
      if (this.type === 'triangle') {
        document.body.dataset.sweeps = String(Number(document.body.dataset.sweeps ?? 0) + 1);
      }
      startTone.call(this, when);
    };
    Object.defineProperty(navigator, 'vibrate', { value: () => {
      document.body.dataset.pulses = String(Number(document.body.dataset.pulses ?? 0) + 1);
      return true;
    } });
  });
  await page.goto('/');
  await page.locator('#display-name').fill('Rider');
  await start(page, 'Solo');
  await walkTo(page, 'Rider', false, -17);
  await page.waitForFunction(() => {
    const s = window.__BEAT_SNAPSHOT__!;
    return s.tick > (s.gameState as PlatformerState).switches.sluice + 14;
  });
  const switchTick = await page.evaluate(() => (window.__BEAT_SNAPSHOT__!.gameState as PlatformerState).switches.sluice);
  const body = page.locator('body');
  await expect(body).toHaveAttribute('data-sweeps', '1');
  await expect(body).toHaveAttribute('data-pulses', '1');
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: 'Leave solo game' }).click();
  await page.locator('#watch-replay').click();
  const timeline = page.locator('#replay-timeline');
  await timeline.fill('0');
  await page.waitForFunction(() => {
    const snapshot = window.__BEAT_SNAPSHOT__;
    return snapshot && (snapshot.gameState as PlatformerState).switches.sluice === undefined;
  });
  const firstTick = await page.evaluate(() => window.__BEAT_SNAPSHOT__!.tick);
  await timeline.fill(String(Math.ceil((switchTick + 1 - firstTick) * 1000 / 30)));
  await page.waitForFunction(() => window.__BEAT_SNAPSHOT__?.events?.some(e => e.kind === 'switch'));
  await expect(body).toHaveAttribute('data-sweeps', '1');
  await expect(body).toHaveAttribute('data-pulses', '1');
});

for (const departure of ['menu', 'crash', 'gallery'] as const) {
  test('continues the crossing after host departure · ' + departure, async ({ browser, page: host }) => {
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
      // Compare authoritative positions on both hosts once the rider has released Right.
      await host.waitForFunction(() => {
        const s = window.__BEAT_SNAPSHOT__!;
        const rider = s.players.find(p => p.displayName === 'Rider' && p.x > -1);
        return rider && (s.gameState as PlatformerState).riders.some(r => r.playerId === rider.playerId && !r.move && r.support === 'ferry');
      });
      const offset = await deckOffset(host);
      const switchTick = await rider.evaluate(() => (window.__BEAT_SNAPSHOT__!.gameState as PlatformerState).switches.sluice);
      if (departure === 'gallery') {
        await landAtBeacon(rider, 'Rider');
        await walkTo(rider, 'Rider', true, -22.8);
        await rider.waitForFunction(() => !!(window.__BEAT_SNAPSHOT__!.gameState as PlatformerState).switches.vent);
      }
      if (departure !== 'crash') {
        await host.getByRole('button', { name: 'Menu', exact: true }).click();
        await host.getByRole('button', { name: 'Leave and pass hosting' }).click();
        await expect(host.locator('#menu-view')).toBeVisible();
      } else {
        const cdp = await host.context().newCDPSession(host);
        void cdp.send('Page.crash').catch(() => undefined);
      }
      await rider.waitForFunction(() => window.__BEAT_NET_STATS__?.role === 'host', undefined, { timeout: 30_000 });
      if (departure === 'gallery') {
        const restored = await rider.evaluate(() => window.__BEAT_SNAPSHOT__!);
        const state = restored.gameState as PlatformerState;
        expect(state.levelId).toBe('bellows');
        expect(state.switches.vent).toBeGreaterThan(0);
        expect(state.riders[0].checkpoint).toBe('pump');
        expect(restored.players.map(p => p.displayName)).toEqual(['Rider']);
        expect(restored.players[0].x).toBeLessThan(-21);
        await walkTo(rider, 'Rider', true, -17);
      } else {
        expect(await deckOffset(rider)).toBeCloseTo(offset, 1);
        await landAtBeacon(rider, 'Rider');
      }

      await verifySuccessorReplay(browser, rider, switchTick);
    } finally { await rider.close(); }
  });
}
