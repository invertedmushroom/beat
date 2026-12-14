import { afterEach, expect, it, vi } from 'vitest';
import { CanvasArtwork } from './canvasArtwork';

afterEach(() => vi.unstubAllGlobals());

it('leaves drawing to the game when images are unavailable', () => {
  const art = new CanvasArtwork('/crate.svg');
  expect(art.draw({} as CanvasRenderingContext2D, 0, 0, 32, 32)).toBe(false);
});

it('loads on first use and draws one cached raster at different sizes and centers', () => {
  const image = { src: '', complete: false, naturalWidth: 0, naturalHeight: 0 };
  vi.stubGlobal('Image', class { constructor() { return image; } });
  const rasterize = vi.fn();
  const raster = { getContext: () => ({ drawImage: rasterize }) };
  vi.stubGlobal('document', { createElement: () => raster });
  const drawImage = vi.fn();
  const c = { drawImage } as unknown as CanvasRenderingContext2D;
  const art = new CanvasArtwork('/ferry.svg');
  expect(image.src).toBe('');
  expect(art.draw(c, 0, 0, 20, 10)).toBe(false);
  expect(image.src).toBe('/ferry.svg');
  image.complete = true;
  expect(art.draw(c, 0, 0, 20, 10)).toBe(false);
  expect(drawImage).not.toHaveBeenCalled();

  image.naturalWidth = 448;
  image.naturalHeight = 108;
  expect(art.draw(c, 30, 20, 40, 10)).toBe(true);
  expect(art.draw(c, 50, 50, 80, 20)).toBe(true);
  expect(raster).toMatchObject({ width: 448, height: 108 });
  expect(rasterize).toHaveBeenCalledExactlyOnceWith(image, 0, 0);
  expect(drawImage.mock.calls).toEqual([[raster, 10, 15, 40, 10], [raster, 10, 40, 80, 20]]);
});
