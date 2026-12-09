<img src="public/icon.svg" width="64" height="64" alt="Beat logo" />

# Beat

[![Play Beat — open in your browser](docs/images/play.svg)](https://invertedmushroom.github.io/beat/)

Beat is a playground for multiplayer physics games that run in the browser.
Play **Arena Classic** to try a combat kit or tinker with its rules. In **Floodgate Ferry**,
play solo or with a friend to open gates, ride ferries and cross a campaign of stages.

One player's browser hosts the match and runs the Rapier2D simulation. Other players
connect over WebRTC. You can also add a game to this repo as a TypeScript module.

[Add a game to Beat](docs/guide/game-modules.md) ·
[Phone setup](docs/guide/pwa.md#https-on-a-same-wi-fi-phone) ·
[Netcode](docs/guide/networking.md) · [Replay debugger](docs/guide/replays.md)

![Physics Playground in Lab, showing the arena, a tethered weight, a training dummy and the four-slot loadout](docs/images/arena.png)

*Physics Playground in Lab. Spawn actors, cast physics abilities, pause the simulation and inspect what happened.*

## Games

- **Arena Classic.** Choose Duel, King of the Hill or Relic Push. In the Workbench you
  can change movement, swap the four equipped abilities and add mechanics such as
  combos. Open the Lab to try your rules against a dummy before hosting a match.
- **Floodgate Ferry.** Throw the switch and catch the ferry in the first stage, jump
  the spillway in Bellows Gallery, then cross the presses in Counterweight Works.
  Sluice Vault and Tidal Caverns add crates, tether targets and enemies. Later stages
  add a boss, The Gatekeeper, and exploding powder barrels. The game picker lets you
  start on any stage.

![Beat's match builder with Duel, King of the Hill and Relic Push cards and the current arena configuration](docs/images/workbench.png)

*Choose a match, change movement, swap abilities and add mechanics before hosting the resulting rules.*

### Controls

In Arena Classic, move with **WASD** or the **arrow keys**, aim with the mouse, and
cast with **left click**, **Space** or **1–4**. Charged abilities fire on release or,
when configured, at full charge. On phones, the selected control profile determines
how the movement stick and aim buttons behave.

In Floodgate Ferry, move with **A/D** or **Left/Right**, jump (and double-jump or
wall-jump) with **W**, **Up** or **Space**, press **S** or **Down** to drop through
one-way ledges, and hold/release **2** or **right click** to aim and fire the tether
(grabbing crates, stunned enemies, or grapple rings and throwing carried objects).
On a phone, drag the stick sideways to walk, pull down to drop through ledges, tap
**Jump** to jump, and drag **Tether** to aim and release. For up-to-jump movement
and a second jump pad, choose **Platform touch** in **Controls**. With **Tap to move**,
tap near floor height to walk. Tap open air above and to one side to run toward that
spot and jump as you approach it. Tap a ledge to follow a route to it. You can also
walk straight into water.

## How rooms work

One browser hosts each room and owns its simulation. Other browsers send inputs to
that host and receive authoritative snapshots. SpacetimeDB provides the room directory,
host identity, join ledger and WebRTC signaling (signaling rows are restricted by
row-level security to their recipient). **Settings → Hide IP via TURN relay** is on by
default and requires a configured TURN relay. Turning it off allows direct connections
and can expose your public IP to other peers in the room.

In a SpacetimeDB room, **Menu → Leave and pass hosting** transfers the running match
to an eligible player. If the host disconnects, the room can elect a successor.
Live rooms also include room-scoped chat: free-text messages go through SpacetimeDB
(moderated, rate-limited, and restricted to room members via row-level security), while
one-tap quick-chat callouts ride the WebRTC control channel.
The [networking guide](docs/guide/networking.md) explains how clients handle latency and
recover from missing snapshots.

Use **Save replay** to keep a recording as a `.beat` file. You can reopen it, scrub
through the match or step through individual samples. After the first complete PWA
download, Solo, Lab and replay playback also work offline.

## Run locally

Use Node.js 24, as in the GitHub Actions build, then:

```powershell
npm install
npm run dev
```

Open `http://127.0.0.1:5177`. Solo and Lab run locally without setting up SpacetimeDB.

For a quick multiplayer test, open two tabs on that same origin:

1. In tab A, enter a room name and press **Host**.
2. In tab B, click that room in the room list.
3. Move and cast in either tab.

The default directory uses browser storage and `BroadcastChannel`. It connects tabs
in the same browser; use the SpacetimeDB configuration below for separate devices.

### Playtest on a phone over Wi-Fi

The [phone HTTPS guide](docs/guide/pwa.md#https-on-a-same-wi-fi-phone) includes the complete
`mkcert` recipe, phone CA trust steps and firewall ports. Beat uses
`BEAT_HTTPS_KEY_PATH` / `BEAT_HTTPS_CERT_PATH`, with port **5177** for
`npm run dev:https` and **4177** for `npm run preview:https`.

Use the built preview to test installation, offline caching and service-worker updates.

## Rooms across devices

Copy [.env.example](.env.example) to `.env.local` and configure a SpacetimeDB directory:

```dotenv
VITE_DIRECTORY_DRIVER=spacetime
VITE_STDB_URI=https://maincloud.spacetimedb.com
VITE_STDB_DATABASE=beat-rooms
```

Use a database you have published, or point these settings at your own server.
For cellular, guest Wi-Fi and restrictive networks, also configure
`VITE_ICE_SERVERS_URL` to return an `iceServers` JSON array. The included
[TURN worker](turn-worker/README.md) can mint short-lived Cloudflare TURN credentials.
Explicit `VITE_TURN_URLS`, `VITE_TURN_USERNAME` and `VITE_TURN_CREDENTIAL` are another option;
values supplied through Vite are shipped to the browser.

SpacetimeDB provides discovery and signaling; TURN provides relay connectivity.

<details>
<summary><strong>Build or publish the SpacetimeDB directory</strong></summary>

The TypeScript module lives in `spacetimedb/src/index.ts`. Generated browser bindings
live in `src/module_bindings/`.

```powershell
npm run stdb:build
npm run stdb:generate
```

For a local server, run `spacetime start` in one terminal, then publish from another:

```powershell
npm run stdb:publish:local
```

Set `VITE_STDB_URI=http://127.0.0.1:3000` and
`VITE_STDB_DATABASE=beat-rooms-local` in `.env.local`.

For Maincloud:

```powershell
spacetime login
npm run stdb:publish:maincloud
```

Use `VITE_STDB_URI=https://maincloud.spacetimedb.com` and
`VITE_STDB_DATABASE=beat-rooms`. Configure ICE/TURN separately as described above.
The client and module use SpacetimeDB SDK `2.17.0`; keep the CLI, client and module
versions aligned when upgrading.

</details>

## Explore the implementation

| Guide | What it covers |
| --- | --- |
| [Authoring game modules](docs/guide/game-modules.md) | Adding a TypeScript game to Beat, from simulation and rendering to host handoff. |
| [Authoring Floodgate stages](tiled/README.md) | Editing and adding stages in Tiled. |
| [Architecture](docs/architecture.md) | Execution flows, module map, state ownership and verification commands. |
| [Arena Workbench](docs/guide/workbench.md) | Match kits, experiments, draft pipeline and ability/mechanics editors. |
| [Rules and room configuration](docs/guide/room-config-guide.md) | Authoring an arena, movement, loadout and mechanics. |
| [Rule semantics](docs/guide/rules-implementation.md) | What each ruleset field does in the simulation. |
| [Arena simulation](docs/guide/arena-simulation.md) | Worker ticks and Arena Classic combat, statuses and resources. |
| [Controls](docs/guide/controls.md) | Control profiles, touch layouts and local preferences. |
| [Networking](docs/guide/networking.md) | Clock sync, input pacing, compression, prediction and recovery. |
| [Replays](docs/guide/replays.md) | Clip retention, file validation and aligned prediction ghosts. |
| [PWA and phone setup](docs/guide/pwa.md) | HTTPS, installation, offline behavior, updates and wake lock. |
| [SpacetimeDB control plane](docs/contracts/stdb-control-plane.md) | Room listings, joins, ownership and signaling. |

The [documentation map](docs/README.md) lists every document and which one owns each kind of fact.

## Build and check

```powershell
npm run lint
npm run lint:structural
npm run lint:docs
npm run test:structural
npm run build
npm test
npm run test:e2e
npm run test:pwa
```

The production PWA suite builds two releases and checks offline play, live-room update
deferral, multiple tabs and failed downloads against real service workers.

## Deploy to GitHub Pages

The [Pages workflow](.github/workflows/pages.yml) builds the static PWA on pushes to
`main`. In GitHub, select **Settings → Pages → Source → GitHub Actions**. The Vite build
uses relative asset paths and supports the project's `/beat/` deployment path.

The workflow targets the `beat-rooms` Maincloud database and configures an ICE provider.
When a release changes the room schema, publish the matching SpacetimeDB module before
deploying the Pages client. A client built for a different room row layout can show an
empty lobby even while the host simulation is running.
For your own deployment, change those build-time settings and publish the SpacetimeDB
module separately. GitHub Pages serves the app; the host browser runs the live room.

## License

[AGPL-3.0-or-later](LICENSE).
