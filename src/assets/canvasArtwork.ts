/** One lazy, reusable raster per drawing, owned by the game client. */
export class CanvasArtwork {
  private image?: HTMLImageElement;
  private raster?: HTMLCanvasElement;

  constructor(private readonly url: string) {}

  private pixels(): HTMLCanvasElement | undefined {
    if (this.raster) return this.raster;
    if (typeof Image === 'undefined') return undefined;
    if (!this.image) {
      this.image = new Image();
      this.image.src = this.url;
    }
    const image = this.image;
    if (!image.complete || !image.naturalWidth || !image.naturalHeight) return undefined;
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    context.drawImage(image, 0, 0);
    this.raster = canvas;
    this.image = undefined;
    return canvas;
  }

  /** Draw centered on (x, y). The caller can draw a fallback while loading or on failure. */
  draw(c: CanvasRenderingContext2D, x: number, y: number, width: number, height: number): boolean {
    const raster = this.pixels();
    if (!raster) return false;
    c.drawImage(raster, x - width / 2, y - height / 2, width, height);
    return true;
  }
}
