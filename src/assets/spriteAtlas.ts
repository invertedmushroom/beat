export type SpriteClip = { frames: readonly number[]; ticks: number; once?: boolean };
export type AtlasManifest = { width: number; height: number; clips: Record<string, SpriteClip> };

export function spriteFrame(clip: SpriteClip, tick: number, startTick: number): number {
  const age = Math.max(0, Math.floor((tick - startTick) / clip.ticks));
  return clip.frames[clip.once ? Math.min(age, clip.frames.length - 1) : age % clip.frames.length];
}

const images = new Map<string, Promise<ImageBitmap | undefined>>();
function loadBitmap(url: string) {
  let image = images.get(url);
  if (!image) {
    image = fetch(url).then(async response => {
      if (!response.ok) return undefined;
      return createImageBitmap(await response.blob());
    }).catch(() => undefined);
    images.set(url, image);
    void image.then(bitmap => { if (!bitmap) images.delete(url); });
  }
  return image;
}

export class SpriteAtlas {
  private image?: ImageBitmap;
  constructor(url: string, private manifest: AtlasManifest) {
    if (typeof createImageBitmap === 'function') void loadBitmap(url).then(bitmap => { this.image = bitmap; });
  }
  draw(ctx: CanvasRenderingContext2D, clipName: string, elapsed: number, x: number, y: number, width: number, height: number, flipped: boolean): boolean {
    const clip = this.manifest.clips[clipName];
    if (!this.image || !clip) return false;
    const frame = spriteFrame(clip, elapsed, 0);
    const { width: w, height: h } = this.manifest;
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(x, y);
    ctx.scale(flipped ? -1 : 1, 1);
    ctx.drawImage(this.image, frame * w, 0, w, h, -width / 2, -height / 2, width, height);
    ctx.restore();
    return true;
  }
}
