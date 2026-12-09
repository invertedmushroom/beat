# Authoring Floodgate Ferry stages in Tiled

Open `tiled/beat.tiled-project` in Tiled to load Beat’s object classes and properties. Open the stage’s `.tmj` file from the `levels` folder, edit it, and save.

To play your edit, refresh the local dev game, choose **Floodgate Ferry**, select the **Starting level**, and start a fresh match. All seven stages load their saved map directly. Append `?navdebug` or `?navdebug=climber` to the game URL to inspect navigation.

## Map coordinates and objects

- The default scale is 32 pixels per meter. The center of the map is game coordinate `(0, 0)`. Campaign maps share a maximum area of 148 by 22 meters.
- Use rectangle objects for collision geometry. Rotate a rectangle in Tiled to create a sloped ramp.
- Use Tiled’s object reference picker on `Door.opensWhen`, `Ferry.startsWhen`, `Crate.respawnWhen`, or `Exit.requires` to link a switch or boss.
- Set `Crate.kind` to `barrel` for exploding powder barrels, and use `Breakable` blocks for cracked walls shattered by blasts or boss slams.

## Adding a stage

Save a copy of an existing map under a new filename in `tiled/levels/` and set its map properties `levelId` and `name`. Import the new map in `src/games/platformer/levels.ts` and add it to the `levels` array in campaign order. The starting-level picker uses that same list.
