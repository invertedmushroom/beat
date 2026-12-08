import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const importer = new URL('../src/games/platformer/tiled.ts', import.meta.url);

export function tiledLevelSource(raw: string, filename: string, importerPath: string) {
  const map = JSON.stringify(JSON.parse(raw));
  const fallbackId = JSON.stringify(basename(filename, '.tmj'));
  return `import { importTiledLevel } from ${JSON.stringify(importerPath)};\nexport default importTiledLevel(${map}, ${fallbackId});`;
}

// Playwright also loads the game registry in Node to check recordings and host handoffs.
export function registerTiledLevelsForNode() {
  registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith('file:') || !url.endsWith('.tmj')) return nextLoad(url, context);
      const path = fileURLToPath(url);
      return { format: 'module', source: tiledLevelSource(readFileSync(path, 'utf8'), path, importer.href), shortCircuit: true };
    },
  });
}
