import type { CanvasArtwork } from '../../../assets/canvasArtwork';
import { worldToViewport, type CameraState } from '../../../render/camera';
import type { PlatformerArt } from './artwork';
import type { PlatformerLevel } from '../levelSchema';

type Ctx = CanvasRenderingContext2D;

function drawLayer(c: Ctx, cam: CameraState, sprite: CanvasArtwork, bottom: number, height: number, speed: number) {
  const width = Math.max(1, Math.ceil(height * 4));
  const offset = Math.round(cam.x * cam.scale * speed);
  const left = -((offset % width + width) % width);
  for (let x = left; x < cam.viewportWidth; x += width) {
    if (!sprite.draw(c, x + width / 2, bottom - height / 2, width, height)) return false;
  }
  return true;
}

function foothills(c: Ctx, cam: CameraState) {
  const { viewportWidth: w, viewportHeight: h } = cam;
  for (const [layer, color] of ['#77657a', '#51576a'].entries()) {
    c.fillStyle = color; c.beginPath(); c.moveTo(-2, h);
    const unit = cam.scale * 2.4;
    for (let i = -10; i < w / unit + 12; i++) {
      const px = i * unit - cam.x * (2 + 3 * layer);
      c.lineTo(px, h * (0.50 + layer * 0.09 + Math.sin(i * 2.1 + layer) * 0.045));
    }
    c.lineTo(w + 2, h); c.closePath(); c.fill();
  }
}

export function harbour(art: PlatformerArt, c: Ctx, cam: CameraState, level: PlatformerLevel) {
  const palette = level.sky;
  const { viewportWidth: w, viewportHeight: h } = cam;
  const sky = c.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, palette[0]); sky.addColorStop(0.65, palette[1]); sky.addColorStop(1, palette[2]);
  c.fillStyle = sky; c.fillRect(0, 0, w, h);
  c.fillStyle = '#ffdb99';
  c.beginPath(); c.arc(w * 0.73 - cam.x * 2, h * 0.27, h * 0.07, 0, Math.PI * 2); c.fill();
  const water = worldToViewport(cam, 0, 5.4).y;
  if (level.id === 'floodgate' || level.id === 'sunkenlock') {
    const bottom = Math.min(h, water) + 1;
    if (!drawLayer(c, cam, art.ridge, bottom, h * 0.6, 0.08)) foothills(c, cam);
    drawLayer(c, cam, art.town, bottom, h * 0.45, 0.18);
    drawLayer(c, cam, art.docks, bottom, h * 0.4, 0.32);
  } else {
    foothills(c, cam);
  }
  c.fillStyle = '#28606b'; c.fillRect(0, water, w, h);
  c.fillStyle = '#78b6ac';
  for (let i = 0; i < 17; i++) c.fillRect(((i * 131 - cam.x * 7) % w + w) % w, water + (i % 5) * 9, 14 + i % 4 * 8, 2);
}
