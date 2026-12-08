import { defineConfig, devices } from '@playwright/test';
import { registerTiledLevelsForNode } from './tools/tiledModules';

registerTiledLevelsForNode();

export default defineConfig({
  testDir: './tests',
  testIgnore: '**/pwa/**',
  timeout: 20_000,
  use: {
    baseURL: 'http://127.0.0.1:5177',
    // Same-machine browser tests explicitly opt into direct WebRTC connections.
    storageState: { cookies: [], origins: [{ origin: 'http://127.0.0.1:5177', localStorage: [
      { name: 'beat.uiPreferences.v1', value: JSON.stringify({ relayOnly: false }) },
    ] }] },
    trace: 'on-first-retry',
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://127.0.0.1:5177',
    reuseExistingServer: !process.env.CI,
    timeout: 20_000,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});

