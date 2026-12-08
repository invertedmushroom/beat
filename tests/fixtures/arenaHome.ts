import type { Page } from '@playwright/test';

export async function openArenaHome(page: Page) {
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Game', exact: true }).selectOption('arena-classic');
}
