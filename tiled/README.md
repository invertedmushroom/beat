# Authoring Floodgate Ferry stages in Tiled

Open `tiled/beat.tiled-project` in Tiled to load Beat’s object classes and properties. Open the stage’s `.tmj` file from the `levels` folder, edit it, and save.

To play your edit, refresh the local dev game, choose **Floodgate Ferry**, select the **Starting level**, and start a fresh match. Every stage loads its saved map directly. Append `?navdebug` or `?navdebug=climber` to the game URL to inspect navigation.

## Map coordinates and objects

- The default scale is 32 pixels per meter. The center of the map is game coordinate `(0, 0)`. Campaign maps share a maximum area of 148 by 22 meters.
- Use rectangle objects for collision geometry. Rotate a rectangle in Tiled to create a sloped ramp.
- Use Tiled’s object reference picker on `Door.opensWhen`, `Ferry.startsWhen`, `Crate.respawnWhen`, or `Exit.requires` to link a switch or boss.
- Set `Crate.kind` to `barrel` for exploding powder barrels, and use `Breakable` blocks for cracked walls shattered by blasts or boss slams.
- Place `Encounter` rectangles for non-blocking in-world speech bubbles: set `encounterId` to a script in `src/games/platformer/encounters.ts`, or set `speakerName` and `text` inline (with optional `speakerId` and `requires` object references).

## Editing the artwork

Open [Floodgate-Ferry.tsj](art/Floodgate-Ferry.tsj) in Tiled to browse the artwork. Edit the individual SVGs under [art](art/) in Inkscape. Keep the page size and `viewBox` unchanged, save, then refresh the dev game. No export or map conversion is needed.

- **Props and pickups** use the object positions from the stage. Keep the ferry deck at the top edge of its page so it lines up with the walkable surface.
- **Harbour backgrounds** repeat horizontally in Floodgate and Sunken Lock. Match the left and right edges of each drawing. The three layers move at different speeds.
- **Gatekeeper** uses a body, a mirrored arm, an eye housing and a crown. The game draws the pupil, furnace light and attack warnings and moves the parts using the match tick.

The collection is a visual reference. Keep placing gameplay objects with the classes above. For a mock-up in a stage, put tile objects on a separate hidden layer so the importer skips them. The game loads the SVGs directly through [artwork.ts](../src/games/platformer/render/artwork.ts). When adding or renaming art, update both that file and the collection.

## Adding a stage

Save a copy of an existing map under a new filename in `tiled/levels/` and set its map properties `levelId` and `name`. Import the new map in `src/games/platformer/levels.ts` and add it to the `levels` array in campaign order. The starting-level picker uses that same list.
