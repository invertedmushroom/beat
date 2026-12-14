import { CanvasArtwork } from '../../../assets/canvasArtwork';

export function createArtwork() {
  return {
    crate: new CanvasArtwork(new URL('../../../../tiled/art/props/crate.svg?no-inline', import.meta.url).href),
    barrel: new CanvasArtwork(new URL('../../../../tiled/art/props/barrel.svg?no-inline', import.meta.url).href),
    feather: new CanvasArtwork(new URL('../../../../tiled/art/pickups/feather.svg?no-inline', import.meta.url).href),
    swift: new CanvasArtwork(new URL('../../../../tiled/art/pickups/swift.svg?no-inline', import.meta.url).href),
    ferry: new CanvasArtwork(new URL('../../../../tiled/art/props/ferry.svg?no-inline', import.meta.url).href),
    ridge: new CanvasArtwork(new URL('../../../../tiled/art/backgrounds/harbour-ridge.svg?no-inline', import.meta.url).href),
    town: new CanvasArtwork(new URL('../../../../tiled/art/backgrounds/harbour-town.svg?no-inline', import.meta.url).href),
    docks: new CanvasArtwork(new URL('../../../../tiled/art/backgrounds/harbour-docks.svg?no-inline', import.meta.url).href),
    walker: new CanvasArtwork(new URL('../../../../tiled/art/npcs/walker.svg?no-inline', import.meta.url).href),
    climber: new CanvasArtwork(new URL('../../../../tiled/art/npcs/climber.svg?no-inline', import.meta.url).href),
    drone: new CanvasArtwork(new URL('../../../../tiled/art/npcs/drone.svg?no-inline', import.meta.url).href),
    switchBase: new CanvasArtwork(new URL('../../../../tiled/art/fixtures/switch.svg?no-inline', import.meta.url).href),
    door: new CanvasArtwork(new URL('../../../../tiled/art/fixtures/door.svg?no-inline', import.meta.url).href),
    header: new CanvasArtwork(new URL('../../../../tiled/art/fixtures/door-header.svg?no-inline', import.meta.url).href),
    checkpoint: new CanvasArtwork(new URL('../../../../tiled/art/fixtures/checkpoint.svg?no-inline', import.meta.url).href),
    bouncePad: new CanvasArtwork(new URL('../../../../tiled/art/fixtures/bounce-pad.svg?no-inline', import.meta.url).href),
    body: new CanvasArtwork(new URL('../../../../tiled/art/boss/body.svg?no-inline', import.meta.url).href),
    arm: new CanvasArtwork(new URL('../../../../tiled/art/boss/arm.svg?no-inline', import.meta.url).href),
    eye: new CanvasArtwork(new URL('../../../../tiled/art/boss/eye.svg?no-inline', import.meta.url).href),
    crown: new CanvasArtwork(new URL('../../../../tiled/art/boss/crown.svg?no-inline', import.meta.url).href),
  };
}

export type PlatformerArt = ReturnType<typeof createArtwork>;
