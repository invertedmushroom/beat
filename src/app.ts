import { ARENA_CLASSIC_GAME_ID, createArenaClassicSetup, createGameClientModule, getGameDescriptor, hashGameSetup, listGameDescriptors, readMatchSetup, resolveSetupTickRate } from './games/registry';
import type { GameDescriptor, GameSetup } from './games/types';
import { createDefaultRuleset, defaultObjectiveForKind } from './engine/defaultRules';
import { promotionRoster } from './net/promotionRoster';
import { EngineClient } from './engine/EngineClient';
import { hashRuleset, rulesetFingerprint } from './engine/rulesHash';
import { validateRuleset } from './engine/rulesValidation';
import type {
  AiTraceSnapshot,
  EngineSnapshot,
  MechanicTraceSnapshot,
  NpcArchetype,
  NpcSpawn,
  PlayerInput,
  Ruleset,
  RuntimeNpcConfig,
} from './engine/protocol';
import { detectCapabilities, type InputCapabilities } from './input/capabilities';
import { InputController, type TouchControlElements } from './input/InputController';
import { PointerWorldAdapter } from './input/PointerWorldAdapter';
import { BUILTIN_PROFILE_IDS, type UiProfileId } from './input/profiles';
import { getControlProfileOptions, getProfileBehavior, type OverrideKey } from './input/profileRegistry';
import { installTapFirePointerGesture } from './input/tapFirePointerGesture';
import { HostMigrationCoordinator } from './net/hostMigration';
import { SnapshotSmoother, type SnapshotSmoothingStats } from './net/snapshotSmoothing';
import { HostSession, ClientSession, type NetDiagnostics } from './net/webrtc';
import { CanvasRenderer } from './render/CanvasRenderer';
import { LocalSnapshotInterpolator } from './render/frameInterpolation';
import { sameRoomSetup, type RoomInfo } from './rooms/directory';
import type { DirectoryRuntime } from './rooms/directoryFactory';
import {
  defaultUiPreferences,
  defaultUiPreferencesV2,
  loadUiPreferences,
  loadUiPreferencesV2,
  resolveActiveProfileId,
  saveUiPreferences,
  saveUiPreferencesV2,
  type UiPreferences,
  type UiPreferencesV2,
} from './ui/preferences';
import {
  applyWorkbenchCommand,
  applyWorkbenchFieldEdit,
  diagnosticsFromError,
  workbenchCommandFromButton,
  workbenchCommandPath,
  workbenchEditFromControl,
  workbenchFieldPath,
  type WorkbenchDiagnostic,
} from './ui/workbench/fields';
import { escapeHtml, formatMeters, aiTraceLabel, mechanicsChipHtml, mechanicsFlowHtml, rulesInspectorHtml, traceLabel } from './ui/workbench/inspector';
import { parseWorkbenchDocumentJson, stringifyRulesDocument } from './ui/workbench/jsonSync';
import { abilityEffectsHtml, matchObjectivesHtml, mechanicsChainHtml, mechanicsPresetsHtml } from './ui/workbench/sections';
import {
  createWorkbenchState,
  ensureWorkbenchSelections,
  isWorkbenchTab,
  updateWorkbenchDraft,
  type WorkbenchState,
  type WorkbenchTab,
} from './ui/workbench/state';
import { bindSettings, settingsHtml } from './ui/settingsView';
import { workbenchHtml } from './ui/workbench/view';
import {
  MATCH_KITS,
  MOVEMENT_CHASSIS,
  compileKit,
  createExperimentSelection,
  createKitSelection,
  withExperimentSelection,
  withMovementPackage,
  type KitSelection,
} from './ui/workbench/kits';
import { kitSelectionFromControl, selectLibraryGroup, syncKitControls } from './ui/workbench/kitsView';
import { applyExperiment, isExperimentAddonId, isMechanicPresetId, toggleMechanicPreset } from './ui/workbench/experiments';
import { configurationSummary } from './ui/workbench/configurationView';
import { abilityInspectorHtml } from './ui/workbench/abilityView';
import { syncMovementPackages } from './ui/workbench/movementView';
import { createId } from './utils/ids';
import { shortHash } from './utils/hash';
import { ProceduralSoundEngine } from './audio/soundEngine';
import { LiveFeedback } from './render/liveFeedback';
import { triggerHaptic } from './input/haptics';
import { ReplayFeature } from './ui/ReplayFeature';
import type { ReplayClip } from './replay/archive';
import { PwaSession, deviceSessionHtml } from './pwa';

const ROOM_STALE_MS = 5_000;
const PEER_ID_STORAGE_KEY = 'beat:peer-id:v1';
const ACTIVE_CLIENT_SESSION_KEY = 'beat:active-client-session:v1';
const ACTIVE_CLIENT_SESSION_TTL_MS = 10 * 60_000;

type Mode = 'idle' | 'solo' | 'lab' | 'host' | 'client' | 'replay';
type LaunchMode = 'host' | 'solo' | 'lab';
const sessionExitLabels: Record<Exclude<Mode, 'idle'>, string> = {
  host: 'Back to lobby', solo: 'Leave solo game', client: 'Leave room', lab: 'Back to Workbench', replay: 'Back to Replays',
};

type StoredActiveClientSession = {
  roomId: string;
  savedAt: number;
};

export class BeatApp {
  private readonly directory: DirectoryRuntime['directory'];
  private readonly peerId = loadSessionPeerId();
  private readonly handleFullscreenChange = () => this.syncFullscreenButton();
  private readonly handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      void this.refreshRoomsNow();
    } else {
      this.feedback?.reset();
      this.sound.silence();
    }
  };
  private readonly handlePageShow = () => {
    void this.refreshRoomsNow();
  };
  private readonly handleWindowFocus = () => {
    void this.refreshRoomsNow();
  };
  private readonly beforeUnloadHandler = () => {
    // Migration-capable rooms hand off on pagehide or recover via lease expiry.
    if (!this.directory.initiateHostMigration) this.hostSession?.destroy();
  };
  private readonly sound = new ProceduralSoundEngine();
  private readonly unlockGameAudio = () => {
    if (this.mode !== 'idle' && this.mode !== 'replay') this.sound.unlock();
  };
  private feedback?: LiveFeedback;
  private readonly renderer: CanvasRenderer;
  private readonly replays: ReplayFeature;
  private readonly pwa: PwaSession;
  private readonly input: InputController;
  private readonly pointerWorld: PointerWorldAdapter;
  private readonly root: HTMLElement;
  private mode: Mode = 'idle';
  private displayNameInput!: HTMLInputElement;
  private roomNameInput!: HTMLInputElement;
  private gameSelect!: HTMLSelectElement;
  private hostButton!: HTMLButtonElement;
  private soloButton!: HTMLButtonElement;
  private labButton!: HTMLButtonElement;
  private workbenchButton!: HTMLButtonElement;
  private workbenchBackButton!: HTMLButtonElement;
  private leaveButton!: HTMLButtonElement;
  private matchMenu!: HTMLDialogElement;
  private passHostingButton!: HTMLButtonElement;
  private endMatchButton!: HTMLButtonElement;
  private endMatchDialog!: HTMLDialogElement;
  private resumeMatchButton!: HTMLButtonElement;
  private exitSessionButton!: HTMLButtonElement;
  private matchMenuStatus!: HTMLElement;
  private passingHost?: HostMigrationCoordinator;
  private handoffError = '';
  private refreshRoomsButton!: HTMLButtonElement;
  private roomList!: HTMLDivElement;
  private roomSummary!: HTMLDivElement;
  private statusLine!: HTMLDivElement;
  private menuStatusLine!: HTMLDivElement;
  private hashLine!: HTMLDivElement;
  private rulesHashLine!: HTMLDivElement;
  private peerLine!: HTMLDivElement;
  private networkLine!: HTMLDivElement;
  private matchLine!: HTMLDivElement;
  private localMechanicsRoot!: HTMLDivElement;
  private traceRoot!: HTMLDivElement;
  private logRoot!: HTMLDivElement;
  private labControlsRoot!: HTMLDetailsElement;
  private labSpawnSelect!: HTMLSelectElement;
  private labSpawnButton!: HTMLButtonElement;
  private labClearActorsButton!: HTMLButtonElement;
  private labResetButton!: HTMLButtonElement;
  private labClearTraceButton!: HTMLButtonElement;
  private labPauseButton!: HTMLButtonElement;
  private menuView!: HTMLElement;
  private workbenchView!: HTMLElement;
  private workbenchTabsRoot!: HTMLElement;
  private workbenchPanelsRoot!: HTMLElement;
  private arenaView!: HTMLElement;
  private rulesJsonInput!: HTMLTextAreaElement;
  private rulesValidationLine!: HTMLDivElement;
  private rulesInspector!: HTMLDivElement;
  private workbenchDiagnosticsRoot!: HTMLDivElement;
  private resetRulesButton!: HTMLButtonElement;
  private applyRulesButton!: HTMLButtonElement;
  private copyRulesButton!: HTMLButtonElement;
  private skillButtons!: HTMLButtonElement[];
  private canvas!: HTMLCanvasElement;
  private controlProfileSelect!: HTMLSelectElement;
  private arenaHintEl!: HTMLDivElement;
  private fullscreenButtons: HTMLButtonElement[] = [];
  private engine?: EngineClient;
  private localInterpolator?: LocalSnapshotInterpolator;
  private hostSession?: HostSession;
  private clientSession?: ClientSession;
  private migrationCoordinator?: HostMigrationCoordinator;
  private localPlayerId?: string;
  private ruleset?: Ruleset;
  private matchSetup?: GameSetup;
  private unsubscribeRooms?: () => void;
  private unsubscribeInput?: () => void;
  private unsubscribeSnapshot?: () => void;
  private currentRooms: RoomInfo[] = [];
  private lastSnapshot?: EngineSnapshot;
  private snapshotSmoother?: SnapshotSmoother;
  private networkStats?: NetDiagnostics;
  private smoothingStats?: SnapshotSmoothingStats;
  private previousSlotCooldowns?: number[];
  private editableRuleset: Ruleset = createDefaultRuleset();
  private editableRulesetHash = '';
  private rulesInspectorRefreshId = 0;
  private uiPreferences: UiPreferences = defaultUiPreferences();
  private uiPreferencesV2: UiPreferencesV2 = defaultUiPreferencesV2();
  private readonly capabilities: InputCapabilities = detectCapabilities();
  private activeControlProfile: UiProfileId = 'desktop-kbm';
  private tapMoveTarget?: { x: number; y: number };
  private pendingTapFire?: { worldX: number; worldY: number };
  private penHoverWorld?: { x: number; y: number };
  private unsubscribePointerWorld?: () => void;
  private consecutiveStuckTicks = 0;
  private arenaHintTimer?: number;
  private workbenchState: WorkbenchState = createWorkbenchState(this.editableRuleset);
  private kitDraft?: { selection: KitSelection; fingerprint: string } = {
    selection: createExperimentSelection('combo-preset'),
    fingerprint: rulesetFingerprint(this.editableRuleset),
  };
  private workbenchDiagnostics: WorkbenchDiagnostic[] = [];
  private labActorIds = new Set<string>();
  private labSpawnIndex = 0;
  private labPaused = false;
  private restoringClientSession = false;

  constructor(container: HTMLElement, private readonly directoryRuntime: DirectoryRuntime) {
    this.directory = directoryRuntime.directory;
    this.root = container;
    this.root.innerHTML = shellHtml();
    this.bindDom();
    this.pwa = new PwaSession(this.root, () => this.mode === 'idle' && this.workbenchView.hidden ? undefined : 'Return to the menu before updating. Updating a host ends its room.');
    this.uiPreferences = loadUiPreferences();
    this.uiPreferencesV2 = loadUiPreferencesV2();
    // Persist v2 immediately so the v1→v2 migration sticks even if the user
    // never explicitly edits preferences again.
    saveUiPreferencesV2(this.uiPreferencesV2);
    this.renderer = new CanvasRenderer(this.canvas);
    this.input = new InputController(this.canvas, this.touchControls());
    this.replays = new ReplayFeature(this.root, (clip) => this.watchReplay(clip));
    this.pointerWorld = new PointerWorldAdapter({
      target: this.canvas,
      clientToWorld: (clientX, clientY) => this.renderer.clientToWorld(clientX, clientY),
      pickActorAtClient: (clientX, clientY) => this.renderer.pickActorAtClient(clientX, clientY),
    });
    this.canvas.addEventListener('pointermove', this.onCanvasPointerMove);
    this.canvas.addEventListener('pointerleave', this.onCanvasPointerLeave);
    this.canvas.addEventListener('pointerdown', this.onCanvasPointerDownForHover);
    this.applyUiPreferences();
  }

  start(): void {
    this.root.addEventListener('click', this.unlockGameAudio);
    window.addEventListener('keydown', this.unlockGameAudio);
    this.root.addEventListener('pointerup', this.unlockGameAudio);
    this.renderer.start();
    this.input.start();
    this.unsubscribeInput = this.input.onInput((input) => this.handleInput(input));
    this.unsubscribeRooms = this.directory.subscribeRooms((rooms) => this.renderRooms(rooms));
    bindSettings(this.menuView, this.uiPreferences, preferences => {
      this.uiPreferences = preferences;
      saveUiPreferences(preferences);
      this.applyUiPreferences();
    });
    this.gameSelect.addEventListener('change', () => this.syncGameSelection());
    this.syncGameSelection();
    this.hostButton.addEventListener('click', () => void this.launchSelectedGame('host'));
    this.soloButton.addEventListener('click', () => void this.launchSelectedGame('solo'));
    this.labButton.addEventListener('click', () => void this.launchSelectedGame('lab'));
    this.workbenchButton.addEventListener('click', () => {
      this.selectWorkbenchTab('kits');
      this.showWorkbench();
    });
    this.workbenchBackButton.addEventListener('click', () => this.showMenu());
    this.leaveButton.addEventListener('click', () => this.openMatchMenu());
    this.resumeMatchButton.addEventListener('click', () => this.matchMenu.close());
    this.exitSessionButton.addEventListener('click', () => this.leaveSessionFromMenu());
    this.passHostingButton.addEventListener('click', () => void this.leaveAndPassHosting());
    this.endMatchButton.addEventListener('click', () => {
      if (this.hostSession && !this.passingHost) this.endMatchDialog.showModal();
    });
    requireNode('#confirm-end-match').addEventListener('click', () => {
      if (this.hostSession && !this.passingHost) this.stopActiveMode();
    });
    this.matchMenu.addEventListener('cancel', event => {
      if (this.passingHost) event.preventDefault();
    });
    this.controlProfileSelect.addEventListener('change', () => this.handleControlProfileChange());
    this.controlProfileSelect.addEventListener('click', () => {
      // Confirming the current option closes the native picker without a change event.
      if (CSS.supports('selector(select:open)') && !this.controlProfileSelect.matches(':open')) {
        this.canvas.focus({ preventScroll: true });
      }
    });
    this.arenaView.addEventListener('pointerdown', this.dismissFocusedProfilePicker, true);
    this.refreshRoomsButton.addEventListener('click', () => void this.refreshRoomsNow());
    for (const button of this.fullscreenButtons) {
      button.addEventListener('click', () => void this.toggleFullscreen());
    }
    this.labSpawnButton.addEventListener('click', () => this.spawnSelectedLabActor());
    this.labClearActorsButton.addEventListener('click', () => this.clearLabActors());
    this.labResetButton.addEventListener('click', () => this.resetLabActors());
    this.labClearTraceButton.addEventListener('click', () => this.clearLabTrace());
    this.labPauseButton.addEventListener('click', () => this.toggleLabPause());
    this.resetRulesButton.addEventListener('click', () => void this.resetRules());
    this.applyRulesButton.addEventListener('click', () => void this.applyRulesJson());
    this.copyRulesButton.addEventListener('click', () => void this.copyRulesJson());
    this.rulesJsonInput.addEventListener('input', () => {
      this.kitDraft = undefined;
      this.syncWorkbenchControls();
      void this.refreshRulesInspector();
    });
    this.workbenchTabsRoot.addEventListener('click', (event) => this.handleWorkbenchTabClick(event));
    this.workbenchTabsRoot.addEventListener('keydown', (event) => this.handleWorkbenchTabKeydown(event));
    this.workbenchDiagnosticsRoot.addEventListener('click', (event) => this.handleWorkbenchDiagnosticClick(event));
    this.workbenchView.addEventListener('input', (event) => void this.handleWorkbenchInput(event));
    this.workbenchView.addEventListener('change', (event) => void this.handleWorkbenchInput(event));
    this.workbenchView.addEventListener('click', (event) => void this.handleWorkbenchCommand(event));
    document.addEventListener('fullscreenchange', this.handleFullscreenChange);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('pageshow', this.handlePageShow);
    window.addEventListener('focus', this.handleWindowFocus);
    window.addEventListener('beforeunload', this.beforeUnloadHandler);
    this.rulesJsonInput.value = stringifyRulesDocument(this.editableRuleset);
    this.syncWorkbenchControls();
    void this.refreshRulesInspector();
    this.syncFullscreenButton();
    this.showMenu();
    this.setStatus(`idle: ${this.directoryRuntime.label}`);
    this.hashLine.textContent = this.directoryRuntime.label;
    this.peerLine.textContent = `peer ${shortHash(this.peerId)}`;
    void this.refreshRoomsNow();
    this.pwa.start();
  }

  destroy(): void {
    this.pwa.destroy();
    this.stopActiveMode();
    this.unsubscribeRooms?.();
    this.unsubscribeInput?.();
    this.unsubscribePointerWorld?.();
    document.removeEventListener('fullscreenchange', this.handleFullscreenChange);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('pageshow', this.handlePageShow);
    window.removeEventListener('focus', this.handleWindowFocus);
    window.removeEventListener('beforeunload', this.beforeUnloadHandler);
    this.pointerWorld.destroy();
    this.canvas.removeEventListener('pointermove', this.onCanvasPointerMove);
    this.canvas.removeEventListener('pointerleave', this.onCanvasPointerLeave);
    this.canvas.removeEventListener('pointerdown', this.onCanvasPointerDownForHover);
    this.arenaView.removeEventListener('pointerdown', this.dismissFocusedProfilePicker, true);
    this.root.removeEventListener('click', this.unlockGameAudio);
    window.removeEventListener('keydown', this.unlockGameAudio);
    this.root.removeEventListener('pointerup', this.unlockGameAudio);
    this.sound.destroy();
    this.input.destroy();
    this.renderer.destroy();
    this.replays.destroy();
    this.directory.destroy();
  }

  private bindDom(): void {
    this.menuView = requireNode<HTMLElement>('#menu-view');
    this.workbenchView = requireNode<HTMLElement>('#workbench-view');
    this.workbenchTabsRoot = requireNode<HTMLElement>('#workbench-tabs');
    this.workbenchPanelsRoot = requireNode<HTMLElement>('#workbench-panels');
    this.arenaView = requireNode<HTMLElement>('#arena-view');
    this.displayNameInput = requireNode<HTMLInputElement>('#display-name');
    this.roomNameInput = requireNode<HTMLInputElement>('#room-name');
    this.gameSelect = requireNode<HTMLSelectElement>('#game-select');
    this.hostButton = requireNode<HTMLButtonElement>('#host-room');
    this.soloButton = requireNode<HTMLButtonElement>('#solo-room');
    this.labButton = requireNode<HTMLButtonElement>('#lab-room');
    this.workbenchButton = requireNode<HTMLButtonElement>('#open-workbench');
    this.workbenchBackButton = requireNode<HTMLButtonElement>('#workbench-back-menu');
    this.leaveButton = requireNode<HTMLButtonElement>('#leave-room');
    this.matchMenu = requireNode<HTMLDialogElement>('#match-menu');
    this.passHostingButton = requireNode<HTMLButtonElement>('#pass-hosting');
    this.endMatchButton = requireNode<HTMLButtonElement>('#end-match');
    this.endMatchDialog = requireNode<HTMLDialogElement>('#end-match-dialog');
    this.resumeMatchButton = requireNode<HTMLButtonElement>('#resume-match');
    this.exitSessionButton = requireNode<HTMLButtonElement>('#exit-session');
    this.matchMenuStatus = requireNode<HTMLElement>('#match-menu-status');
    this.refreshRoomsButton = requireNode<HTMLButtonElement>('#refresh-rooms');
    this.roomList = requireNode<HTMLDivElement>('#room-list');
    this.roomSummary = requireNode<HTMLDivElement>('#room-summary');
    this.statusLine = requireNode<HTMLDivElement>('#status-line');
    this.menuStatusLine = requireNode<HTMLDivElement>('#menu-status-line');
    this.hashLine = requireNode<HTMLDivElement>('#hash-line');
    this.rulesHashLine = requireNode<HTMLDivElement>('#rules-hash-line');
    this.peerLine = requireNode<HTMLDivElement>('#peer-line');
    this.networkLine = requireNode<HTMLDivElement>('#network-line');
    this.matchLine = requireNode<HTMLDivElement>('#match-line');
    this.localMechanicsRoot = requireNode<HTMLDivElement>('#local-mechanics');
    this.traceRoot = requireNode<HTMLDivElement>('#trace-log');
    this.logRoot = requireNode<HTMLDivElement>('#log');
    this.labControlsRoot = requireNode<HTMLDetailsElement>('#lab-controls');
    this.labSpawnSelect = requireNode<HTMLSelectElement>('#lab-spawn-select');
    this.labSpawnButton = requireNode<HTMLButtonElement>('#lab-spawn');
    this.labClearActorsButton = requireNode<HTMLButtonElement>('#lab-clear-actors');
    this.labResetButton = requireNode<HTMLButtonElement>('#lab-reset');
    this.labClearTraceButton = requireNode<HTMLButtonElement>('#lab-clear-trace');
    this.labPauseButton = requireNode<HTMLButtonElement>('#lab-pause');
    this.rulesJsonInput = requireNode<HTMLTextAreaElement>('#rules-json');
    this.rulesValidationLine = requireNode<HTMLDivElement>('#rules-validation-line');
    this.rulesInspector = requireNode<HTMLDivElement>('#rules-inspector');
    this.workbenchDiagnosticsRoot = requireNode<HTMLDivElement>('#workbench-diagnostics');
    this.fullscreenButtons = Array.from(this.root.querySelectorAll<HTMLButtonElement>('.fullscreen-toggle-button'));
    this.resetRulesButton = requireNode<HTMLButtonElement>('#reset-rules');
    this.applyRulesButton = requireNode<HTMLButtonElement>('#apply-rules');
    this.copyRulesButton = requireNode<HTMLButtonElement>('#copy-rules');
    this.skillButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.skill-slot'));
    if (this.skillButtons.length !== 4) {
      throw new Error('missing skill slots');
    }
    this.canvas = requireNode<HTMLCanvasElement>('#arena');
    this.controlProfileSelect = requireNode<HTMLSelectElement>('#control-profile-select');
    this.arenaHintEl = requireNode<HTMLDivElement>('#arena-hint');
  }

  private syncGameSelection(): void {
    const game = getGameDescriptor(this.gameSelect.value);
    const arena = game.id === ARENA_CLASSIC_GAME_ID;
    const description = requireNode<HTMLElement>('#game-description');
    description.textContent = game.description ?? '';
    description.hidden = !game.description;
    requireNode<HTMLElement>('#arena-configuration').hidden = !arena;
    for (const field of this.menuView.querySelectorAll<HTMLElement>('[data-setup-for]')) {
      field.hidden = field.dataset.setupFor !== this.gameSelect.value;
    }
    this.workbenchButton.hidden = !arena;
    this.labButton.hidden = !arena;
    this.syncConfigurationSummary();
  }

  private async launchSelectedGame(mode: LaunchMode): Promise<void> {
    if (this.mode !== 'idle' || this.pwa.applyingUpdate) return;
    try {
      const game = getGameDescriptor(this.gameSelect.value);
      const setup = game.id === ARENA_CLASSIC_GAME_ID ? this.readArenaSetup()
        : { gameId: game.id, version: game.version, config: this.readPickerConfig(game) };
      if (setup) await this.launchGame(setup, mode);
    } catch (error) {
      this.setStatus(`Could not start game: ${readError(error)}`);
    }
  }

  private readPickerConfig(game: GameDescriptor): unknown {
    if (!game.setupPicker) return game.createDefaultConfig();
    const select = this.menuView.querySelector<HTMLSelectElement>('[data-setup-for]:not([hidden]) select');
    const choice = game.setupPicker.choices.find(option => option.id === select?.value);
    if (!choice) throw new Error(`Choose a valid ${game.setupPicker.label.toLowerCase()}`);
    return choice.config;
  }

  private async launchGame(selected: GameSetup, mode: LaunchMode): Promise<void> {
    const { setup, ruleset } = readMatchSetup(selected, undefined);
    if (mode === 'lab' && !ruleset) throw new Error('Lab requires Arena Classic');
    const renderer = createGameClientModule(setup);
    this.stopActiveMode();
    const engine = new EngineClient();
    this.engine = engine;
    this.mode = mode;
    this.matchSetup = setup;
    this.ruleset = ruleset;
    const playerId = createId('player');
    this.localPlayerId = playerId;
    this.applyUiPreferences();
    this.feedback = new LiveFeedback(renderer.feedback, 0);
    this.renderer.setGameModule(renderer);
    this.installLocalInterpolator(setup);
    this.renderer.setEmptyMessage('No room active');
    this.renderer.setLocalPlayer(playerId);
    this.showArena();
    engine.onNotice(message => this.log(message));
    try {
      const [contentHash, arenaHash] = await Promise.all([
        hashGameSetup(setup), ruleset && hashRuleset(ruleset), engine.init(setup),
      ]);
      if (this.engine !== engine) return;
      this.addLocalParticipants(engine, playerId, mode, ruleset);
      const rulesetHash = arenaHash ?? contentHash;
      this.hashLine.textContent = `rules ${shortHash(rulesetHash)} · content ${shortHash(contentHash)}`;
      if (mode === 'host') {
        await this.hostRoom(setup, engine, playerId, rulesetHash, contentHash);
      } else {
        const status = mode === 'lab' ? 'lab: test bench' : 'solo: browser worker authority';
        this.unsubscribeSnapshot = engine.onSnapshot(snapshot => this.consumeSnapshot(snapshot, status));
        this.setStatus(status);
      }
    } catch (error) {
      if (this.engine !== engine) return;
      this.stopActiveMode();
      throw error;
    }
  }

  private addLocalParticipants(engine: EngineClient, playerId: string, mode: LaunchMode, ruleset?: Ruleset): void {
    engine.addPlayer({
      playerId, peerId: mode === 'host' ? this.peerId : undefined,
      displayName: this.displayName(), hue: 150, local: true,
      team: ruleset?.match.teams[0]?.id ?? 'players',
      spawnPoint: mode === 'lab' ? { x: -10, y: -7 } : undefined,
    });
    if (!ruleset) return;
    if (mode === 'lab') {
      this.spawnNpcSpawns(ruleset.npcs.labSpawns, 'lab');
      this.syncLabControls();
    } else {
      this.spawnNpcSpawns(ruleset.npcs.sessionSpawns, 'session');
    }
  }

  private async hostRoom(setup: GameSetup, engine: EngineClient, hostPlayerId: string, rulesetHash: string, contentHash: string): Promise<void> {
    const game = getGameDescriptor(setup.gameId, setup.version);
    const rules = this.ruleset;
    const room: RoomInfo = {
      roomId: createId('room'),
      hostPeerId: this.peerId,
      name: this.roomNameInput.value.trim() || `${this.displayName()}'s room`,
      gameId: setup.gameId,
      gameVersion: setup.version,
      rulesetId: rules?.id ?? game.id,
      rulesetName: rules?.name ?? game.name,
      rulesetHash, contentHash,
      mapBundleId: rules?.mapBundleId ?? game.id,
      playerCount: 1,
      maxPlayers: game.resolveMaxPlayers?.(setup.config) ?? game.maxPlayers,
      transport: 'webrtc', status: 'open',
      createdAt: Date.now(), lastHeartbeat: Date.now(),
    };
    const host = new HostSession({
      directory: this.directory, engine, room, setup,
      hostPeerId: this.peerId, hostPlayerId, fencingToken: 1,
      getCurrentTick: () => this.lastSnapshot?.tick ?? 0,
    });
    this.hostSession = host;
    this.syncMatchMenu();
    this.unsubscribeSnapshot = engine.onSnapshot(snapshot => {
      this.consumeSnapshot(snapshot, `hosting: ${room.name}`);
      host.broadcastSnapshot(snapshot);
    });
    host.onLog(message => this.log(message));
    host.onStats(stats => {
      this.syncMatchMenu();
      this.networkStats = stats;
      this.updateNetworkLine();
    });
    await host.start();
    if (this.hostSession !== host) return;
    this.startMigrationCoordinator(room, true);
    this.syncMatchMenu();
    this.setStatus(`hosting: ${room.name}`);
    this.log(`room open: ${room.roomId}`);
  }

  private async joinRoom(room: RoomInfo, options: { allowReservedSlot?: boolean } = {}): Promise<void> {
    const rooms = await this.refreshRoomsNow();
    if (this.pwa.applyingUpdate) return;
    const liveRoom = rooms.find((candidate) => candidate.roomId === room.roomId);
    const stale = roomIsStale(liveRoom);
    const reservedSlot = Boolean(options.allowReservedSlot);
    const unavailable =
      !liveRoom ||
      liveRoom.status === 'closed' ||
      stale ||
      (!reservedSlot && !roomHasOpenSlot(liveRoom));
    if (unavailable) {
      this.log(`join blocked: ${room.name} is unavailable${stale ? ' (stale)' : ''}`);
      this.setStatus(`room unavailable: ${room.name}`);
      return;
    }
    if (!sameRoomSetup(room, liveRoom)) {
      this.setStatus('The match setup changed. Choose the room again to join.');
      return;
    }
    room = liveRoom;
    this.stopActiveMode();
    this.mode = 'client';
    this.storeActiveClientSession(room.roomId);
    this.localPlayerId = undefined;
    this.renderer.setGameModule(undefined);
    this.renderer.setEmptyMessage(`Joining ${room.name}...`);
    this.showArena();
    const client = new ClientSession({
      directory: this.directory,
      peerId: this.peerId,
      displayName: this.displayName(),
    });
    this.clientSession = client;
    this.clientSession.onLog((message) => this.log(message));
    this.clientSession.onDisconnect(reason => {
      this.log(reason ?? 'host disconnected');
      this.stopActiveMode();
      if (reason) this.setStatus(reason);
    });
    this.clientSession.onWelcome((playerId, joinedRoom, ruleset, setup) => {
      this.matchSetup = setup;
      const clientGame = createGameClientModule(setup);
      this.localPlayerId = playerId;
      this.ruleset = ruleset;
      const tickRate = resolveSetupTickRate(setup);
      this.input.start(tickRate);
      this.applyUiPreferences();
      this.localInterpolator = undefined;
      this.snapshotSmoother?.destroy();
      this.snapshotSmoother = new SnapshotSmoother(tickRate, playerId, clientGame);
      this.renderer.setSnapshotProvider(() => {
        const renderSnapshot = this.snapshotSmoother?.render(performance.now(), this.clientSession?.pendingInputs() ?? []);
        this.smoothingStats = this.snapshotSmoother?.stats();
        if (renderSnapshot) {
          window.__BEAT_RENDER_SNAPSHOT__ = renderSnapshot;
        }
        return renderSnapshot;
      }, () => this.snapshotSmoother?.remoteRenderTick(), () => this.snapshotSmoother?.visualTick());
      this.feedback = new LiveFeedback(clientGame.feedback);
      this.renderer.setGameModule(clientGame);
      this.renderer.setEmptyMessage('No room active');
      this.renderer.setLocalPlayer(playerId);
      this.hashLine.textContent = `rules ${shortHash(joinedRoom.rulesetHash)} · content ${shortHash(joinedRoom.contentHash)}`;
      this.setStatus(`joined: ${joinedRoom.name}`);
    });
    this.clientSession.onStats((stats) => {
      this.networkStats = stats;
      this.smoothingStats = this.snapshotSmoother?.stats();
      this.updateNetworkLine();
    });
    this.clientSession.onSnapshot((snapshot) => {
      this.consumeSnapshot(snapshot, `joined: ${room.name}`);
    });
    try {
      await client.connect(room);
      if (this.clientSession !== client) return;
      this.startMigrationCoordinator(room, false);
      this.setStatus(`joining: ${room.name}`);
    } catch (error: unknown) {
      if (this.clientSession !== client) return;
      this.log(`join failed: ${readError(error)}`);
      this.stopActiveMode();
    }
  }

  private handleInput(input: PlayerInput): void {
    if (!this.localPlayerId || this.matchMenu.open) {
      return;
    }
    const adjusted = this.applyProfileOverrides(input);
    if (this.mode === 'host' || this.mode === 'solo' || this.mode === 'lab') {
      this.engine?.submitInput(this.localPlayerId, adjusted);
      return;
    }
    if (this.mode === 'client') {
      this.clientSession?.submitInput(adjusted);
    }
  }

  /**
   * Runs the override pipeline declared by the active profile in
   * {@link getProfileBehavior}. Override order matches the array order in
   * the registry; current behaviour is movement-first then aim/fire so a
   * profile composing both (e.g. `tank-single-tap`) lets steering and
   * one-shot fire coexist without re-stomping each other's fields.
   *
   * Profiles with no overrides return the input unchanged. The per-override
   * state (tap target, pending fire, stuck-tick counter) is still owned by
   * `App`; this method is just the dispatcher.
   */
  private applyProfileOverrides(input: PlayerInput): PlayerInput {
    const behavior = getProfileBehavior(this.activeControlProfile);
    if (behavior.overrides.length === 0) {
      // Keep stuck-tick counter quiet when no profile owns it.
      this.consecutiveStuckTicks = 0;
      return input;
    }
    let current = input;
    for (const key of behavior.overrides) {
      current = this.runOverride(key, current);
    }
    return current;
  }

  private runOverride(key: OverrideKey, input: PlayerInput): PlayerInput {
    switch (key) {
      case 'single-stick-tank':
        return this.applySingleStickTankOverride(input);
      case 'tap-move':
        return this.applyTapMoveOverride(input);
      case 'tap-fire':
        return this.applyTapFireOverride(input);
    }
  }

  /**
   * Computes single-stick auto-steering: forward half of the stick drives
   * forward and steers towards the stick vector; reverse half drives backward
   * and steers the rear towards the stick. Caller is responsible for ensuring
   * the active profile actually wants this override (registry decides).
   */
  private applySingleStickTankOverride(input: PlayerInput): PlayerInput {
    const renderSnapshot = window.__BEAT_RENDER_SNAPSHOT__;
    const player = renderSnapshot?.players.find((p) => p.playerId === this.localPlayerId)
                   ?? this.lastSnapshot?.players.find((p) => p.playerId === this.localPlayerId);
    if (!player) {
      return input;
    }

    const stick = this.input.getTouchMove();
    const stickDist = Math.hypot(stick.x, stick.y);
    if (stickDist < 0.05) {
      return input;
    }

    const tankAngle = Math.atan2(player.facingDy, player.facingDx);
    const stickAngle = Math.atan2(stick.y, stick.x);

    let diff = stickAngle - tankAngle;
    while (diff < -Math.PI) diff += 2 * Math.PI;
    while (diff > Math.PI) diff -= 2 * Math.PI;

    const rules = this.ruleset;
    const turnSpeedDegrees = rules?.player.movement.turnSpeedDegrees ?? 180;
    const tickRate = this.matchSetup ? resolveSetupTickRate(this.matchSetup) : 30;
    const turnRadians = (turnSpeedDegrees * Math.PI) / 180 / tickRate;

    let moveX: number;
    let moveY: number;

    if (Math.abs(diff) <= Math.PI / 2) {
      // Forward half: steering rotates towards stick, throttle drives forward (negative Y)
      moveX = Math.min(1, Math.max(-1, diff / turnRadians));
      moveY = -stickDist;
    } else {
      // Reverse half: steering rotates rear towards stick, throttle drives backward (positive Y)
      let rearDiff = diff - Math.PI;
      while (rearDiff < -Math.PI) rearDiff += 2 * Math.PI;
      while (rearDiff > Math.PI) rearDiff -= 2 * Math.PI;

      moveX = Math.min(1, Math.max(-1, rearDiff / turnRadians));
      moveY = stickDist;
    }

    return { ...input, moveX, moveY };
  }

  /**
   * Overrides movement towards a stored world tap target. Caller (the override
   * dispatcher) only invokes this when the registry routes the active profile
   * to `'tap-move'`; this method assumes that and only checks for the target.
   */
  private applyTapMoveOverride(input: PlayerInput): PlayerInput {
    if (!this.tapMoveTarget) {
      this.consecutiveStuckTicks = 0;
      return input;
    }
    const renderSnapshot = window.__BEAT_RENDER_SNAPSHOT__;
    const player = renderSnapshot?.players.find((p) => p.playerId === this.localPlayerId)
                   ?? this.lastSnapshot?.players.find((p) => p.playerId === this.localPlayerId);
    if (!player) {
      return input;
    }
    const dx = this.tapMoveTarget.x - player.x;
    const dy = this.tapMoveTarget.y - player.y;
    const ARRIVAL_RADIUS = 0.4;

    const rules = this.ruleset;
    const movementMode = this.activeControlModes()?.movement;
    if (movementMode === 'platform' && Math.abs(dx) <= ARRIVAL_RADIUS && dy < -0.3) {
      this.tapMoveTarget = undefined;
      this.consecutiveStuckTicks = 0;
      return { ...input, moveX: 0, moveY: -1 };
    }

    const dist = Math.hypot(dx, dy);
    if (dist <= ARRIVAL_RADIUS) {
      this.tapMoveTarget = undefined;
      this.consecutiveStuckTicks = 0;
      return { ...input, moveX: 0, moveY: 0 };
    }
    if (movementMode === 'platform') {
      const isStuckThisFrame = Math.abs(player.vx) < 0.15;
      if (isStuckThisFrame && Math.abs(dx) > ARRIVAL_RADIUS) {
        this.consecutiveStuckTicks += 1;
      } else {
        this.consecutiveStuckTicks = 0;
      }

      const isStuck = this.consecutiveStuckTicks > 8;
      const isClose = Math.abs(dx) < 1.5;
      const shouldJump = (dy < -0.8 && isClose) || isStuck;
      const moveX = Math.abs(dx) > ARRIVAL_RADIUS ? Math.sign(dx) : 0;
      const moveY = shouldJump ? -1 : 0;
      return { ...input, moveX, moveY };
    } else if (movementMode === 'tank') {
      const targetAngle = Math.atan2(dy, dx);
      const currentAngle = Math.atan2(player.facingDy, player.facingDx);
      let diff = targetAngle - currentAngle;
      while (diff < -Math.PI) diff += 2 * Math.PI;
      while (diff > Math.PI) diff -= 2 * Math.PI;

      const turnSpeedDegrees = rules?.player.movement.turnSpeedDegrees ?? 180;
      const tickRate = rules?.tickRate ?? 30;
      const turnRadians = (turnSpeedDegrees * Math.PI) / 180 / tickRate;

      const moveX = Math.min(1, Math.max(-1, diff / turnRadians));
      const moveY = Math.abs(diff) > Math.PI / 3 ? 0 : -1;
      return { ...input, moveX, moveY };
    }

    return { ...input, moveX: dx / dist, moveY: dy / dist };
  }

  /**
   * Consumes a pending tap-fire intent: overrides aim toward the tap point
   * and queues a one-shot slot-0 cast (press+cast+release). Movement is left
   * untouched so composing with `single-stick-tank` (under
   * `tank-single-tap`) doesn't stomp steering. Caller's profile is already
   * known to want this override.
   */
  private applyTapFireOverride(input: PlayerInput): PlayerInput {
    if (!this.pendingTapFire) {
      return input;
    }
    const tap = this.pendingTapFire;
    this.pendingTapFire = undefined;
    const renderSnapshot = window.__BEAT_RENDER_SNAPSHOT__;
    const player = renderSnapshot?.players.find((p) => p.playerId === this.localPlayerId)
                   ?? this.lastSnapshot?.players.find((p) => p.playerId === this.localPlayerId);
    if (!player) {
      return input;
    }
    const dx = tap.worldX - player.x;
    const dy = tap.worldY - player.y;
    const dist = Math.hypot(dx, dy);
    const aimDx = dist > 0.001 ? dx / dist : input.aimDx;
    const aimDy = dist > 0.001 ? dy / dist : input.aimDy;

    // Set the aim in InputController so it persists!
    if (dist > 0.001) {
      this.input.setLastExplicitAim({ x: aimDx, y: aimDy });
    }

    return {
      ...input,
      aimDx,
      aimDy,
      castSlots: [...input.castSlots, 0],
      slotPresses: [...input.slotPresses, 0],
      slotReleases: [...input.slotReleases, 0],
    };
  }

  private getLocalPlayerAimOrigin(): { x: number; y: number } | undefined {
    const player = window.__BEAT_RENDER_SNAPSHOT__?.players.find((p) => p.playerId === this.localPlayerId)
                   ?? this.lastSnapshot?.players.find((p) => p.playerId === this.localPlayerId);
    if (!player) {
      return undefined;
    }
    return { x: player.x, y: player.y };
  }

  private startMigrationCoordinator(room: RoomInfo, isHost: boolean): void {
    this.migrationCoordinator?.dispose();
    this.migrationCoordinator = new HostMigrationCoordinator({
      directory: this.directory,
      roomId: room.roomId,
      localPeerId: this.peerId,
      isHost,
      initialEpoch: room.epoch ?? 1,
      initialFencingToken: room.fencingToken ?? 1,
      callbacks: {
        getCurrentTick: () => this.lastSnapshot?.tick ?? this.clientSession?.latestTick() ?? 0,
        getTelemetry: () => ({
          highestAckedTick: this.snapshotSmoother?.latestAuthoritative()?.tick ?? 0,
          meanRttMs: this.clientSession?.currentRttMs() ?? 0,
          isMobile: this.capabilities.anyCoarsePointer,
          batteryLevelPct: 100,
          workerActive: this.snapshotSmoother?.latestAuthoritative()?.players.some((player) => player.playerId === this.localPlayerId) ?? false,
        }),
        onFencingToken: (token) => {
          this.clientSession?.setMinFencingToken(token);
        },
        onFreeze: (freezeTick) => {
          this.setStatus(`migrating host (tick ${freezeTick})...`);
        },
        onPromotedToHost: (migratedRoom) => this.promoteClientToHost(migratedRoom).catch((error: unknown) => this.log(`host promotion failed: ${readError(error)}`)),
        onFollowNewHost: (migratedRoom) => this.followNewHost(migratedRoom),
        onDemoted: (migratedRoom) => this.demoteHostToClient(migratedRoom),
        onDepartureExpired: () => {
          this.stopActiveMode();
          this.setStatus('The room closed before another player took over.');
        },
        onLog: (message) => this.log(message),
      },
    });
    this.migrationCoordinator.start();
  }

  private async promoteClientToHost(room: RoomInfo): Promise<void> {
    const snap = this.snapshotSmoother?.latestAuthoritative();
    const localPlayerId = this.localPlayerId;
    const setup = this.matchSetup;
    if (!snap || !setup || !localPlayerId || this.mode !== 'client') {
      return;
    }
    const { snapshot, restoredPeerPlayers, restoredPlayerSequences } = promotionRoster(snap, this.peerId, localPlayerId, room.departedHostPeerId);
    this.clientSession?.destroy();
    this.clientSession = undefined;
    this.snapshotSmoother?.destroy();
    this.snapshotSmoother = undefined;
    this.installLocalInterpolator(setup);
    this.clearActiveClientSession();
    this.mode = 'host';
    this.syncMatchMenu();
    this.engine?.destroy();
    const engine = new EngineClient();
    this.engine = engine;
    engine.onNotice((message) => this.log(message));
    await engine.restoreCheckpoint(
      { version: 1, tick: snapshot.tick, setup, snapshot },
      localPlayerId,
    );
    if (this.engine !== engine) return;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = this.engine.onSnapshot((snapshot) => {
      this.consumeSnapshot(snapshot, `hosting: ${room.name}`);
      this.hostSession?.broadcastSnapshot(snapshot);
    });
    this.hostSession = new HostSession({
      directory: this.directory,
      engine: this.engine,
      room: { ...room, hostPeerId: this.peerId },
      setup,
      hostPeerId: this.peerId,
      hostPlayerId: localPlayerId,
      fencingToken: room.fencingToken ?? 1,
      getCurrentTick: () => this.lastSnapshot?.tick ?? 0,
      restoredPeerPlayers,
      restoredPlayerSequences,
    });
    this.hostSession.onLog((message) => this.log(message));
    this.syncMatchMenu();
    this.hostSession.onStats((stats) => {
      this.syncMatchMenu();
      this.networkStats = stats;
      this.updateNetworkLine();
    });
    await this.hostSession.start();
    if (this.engine === engine) {
      this.setStatus(`hosting (migrated): ${room.name}`);
      this.showArenaHint('You are now hosting');
    }
  }

  private demoteHostToClient(room: RoomInfo): void {
    if (this.mode !== 'host') return;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = undefined;
    this.hostSession?.destroy({ closeRoom: false });
    this.hostSession = undefined;
    this.engine?.destroy();
    this.engine = undefined;
    this.syncMatchMenu();
    this.setStatus(`host demoted: ${room.name}`);
  }

  private async followNewHost(room: RoomInfo): Promise<void> {
    const name = this.lastSnapshot?.players.find(player => player.peerId === room.hostPeerId)?.displayName;
    const notice = name ? `${name} is now hosting` : 'Another player is now hosting';
    if (this.mode === 'host' && room.departedHostPeerId === this.peerId) {
      this.stopActiveMode();
      this.setStatus(notice);
      return;
    }
    try {
      if (this.clientSession) await this.clientSession.retargetHost(room);
      else if (this.mode === 'host') await this.joinRoom(room, { allowReservedSlot: true });
      if (this.mode === 'client') this.showArenaHint(notice);
    } catch (error: unknown) {
      this.log(`host reconnect failed: ${readError(error)}`);
    }
  }

  private openMatchMenu(): void {
    if (this.mode === 'idle' || this.matchMenu.open) return;
    this.tapMoveTarget = undefined;
    this.pendingTapFire = undefined;
    this.input.reset();
    this.handoffError = '';
    this.matchMenu.showModal();
    this.syncMatchMenu();
  }

  private syncMatchMenu(): void {
    if (!this.matchMenu.open || this.mode === 'idle') return;
    this.exitSessionButton.textContent = sessionExitLabels[this.mode];
    this.exitSessionButton.hidden = this.mode === 'host' || !!this.passingHost;
    this.resumeMatchButton.textContent = this.mode === 'replay' ? 'Return to replay' : 'Resume match';
    this.resumeMatchButton.disabled = !!this.passingHost;
    this.endMatchButton.hidden = !this.hostSession;
    this.endMatchButton.disabled = !!this.passingHost;
    this.syncHandoffAction();
  }

  private syncHandoffAction(): void {
    const available = this.migrationCoordinator?.canPassHosting() ?? false;
    this.passHostingButton.hidden = !(this.hostSession && available) && !this.passingHost;
    this.passHostingButton.disabled = !!this.passingHost || !this.hostSession;
    const unavailable = this.directory.initiateHostMigration ? 'No other player is ready to host.' : 'This directory cannot transfer hosting.';
    const status = this.passingHost ? 'Waiting for a new host…' : this.handoffError || (this.hostSession && !available ? unavailable : '');
    if (this.matchMenuStatus.textContent !== status) this.matchMenuStatus.textContent = status;
  }

  private leaveSessionFromMenu(): void {
    if (this.mode === 'host' || this.passingHost) return;
    const mode = this.mode;
    this.stopActiveMode();
    if (mode === 'lab') this.showWorkbench();
    if (mode === 'replay') this.menuView.querySelector<HTMLButtonElement>('#watch-replay')?.focus();
  }

  private async leaveAndPassHosting(): Promise<void> {
    const coordinator = this.migrationCoordinator;
    if (!this.hostSession || !coordinator || this.passingHost) return;
    this.passingHost = coordinator;
    this.syncMatchMenu();
    const accepted = await coordinator.triggerVoluntaryHandoff('leave');
    if (this.passingHost !== coordinator || accepted) return;
    this.passingHost = undefined;
    this.handoffError = 'Hosting could not be passed. Check for an available player and try again.';
    this.syncMatchMenu();
  }

  private stopActiveMode(): void {
    this.feedback = undefined;
    this.sound.silence();
    this.endMatchDialog.close();
    this.matchMenu.close();
    this.matchMenuStatus.textContent = '';
    this.passingHost = undefined;
    const wasReplay = this.mode === 'replay';
    this.replays.endSession();
    this.input.reset(Boolean(this.localPlayerId));
    this.tapMoveTarget = undefined;
    this.pendingTapFire = undefined;
    this.penHoverWorld = undefined;
    this.renderer.setAimGhost(undefined);
    this.hideArenaHint();
    this.migrationCoordinator?.dispose();
    this.migrationCoordinator = undefined;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = undefined;
    this.hostSession?.destroy();
    this.hostSession = undefined;
    this.clientSession?.destroy();
    this.clientSession = undefined;
    this.engine?.destroy();
    this.engine = undefined;
    this.localPlayerId = undefined;
    this.ruleset = undefined;
    this.matchSetup = undefined;
    this.lastSnapshot = undefined;
    this.localInterpolator = undefined;
    this.snapshotSmoother?.destroy();
    this.snapshotSmoother = undefined;
    this.networkStats = undefined;
    this.smoothingStats = undefined;
    this.previousSlotCooldowns = undefined;
    this.resetLabState();
    window.__BEAT_SNAPSHOT__ = undefined;
    window.__BEAT_RENDER_SNAPSHOT__ = undefined;
    window.__BEAT_NET_STATS__ = undefined;
    window.__BEAT_TRACE__ = undefined;
    window.__BEAT_AI_TRACE__ = undefined;
    this.renderer.setSnapshotProvider(undefined);
    this.renderer.setGameModule(undefined);
    this.renderer.setEmptyMessage('No room active');
    this.renderer.setLocalPlayer(undefined);
    this.input.setAimOrigin(undefined);
    this.updateSkillBar(undefined);
    this.updateLocalMechanics(undefined);
    this.updateMatchHud(undefined);
    this.updateNetworkLine();
    this.renderTrace([], []);
    this.mode = 'idle';
    this.arenaView.classList.remove('is-replay');
    if (wasReplay) this.input.start();
    this.setRulesLocked(false);
    this.applyUiPreferences();
    this.clearActiveClientSession();
    this.showMenu();
    this.setStatus(`idle: ${this.directoryRuntime.label}`);
  }

  private async refreshRoomsNow(): Promise<RoomInfo[]> {
    try {
      if (typeof this.directory.refreshRooms === 'function') {
        await Promise.resolve(this.directory.refreshRooms());
      }
    } catch (error) {
      this.log(`room refresh failed: ${readError(error)}`);
    }
    const rooms = this.directory.listRooms();
    this.renderRooms(rooms);
    return rooms;
  }

  private async restoreActiveClientSession(rooms: RoomInfo[]): Promise<void> {
    if (this.mode !== 'idle' || this.restoringClientSession) {
      return;
    }
    const stored = readActiveClientSession();
    if (!stored) {
      return;
    }
    const room = rooms.find((candidate) => candidate.roomId === stored.roomId);
    if (!room) {
      return;
    }
    this.restoringClientSession = true;
    try {
      this.log(`restoring room: ${room.name}`);
      await this.joinRoom(room, { allowReservedSlot: true });
    } finally {
      this.restoringClientSession = false;
    }
  }

  private storeActiveClientSession(roomId: string): void {
    writeActiveClientSession({ roomId, savedAt: Date.now() });
  }

  private clearActiveClientSession(): void {
    removeActiveClientSession();
  }

  private renderRooms(rooms: RoomInfo[]): void {
    this.currentRooms = rooms;
    void this.restoreActiveClientSession(rooms);
    this.roomSummary.innerHTML = '';
    const openRooms = rooms.filter(roomHasOpenSlot);
    const fullRooms = rooms.filter((room) => !roomHasOpenSlot(room));
    const activeCount = openRooms.length + fullRooms.length;
    this.roomSummary.textContent = activeCount > 0 ? `Active rooms: ${activeCount} · available ${openRooms.length} · full ${fullRooms.length}` : 'Active rooms: 0';
    this.roomList.innerHTML = '';
    if (rooms.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'room-empty';
      empty.textContent = 'No hosted rooms visible on this origin.';
      this.roomList.append(empty);
      return;
    }
    const sortedRooms = [...openRooms, ...fullRooms];
    const games = listGameDescriptors();
    for (const room of sortedRooms) {
      this.renderRoomRow(room, games.find(game => game.id === room.gameId)?.name ?? room.gameId);
    }
  }

  private renderRoomRow(room: RoomInfo, gameName: string): void {
    const row = document.createElement('button');
    const stale = roomIsStale(room);
    const joinable = roomHasOpenSlot(room) && !stale;
    row.className = 'room-row';
    row.classList.toggle('room-row--full', !joinable);
    row.classList.toggle('room-row--stale', stale);
    row.type = 'button';
    row.disabled = !joinable;
    row.innerHTML = `
      <span class="room-row__name">${escapeHtml(room.name)}</span>
      <span class="room-row__meta">${room.playerCount}/${room.maxPlayers}${stale ? ' · stale' : joinable ? '' : ' · full'} · ${escapeHtml(gameName)} v${room.gameVersion}</span>
      <span class="room-row__meta room-row__meta--sub">${escapeHtml(roomSetupSummary(room))}</span>
    `;
    if (joinable) {
      row.addEventListener('click', () => {
        this.sound.unlock();
        void this.joinRoom(room);
      });
    }
    this.roomList.append(row);
  }

  private displayName(): string {
    return this.displayNameInput.value.trim() || 'Player';
  }

  private setStatus(status: string): void {
    if (this.mode === 'idle') {
      this.statusLine.textContent = status;
      this.menuStatusLine.textContent = status;
      return;
    }
    const players = this.lastSnapshot?.players.filter((player) => player.role === 'player').length ?? 0;
    const entities = this.lastSnapshot?.players.length ?? 0;
    const text = `${status} · players ${players} · entities ${entities}`;
    this.statusLine.textContent = text;
    this.menuStatusLine.textContent = text;
  }

  private updateNetworkLine(): void {
    const stats = this.networkStats;
    const smoothing = this.smoothingStats;
    if (!stats) {
      this.networkLine.textContent = this.mode === 'client' || this.mode === 'host' ? 'net waiting' : 'net idle';
      window.__BEAT_NET_STATS__ = undefined;
      return;
    }
    window.__BEAT_NET_STATS__ = {
      ...stats,
      predictionErrorEwma: smoothing?.predictionErrorEwma,
      predictionErrorMax: smoothing?.predictionErrorMax,
      remoteExtrapolationSeconds: smoothing?.remoteExtrapolationSeconds,
      remoteExtrapolationEvents: smoothing?.remoteExtrapolationEvents,
    };
    const relay = stats.candidateType === 'unknown' ? 'ice unknown' : stats.relay ? 'TURN relay' : `${stats.candidateType} direct`;
    const rtt = stats.rttMs === undefined ? 'rtt --' : `rtt ${Math.round(stats.rttMs)}ms`;
    const rate = `${Math.round(stats.bytesPerSecond / 1024)}KB/s`;
    const snapshot = `${Math.round(stats.lastSnapshotBytes / 1024)}KB snap`;
    const backlog = `${Math.round(stats.backlogBytes / 1024)}KB queued`;
    const drops = stats.role === 'host' ? `drop ${stats.droppedSnapshots} coal ${stats.coalescedSnapshots}` : `pending ${stats.pendingInputs ?? 0}`;
    const prediction = smoothing ? `pred ${formatMeters(smoothing.predictionErrorEwma)}/${formatMeters(smoothing.predictionErrorMax)}` : 'pred --';
    const extrapolation = smoothing ? `extrap ${smoothing.remoteExtrapolationEvents}/${smoothing.remoteExtrapolationSeconds.toFixed(2)}s` : 'extrap --';
    this.networkLine.textContent = `net ${stats.role} · ${relay} · ${rtt} · ${rate} · ${snapshot} · ${backlog} · ${drops} · ${prediction} · ${extrapolation}`;
  }

  private log(message: string): void {
    const line = document.createElement('div');
    line.className = 'log-line';
    line.textContent = `${new Date().toLocaleTimeString()} ${message}`;
    this.logRoot.prepend(line);
    while (this.logRoot.children.length > 12) {
      this.logRoot.lastElementChild?.remove();
    }
  }

  private currentRuleset(): Ruleset {
    const parsed = parseWorkbenchDocumentJson(this.rulesJsonInput.value);
    this.editableRuleset = parsed.ruleset;
    this.rulesJsonInput.value = stringifyRulesDocument(this.editableRuleset);
    if (parsed.editor) {
      this.workbenchState = createWorkbenchState(this.editableRuleset, parsed.editor);
    } else {
      updateWorkbenchDraft(this.workbenchState, this.editableRuleset);
    }
    void this.refreshRulesInspector();
    return this.editableRuleset;
  }

  private handleWorkbenchTabClick(event: Event): void {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-workbench-tab]');
    if (!button) {
      return;
    }
    if (button.dataset.workbenchTab && isWorkbenchTab(button.dataset.workbenchTab)) {
      this.selectWorkbenchTab(button.dataset.workbenchTab);
    }
  }

  private selectWorkbenchTab(tab: WorkbenchTab): void {
    this.workbenchState.selectedTab = tab;
    this.syncWorkbenchControls();
    this.workbenchView.scrollTop = 0;
  }

  private handleWorkbenchTabKeydown(event: KeyboardEvent): void {
    const tabs = Array.from(this.workbenchTabsRoot.querySelectorAll<HTMLButtonElement>('[data-workbench-tab]'));
    const current = tabs.findIndex((tab) => tab === document.activeElement);
    if (current < 0) {
      return;
    }
    let nextIndex: number;
    if (event.key === 'ArrowRight') {
      nextIndex = (current + 1) % tabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (current - 1 + tabs.length) % tabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1;
    } else if (event.key === 'Enter' || event.key === ' ') {
      const tab = tabs[current]?.dataset.workbenchTab;
      if (tab && isWorkbenchTab(tab)) {
        event.preventDefault();
        this.selectWorkbenchTab(tab);
      }
      return;
    } else {
      return;
    }
    event.preventDefault();
    const tab = tabs[nextIndex];
    const tabId = tab?.dataset.workbenchTab;
    if (tab && tabId && isWorkbenchTab(tabId)) {
      tab.focus();
      this.selectWorkbenchTab(tabId);
    }
  }

  private handleWorkbenchDiagnosticClick(event: Event): void {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-diagnostic-path]');
    const path = button?.dataset.diagnosticPath;
    if (!path) {
      return;
    }
    const control = this.findWorkbenchControlForPath(path);
    if (control) {
      const panel = control.closest<HTMLElement>('[data-workbench-panel]');
      const tab = panel?.dataset.workbenchPanel;
      if (tab && isWorkbenchTab(tab)) {
        this.selectWorkbenchTab(tab);
      }
      requestAnimationFrame(() => control.focus());
    }
  }

  private async handleWorkbenchInput(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement)) {
      return;
    }
    if (target.id === 'rules-json') {
      return;
    }
    if (target.hasAttribute('data-movement-package')) {
      if (event.type === 'change') await this.changeMovementPackage(target.value);
      return;
    }
    if (target.dataset.mechanicPreset && target instanceof HTMLInputElement) {
      if (event.type !== 'change') return;
      await this.handleMechanicPresetToggle(target.dataset.mechanicPreset, target.checked);
      return;
    }
    if (target.matches('[data-kit-slot], [data-kit-mutator], [data-kit-bouncy]')) {
      if (event.type !== 'change' || !this.kitDraft || target instanceof HTMLTextAreaElement) return;
      const selection = kitSelectionFromControl(this.kitDraft.selection, target);
      if (selection) await this.applyKitSelection(selection);
      return;
    }
    if (target.dataset.abilitySelect === 'true') {
      this.workbenchState.selectedAbilityId = target.value;
      this.syncWorkbenchControls();
      return;
    }
    if (target.dataset.triggerSelect === 'true') {
      this.workbenchState.selectedTriggerId = target.value;
      this.syncWorkbenchControls();
      return;
    }
    if (target.dataset.npcSelect === 'true') {
      this.workbenchState.selectedNpcId = target.value;
      this.syncWorkbenchControls();
      return;
    }
    if (target.dataset.teamSelect === 'true') {
      this.workbenchState.selectedTeamId = target.value;
      this.syncWorkbenchControls();
      return;
    }
    if (target.dataset.objectiveSelect === 'true') {
      this.workbenchState.selectedObjectiveId = target.value;
      this.syncWorkbenchControls();
      return;
    }
    if (target.dataset.objectiveKind === 'true') {
      const nextKind = target.value as 'relicPush' | 'deathmatch' | 'kingZone';
      const current = this.editableRuleset.objectives[0];
      if (!current || current.kind === nextKind) {
        return;
      }
      const next = structuredClone(this.editableRuleset) as Ruleset;
      next.objectives = [defaultObjectiveForKind(nextKind, current.id, next)];
      this.workbenchState.selectedObjectiveId = next.objectives[0].id;
      this.workbenchState.selectedScoreZoneId = '';
      await this.commitWorkbenchRules(next, 'objectives');
      return;
    }
    if (target.dataset.scoreZoneSelect === 'true') {
      this.workbenchState.selectedScoreZoneId = target.value;
      this.syncWorkbenchControls();
      return;
    }

    const next = structuredClone(this.editableRuleset) as Ruleset;
    const edit = workbenchEditFromControl(target);
    if (!edit) {
      return;
    }
    if (!applyWorkbenchFieldEdit(next, this.workbenchState, edit)) {
      return;
    }
    // A blur/change after an accepted input must not rebuild the next focused field.
    if (rulesetFingerprint(next) === rulesetFingerprint(this.editableRuleset)) return;
    await this.commitWorkbenchRules(next, workbenchFieldPath(edit, this.workbenchState));
  }

  private syncConfigurationSummary(): void {
    const summary = this.menuView.querySelector<HTMLElement>('#menu-current-rules');
    if (!summary || this.gameSelect.value !== ARENA_CLASSIC_GAME_ID) return;
    const rules = this.editableRuleset;
    const invalid = this.rulesValidationLine.classList.contains('is-error');
    const abilities = rules.loadout.abilityIds.map((id) => rules.abilities.find((entry) => entry.id === id)?.name).join(' / ');
    summary.innerHTML = `<strong>${escapeHtml(rules.name)}</strong><span>${escapeHtml(configurationSummary(rules))}</span><small>${escapeHtml(abilities)}</small>${invalid ? '<p class="draft-warning">Invalid JSON draft. This is the last valid configuration.</p>' : ''}`;
  }

  private async handleMechanicPresetToggle(presetId: string, enabled: boolean): Promise<void> {
    if (this.rulesValidationLine.classList.contains('is-error')) return;
    if (!isMechanicPresetId(presetId)) return;
    if (this.kitDraft) {
      const nextSelection = structuredClone(this.kitDraft.selection);
      if (presetId === 'combos') {
        nextSelection.combos = enabled;
      } else if (isExperimentAddonId(presetId)) {
        const addons = (nextSelection.addons ?? []).filter((id) => id !== presetId);
        if (enabled) addons.push(presetId);
        nextSelection.addons = addons;
      }
      await this.applyKitSelection(nextSelection);
      return;
    }
    const next = toggleMechanicPreset(this.editableRuleset, presetId, enabled);
    await this.commitWorkbenchRules(next, 'mechanics');
  }

  private async handleWorkbenchCommand(event: Event): Promise<void> {
    const inspectorButton = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-ability-lab], [data-inspect-trigger]');
    if (inspectorButton && !inspectorButton.disabled) {
      if (inspectorButton.hasAttribute('data-ability-lab')) await this.launchSelectedGame('lab');
      else {
        this.workbenchState.selectedTriggerId = inspectorButton.dataset.inspectTrigger ?? '';
        this.selectWorkbenchTab('mechanics');
      }
      return;
    }
    const kitButton = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-kit-match], button[data-kit-customize], button[data-kit-start], button[data-library-group], button[data-experiment]');
    if (kitButton && !kitButton.disabled) {
      await this.handleLibraryCommand(kitButton);
      return;
    }
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>(
      'button[data-trigger-command], button[data-effect-command], button[data-condition-command], button[data-action-command], button[data-score-zone-command]',
    );
    if (!button || button.disabled) {
      return;
    }
    const command = workbenchCommandFromButton(button);
    if (!command) {
      return;
    }
    const next = structuredClone(this.editableRuleset) as Ruleset;
    if (!applyWorkbenchCommand(next, this.workbenchState, command)) {
      return;
    }
    await this.commitWorkbenchRules(next, workbenchCommandPath(command, this.workbenchState));
  }

  private async handleLibraryCommand(button: HTMLButtonElement): Promise<void> {
    if (button.dataset.libraryGroup) {
      selectLibraryGroup(this.workbenchView, button.dataset.libraryGroup);
      return;
    }
    if (button.dataset.experiment) {
      const selection = withExperimentSelection(this.kitDraft?.selection, button.dataset.experiment);
      if (selection) {
        await this.applyKitSelection(selection);
      } else {
        await this.insertExperiment(button.dataset.experiment);
      }
      return;
    }
    await this.handleKitCommand(button);
  }

  private async handleKitCommand(button: HTMLButtonElement): Promise<void> {
    const match = MATCH_KITS.find((entry) => entry.id === button.dataset.kitMatch);
    if (match) await this.applyKitSelection(createKitSelection(match.id));
    if (button.dataset.kitCustomize) this.customizeKit(button.dataset.kitCustomize, button.dataset.kitAbilitySlot);
    if (button.dataset.kitStart === 'solo' || button.dataset.kitStart === 'host') await this.launchSelectedGame(button.dataset.kitStart);
  }

  private customizeKit(tab: string, abilitySlot: string | undefined): void {
    if (!isWorkbenchTab(tab)) return;
    const slot = Number(abilitySlot);
    if (Number.isInteger(slot) && slot >= 0 && slot < 4) this.workbenchState.selectedAbilityId = this.editableRuleset.loadout.abilityIds[slot];
    this.selectWorkbenchTab(tab);
  }

  private async applyKitSelection(selection: KitSelection): Promise<void> {
    const ruleset = compileKit(selection);
    this.kitDraft = { selection, fingerprint: rulesetFingerprint(ruleset) };
    await this.commitWorkbenchRules(ruleset);
  }

  private async changeMovementPackage(id: string): Promise<void> {
    if (this.rulesValidationLine.classList.contains('is-error')) return;
    const chassis = MOVEMENT_CHASSIS.find((entry) => entry.id === id);
    if (!chassis) return;
    if (this.kitDraft) {
      await this.applyKitSelection({ ...structuredClone(this.kitDraft.selection), chassis: chassis.id });
    } else {
      await this.commitWorkbenchRules(withMovementPackage(this.editableRuleset, chassis.id), 'player');
    }
  }

  private async commitWorkbenchRules(nextRuleset: Ruleset, path?: string): Promise<void> {
    try {
      this.editableRuleset = validateRuleset(nextRuleset);
      updateWorkbenchDraft(this.workbenchState, this.editableRuleset);
      this.rulesJsonInput.value = stringifyRulesDocument(this.editableRuleset);
      this.workbenchDiagnostics = [];
      await this.refreshRulesInspector();
      this.syncWorkbenchControls();
    } catch (error) {
      this.workbenchDiagnostics = diagnosticsFromError(error).map((diagnostic) => ({
        ...diagnostic,
        path: shouldPreferEditPath(diagnostic.path) ? path ?? diagnostic.path : diagnostic.path,
      }));
      this.renderWorkbenchDiagnostics();
      this.log(`workbench rejected: ${readError(error)}`);
      this.syncWorkbenchControls();
    }
  }

  private syncWorkbenchControls(): void {
    if (!this.workbenchView) {
      return;
    }
    const ruleset = this.editableRuleset;
    syncMovementPackages(this.workbenchView, ruleset);
    this.syncConfigurationSummary();
    ensureWorkbenchSelections(this.workbenchState, ruleset);

    for (const button of this.workbenchTabsRoot.querySelectorAll<HTMLButtonElement>('[data-workbench-tab]')) {
      const active = button.dataset.workbenchTab === this.workbenchState.selectedTab;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }
    for (const panel of this.workbenchPanelsRoot.querySelectorAll<HTMLElement>('[data-workbench-panel]')) {
      panel.hidden = panel.dataset.workbenchPanel !== this.workbenchState.selectedTab;
    }
    this.workbenchPanelsRoot.closest('.workbench-layout')?.classList.toggle('is-ability-view', this.workbenchState.selectedTab === 'abilities');
    if (this.kitDraft && this.kitDraft.fingerprint !== rulesetFingerprint(ruleset)) this.kitDraft = undefined;
    const kits = this.workbenchView.querySelector<HTMLElement>('#workbench-panel-kits');
    if (kits) syncKitControls(kits, this.kitDraft?.selection, ruleset);
    if (this.rulesValidationLine.classList.contains('is-error')) {
      const status = this.workbenchView.querySelector<HTMLElement>('#kit-status');
      if (status) status.textContent = 'JSON draft is invalid. Showing the last valid configuration. Fix Advanced JSON before playing.';
    }

    setControlValue(this.workbenchView, '#workbench-rule-name', ruleset.name);
    setControlValue(this.workbenchView, '#workbench-duration', String(Math.round(ruleset.match.durationTicks / ruleset.tickRate)));
    setControlValue(this.workbenchView, '#workbench-score-limit', String(ruleset.match.scoreLimit));
    setControlChecked(this.workbenchView, '#workbench-friendly-fire', ruleset.match.friendlyFire);
    setControlValue(this.workbenchView, '#workbench-respawn-mode', ruleset.match.respawnMode === 'timed' ? 'Timed' : ruleset.match.respawnMode);
    const matchObjectives = this.workbenchView.querySelector<HTMLElement>('#workbench-match-objectives');
    if (matchObjectives) {
      matchObjectives.innerHTML = matchObjectivesHtml(ruleset, this.workbenchState);
    }

    setControlValue(this.workbenchView, '#workbench-movement-mode', ruleset.player.movement.mode);
    setControlValue(this.workbenchView, '#workbench-aim-mode', ruleset.player.aim.mode);
    setControlValue(this.workbenchView, '#workbench-player-speed', String(ruleset.player.speed));
    setControlValue(this.workbenchView, '#workbench-player-damping', String(ruleset.player.damping));
    setControlValue(this.workbenchView, '#workbench-player-hp', String(ruleset.player.maxHp));
    setControlValue(this.workbenchView, '#workbench-tank-turn', String(ruleset.player.movement.turnSpeedDegrees));
    setControlValue(this.workbenchView, '#workbench-tank-reverse', String(ruleset.player.movement.reverseMultiplier));
    setControlValue(this.workbenchView, '#workbench-platform-gravity', String(ruleset.player.movement.platform.gravity));
    setControlValue(this.workbenchView, '#workbench-platform-jump', String(ruleset.player.movement.platform.jumpVelocity));
    setControlValue(this.workbenchView, '#workbench-platform-air', String(ruleset.player.movement.platform.airControl));
    setControlValue(this.workbenchView, '#workbench-platform-fall', String(ruleset.player.movement.platform.maxFallSpeed));
    setControlValue(this.workbenchView, '#workbench-platform-probe', String(ruleset.player.movement.platform.groundProbeDistance));

    const abilityOptions = ruleset.abilities.map((ability) => ({ value: ability.id, label: ability.name }));
    setSelectOptions(this.workbenchView, '#workbench-ability-select', abilityOptions, this.workbenchState.selectedAbilityId);
    const ability = ruleset.abilities.find((candidate) => candidate.id === this.workbenchState.selectedAbilityId);
    if (ability) {
      setControlValue(this.workbenchView, '#workbench-ability-damage', String(ability.damage));
      setControlValue(this.workbenchView, '#workbench-ability-cooldown', String(ability.cooldownTicks));
      setControlValue(this.workbenchView, '#workbench-ability-range', String(ability.range));
      setControlValue(this.workbenchView, '#workbench-ability-radius', String(ability.radius));
      setControlValue(this.workbenchView, '#workbench-ability-targeting', ability.targeting);
      setControlValue(this.workbenchView, '#workbench-ability-color', ability.color);
    }
    const abilityEffects = this.workbenchView.querySelector<HTMLElement>('#workbench-ability-effects');
    if (abilityEffects) {
      abilityEffects.innerHTML = abilityEffectsHtml(ruleset, this.workbenchState.selectedAbilityId);
    }
    const abilityInspector = this.workbenchView.querySelector<HTMLElement>('#workbench-ability-inspector');
    if (abilityInspector) abilityInspector.innerHTML = abilityInspectorHtml(ruleset, this.workbenchState.selectedAbilityId);

    const mechanicsPresets = this.workbenchView.querySelector<HTMLElement>('#workbench-mechanics-presets');
    if (mechanicsPresets) {
      mechanicsPresets.innerHTML = mechanicsPresetsHtml(ruleset);
    }
    const triggerOptions = ruleset.mechanics.triggers.map((trigger) => ({ value: trigger.id, label: trigger.name ?? trigger.id }));
    setSelectOptions(this.workbenchView, '#workbench-trigger-select', triggerOptions, this.workbenchState.selectedTriggerId);
    const trigger = ruleset.mechanics.triggers.find((candidate) => candidate.id === this.workbenchState.selectedTriggerId);
    const triggerFields = this.workbenchView.querySelector<HTMLElement>('#workbench-trigger-fields');
    if (triggerFields) {
      triggerFields.hidden = !trigger;
      for (const control of triggerFields.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')) {
        control.disabled = !trigger;
      }
    }
    const removeTriggerButton = this.workbenchView.querySelector<HTMLButtonElement>('#workbench-remove-trigger');
    if (removeTriggerButton) {
      removeTriggerButton.disabled = !trigger;
    }
    if (trigger) {
      setControlValue(this.workbenchView, '#workbench-trigger-name', trigger.name ?? trigger.id);
      setControlValue(this.workbenchView, '#workbench-trigger-event', trigger.event);
    }
    const mechanicsChain = this.workbenchView.querySelector<HTMLElement>('#workbench-mechanics-chain');
    if (mechanicsChain) {
      mechanicsChain.innerHTML = mechanicsChainHtml(ruleset, this.workbenchState.selectedTriggerId);
    }
    const mechanicsFlow = this.workbenchView.querySelector<HTMLElement>('#workbench-mechanics-flow');
    if (mechanicsFlow) {
      mechanicsFlow.innerHTML = mechanicsFlowHtml(ruleset);
    }

    const npcOptions = ruleset.npcs.archetypes.map((npc) => ({ value: npc.id, label: npc.name }));
    setSelectOptions(this.workbenchView, '#workbench-npc-select', npcOptions, this.workbenchState.selectedNpcId);
    const npc = ruleset.npcs.archetypes.find((candidate) => candidate.id === this.workbenchState.selectedNpcId);
    if (npc) {
      setControlValue(this.workbenchView, '#workbench-npc-behavior', npc.behavior.mode);
      setControlValue(this.workbenchView, '#workbench-npc-aggro', String(npc.behavior.aggroRange));
      setControlValue(this.workbenchView, '#workbench-npc-speed', String(npc.speedMultiplier));
      setControlChecked(this.workbenchView, '#workbench-npc-session', ruleset.npcs.sessionSpawns.some((spawn) => spawn.archetypeId === npc.id));
    }

    this.syncConditionalWorkbenchFields(ruleset);
    const invalidDraft = this.rulesValidationLine.classList.contains('is-error');
    for (const input of this.workbenchView.querySelectorAll<HTMLInputElement>('[data-movement-package], [data-mechanic-preset]')) input.disabled = invalidDraft;
    this.renderWorkbenchDiagnostics();
  }

  private syncConditionalWorkbenchFields(ruleset: Ruleset): void {
    for (const field of this.workbenchView.querySelectorAll<HTMLElement>('[data-visible-when]')) {
      const [fieldId, expected] = (field.dataset.visibleWhen ?? '').split(':');
      const visible = fieldId === 'movementMode' ? ruleset.player.movement.mode === expected : true;
      field.hidden = !visible;
      for (const control of field.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')) {
        control.disabled = !visible;
      }
    }
  }

  private renderWorkbenchDiagnostics(): void {
    if (!this.workbenchDiagnosticsRoot) {
      return;
    }
    if (this.workbenchDiagnostics.length === 0) {
      this.workbenchDiagnosticsRoot.innerHTML = '<div class="workbench-diagnostics__ok">No validation issues</div>';
      return;
    }
    this.workbenchDiagnosticsRoot.innerHTML = this.workbenchDiagnostics
      .map(
        (diagnostic) => `
          <button class="workbench-diagnostic workbench-diagnostic--${diagnostic.severity}" type="button" data-diagnostic-path="${escapeHtml(diagnostic.path)}">
            <strong>${escapeHtml(diagnostic.path)}</strong>
            <span>${escapeHtml(diagnostic.message)}</span>
          </button>
        `,
      )
      .join('');
  }

  private findWorkbenchControlForPath(path: string): HTMLElement | undefined {
    const controls = Array.from(this.workbenchView.querySelectorAll<HTMLElement>('[data-workbench-path]'));
    return (
      controls.find((control) => control.dataset.workbenchPath === path) ??
      controls.find((control) => path.startsWith(control.dataset.workbenchPath ?? '')) ??
      controls.find((control) => (control.dataset.workbenchPath ?? '').startsWith(path))
    );
  }

  private applyUiPreferences(): void {
    this.sound.setPreferences(this.uiPreferences.soundVolume, this.uiPreferences.soundMuted);
    this.arenaView.classList.toggle('game-hud-only', !!this.matchSetup && !this.ruleset);
    const shell = this.root.querySelector<HTMLElement>('.app-shell');
    if (!shell) {
      return;
    }
    shell.style.setProperty('--hud-scale', String(this.uiPreferences.hudScale));
    shell.style.setProperty('--touch-scale', String(this.uiPreferences.touchScale));
    shell.style.setProperty('--touch-opacity', String(this.uiPreferences.touchOpacity));
    shell.dataset.skillBarPosition = this.uiPreferences.skillBarPosition;
    shell.dataset.touchHandedness = this.uiPreferences.touchHandedness;
    shell.dataset.hudDensity = this.uiPreferences.hudDensity;
    shell.dataset.controlBucket = this.capabilities.bucket;
    const profileId = resolveActiveProfileId(this.uiPreferencesV2, this.capabilities.bucket, this.activeControlModes());
    this.controlProfileSelect.value = profileId;
    shell.dataset.controlProfile = profileId;
    this.applyControlProfile(profileId);
    const log = this.root.querySelector<HTMLDetailsElement>('#arena-log');
    if (log) {
      log.open = this.uiPreferences.traceDefaultOpen;
    }
  }

  private activeControlModes(): GameDescriptor['controlModes'] {
    const rules = this.mode === 'idle' ? this.editableRuleset : this.ruleset;
    if (rules) {
      return { movement: rules.player.movement.mode, aim: rules.player.aim.mode };
    }
    return this.matchSetup ? getGameDescriptor(this.matchSetup.gameId, this.matchSetup.version).controlModes : undefined;
  }

  /**
   * Switches runtime input ownership based on the active profile.
   *
   * Reads {@link getProfileBehavior} to decide:
   * - `pointerWorldMode` — whether the canvas captures world taps and how
   *   (none / tap-target / tap-fire).
   * - `disablesMouseAim` — whether to silence mouse-driven aim updates.
   *
   * Override side-effects (queueing slot-0 casts, etc.) happen later in the
   * dispatcher; this method only wires the input *sources*.
   */
  private applyControlProfile(profileId: UiProfileId): void {
    this.input.setControlProfile(profileId);
    const behavior = getProfileBehavior(profileId);
    const usesPointerWorld = behavior.pointerWorldMode !== 'none';
    const alreadyApplied =
      this.activeControlProfile === profileId &&
      (this.unsubscribePointerWorld !== undefined) === usesPointerWorld;
    if (alreadyApplied) {
      return;
    }
    this.activeControlProfile = profileId;
    this.unsubscribePointerWorld?.();
    this.unsubscribePointerWorld = undefined;
    this.tapMoveTarget = undefined;
    this.pendingTapFire = undefined;
    if (behavior.pointerWorldMode === 'tap-target') {
      this.input.setClickToCastEnabled(false);
      const sub = this.pointerWorld.onIntent((intent) => {
        this.tapMoveTarget = { x: intent.worldX, y: intent.worldY };
      });
      this.unsubscribePointerWorld = () => {
        sub();
      };
    } else if (behavior.pointerWorldMode === 'tap-fire') {
      this.input.setClickToCastEnabled(false);
      this.input.setMouseAimEnabled(false);
      this.unsubscribePointerWorld = installTapFirePointerGesture({
        canvas: this.canvas,
        clientToWorld: (clientX, clientY) => this.renderer.clientToWorld(clientX, clientY),
        getAimOrigin: () => this.getLocalPlayerAimOrigin(),
        setExplicitAim: (aim) => this.input.setLastExplicitAim(aim),
        pressPrimarySlot: () => this.input.pressSlot(0),
        releasePrimarySlot: () => this.input.releaseSlot(0),
        queueQuickTapFire: (world) => {
          this.pendingTapFire = { worldX: world.x, worldY: world.y };
        },
      });
    } else {
      this.input.setClickToCastEnabled(true);
    }
    if (!behavior.disablesMouseAim) {
      this.input.setMouseAimEnabled(true);
    }
    this.maybeShowProfileHint(profileId);
  }

  /**
   * Shows a transient HUD hint the first time a user activates a tap-driven
   * profile. The "shown" flag is persisted in v2 prefs so it never re-appears
   * after the user has seen it once. Hint text comes from the profile
   * registry.
   */
  private maybeShowProfileHint(profileId: UiProfileId): void {
    const hintText = getProfileBehavior(profileId).hintText;
    if (!hintText) {
      this.hideArenaHint();
      return;
    }
    if (this.uiPreferencesV2.shownHints[profileId]) {
      return;
    }
    this.showArenaHint(hintText);
    this.uiPreferencesV2 = {
      ...this.uiPreferencesV2,
      shownHints: { ...this.uiPreferencesV2.shownHints, [profileId]: true },
    };
    saveUiPreferencesV2(this.uiPreferencesV2);
  }

  private showArenaHint(text: string): void {
    if (this.arenaHintTimer !== undefined) {
      window.clearTimeout(this.arenaHintTimer);
      this.arenaHintTimer = undefined;
    }
    this.arenaHintEl.textContent = text;
    this.arenaHintEl.hidden = false;
    this.arenaHintEl.dataset.visible = 'true';
    this.arenaHintTimer = window.setTimeout(() => this.hideArenaHint(), 3000);
  }

  private hideArenaHint(): void {
    if (this.arenaHintTimer !== undefined) {
      window.clearTimeout(this.arenaHintTimer);
      this.arenaHintTimer = undefined;
    }
    this.arenaHintEl.hidden = true;
    delete this.arenaHintEl.dataset.visible;
  }

  private readonly dismissFocusedProfilePicker = (event: PointerEvent): void => {
    if (event.target !== this.canvas || document.activeElement !== this.controlProfileSelect) return;
    event.preventDefault();
    event.stopPropagation();
    // Keep the release off the canvas too, so this focus gesture cannot cast or jump.
    this.arenaView.setPointerCapture(event.pointerId);
    this.canvas.focus({ preventScroll: true });
  };

  private handleControlProfileChange(): void {
    const raw = this.controlProfileSelect.value;
    if (!isUiProfileId(raw)) {
      return;
    }
    this.uiPreferencesV2 = {
      ...this.uiPreferencesV2,
      activeProfileByBucket: {
        ...this.uiPreferencesV2.activeProfileByBucket,
        [this.capabilities.bucket]: raw,
      },
    };
    saveUiPreferencesV2(this.uiPreferencesV2);
    this.applyUiPreferences();
    this.canvas.focus({ preventScroll: true });
  }

  /**
   * Pen-hover aim-ghost: track the hovered world point while a pen pointer is
   * moving across the canvas without any button pressed, and push it to the
   * renderer so it can draw a faint reticle there. Touch never reports hover;
   * mouse already has a real cursor; pen is the only pointer type that gains
   * a usable preview from this.
   */
  private readonly onCanvasPointerMove = (event: PointerEvent): void => {
    if (event.pointerType !== 'pen') {
      return;
    }
    if (event.buttons !== 0) {
      this.clearPenHover();
      return;
    }
    const world = this.renderer.clientToWorld(event.clientX, event.clientY);
    if (!world) {
      return;
    }
    this.penHoverWorld = { x: world.x, y: world.y };
    this.renderer.setAimGhost(this.penHoverWorld);
  };

  private readonly onCanvasPointerLeave = (event: PointerEvent): void => {
    if (event.pointerType !== 'pen') {
      return;
    }
    this.clearPenHover();
  };

  private readonly onCanvasPointerDownForHover = (event: PointerEvent): void => {
    if (event.pointerType !== 'pen') {
      return;
    }
    this.clearPenHover();
  };

  private clearPenHover(): void {
    if (!this.penHoverWorld) {
      return;
    }
    this.penHoverWorld = undefined;
    this.renderer.setAimGhost(undefined);
  }

  private spawnNpcSpawns(spawns: NpcSpawn[], scope: 'lab' | 'session'): void {
    for (const spawn of spawns) {
      const archetype = this.ruleset?.npcs.archetypes.find((candidate) => candidate.id === spawn.archetypeId);
      if (!archetype) {
        continue;
      }
      const playerId = `${scope}-npc-${spawn.id}`;
      this.addNpcActor(playerId, archetype, { x: spawn.x, y: spawn.y }, spawn.team);
      if (scope === 'lab') {
        this.labActorIds.add(playerId);
      }
    }
  }

  private addNpcActor(playerId: string, archetype: NpcArchetype, spawnPoint: { x: number; y: number }, teamOverride?: string): void {
    const team = teamOverride ?? archetype.team;
    this.engine?.addPlayer({
      playerId,
      displayName: archetype.name,
      hue: archetype.hue,
      local: false,
      role: 'npc',
      team,
      npc: npcRuntimeConfig(archetype, team),
      spawnPoint,
    });
  }

  private playLiveFeedback(snapshot: EngineSnapshot): void {
    if (document.hidden) return;
    for (const cue of this.feedback?.take(snapshot) ?? []) {
      if (cue.sound) this.sound.play(cue.sound);
      if (cue.haptic) triggerHaptic(cue.haptic);
      if (cue.hitStopMs) this.renderer.triggerHitStop(cue.hitStopMs);
    }
  }

  private installLocalInterpolator(setup: GameSetup): void {
    const interpolator = new LocalSnapshotInterpolator(resolveSetupTickRate(setup), this.renderer.activeGame);
    this.localInterpolator = interpolator;
    this.renderer.setSnapshotProvider(
      () => {
        const renderSnapshot = interpolator.sample(performance.now());
        if (renderSnapshot) {
          window.__BEAT_RENDER_SNAPSHOT__ = renderSnapshot;
        }
        return renderSnapshot;
      },
      undefined,
      () => interpolator.visualTick(),
    );
  }

  private consumeSnapshot(snapshot: EngineSnapshot, status: string): void {
    if (this.mode === 'client' && this.snapshotSmoother) {
      this.snapshotSmoother.pushAuthoritative(snapshot);
      this.smoothingStats = this.snapshotSmoother.stats();
    } else if (this.localInterpolator) {
      this.localInterpolator.push(snapshot, performance.now());
    }
    const presentationSnapshot =
      this.mode === 'client' ? (this.snapshotSmoother?.render(performance.now(), this.clientSession?.pendingInputs() ?? []) ?? snapshot) : snapshot;
    if (this.snapshotSmoother) this.smoothingStats = this.snapshotSmoother.stats();
    if (this.matchSetup && this.mode !== 'idle' && this.mode !== 'replay') {
      this.replays.capture(this.matchSetup, this.mode, snapshot, this.localPlayerId, this.smoothingStats, this.snapshotSmoother?.predictionAtTick(snapshot.tick));
    }
    this.lastSnapshot = presentationSnapshot;
    window.__BEAT_SNAPSHOT__ = presentationSnapshot;
    window.__BEAT_RENDER_SNAPSHOT__ = presentationSnapshot;
    window.__BEAT_TRACE__ = snapshot.mechanicTraces;
    window.__BEAT_AI_TRACE__ = snapshot.aiTraces;
    this.renderer.update(presentationSnapshot);
    this.playLiveFeedback(snapshot);
    this.updateAimOrigin(presentationSnapshot);
    this.updateSkillBar(presentationSnapshot);
    this.updateLocalMechanics(presentationSnapshot);
    this.updateMatchHud(presentationSnapshot);
    this.renderTrace(snapshot.mechanicTraces, snapshot.aiTraces);
    this.setStatus(status);
    this.updateNetworkLine();
  }

  private watchReplay(clip: ReplayClip): void {
    if (this.mode !== 'idle' || this.pwa.applyingUpdate) return;
    this.stopActiveMode();
    this.mode = 'replay';
    this.ruleset = clip.metadata.ruleset;
    this.matchSetup = clip.metadata.setup ?? createArenaClassicSetup(clip.metadata.ruleset);
    this.applyUiPreferences();
    const clientGame = createGameClientModule(this.matchSetup);
    this.renderer.setGameModule(clientGame);
    this.replays.play(clip, clientGame);
    this.renderer.setLocalPlayer(clip.metadata.localPlayerId);
    this.showArena();
    this.input.stop();
    this.input.reset(false);
    this.arenaView.classList.add('is-replay');
    let visualTick: number | undefined;
    this.hashLine.textContent = this.ruleset?.name ?? getGameDescriptor(this.matchSetup.gameId, this.matchSetup.version).name;
    this.renderer.setSnapshotProvider(() => {
      const view = this.replays.render(performance.now());
      if (!view) return undefined;
      visualTick = view.visualTick;
      this.renderer.setPredictionGhost(view.predictionGhost);
      this.lastSnapshot = view.snapshot;
      window.__BEAT_SNAPSHOT__ = view.snapshot;
      window.__BEAT_RENDER_SNAPSHOT__ = view.snapshot;
      this.updateMatchHud(view.snapshot);
      return view.snapshot;
    }, undefined, () => visualTick);
    this.setStatus(`Replay · ${clip.metadata.source}`);
    this.networkLine.textContent = 'Replay playback';
  }

  private spawnSelectedLabActor(): void {
    if (this.mode !== 'lab' || !this.ruleset) {
      return;
    }
    const archetype = this.ruleset.npcs.archetypes.find((candidate) => candidate.id === this.labSpawnSelect.value);
    if (!archetype) {
      return;
    }
    const index = this.labSpawnIndex++;
    const playerId = `lab-npc-manual-${index}`;
    const spawnPoint = {
      x: -2.8 + (index % 5) * 1.6,
      y: -5.8 + Math.floor(index / 5) * 1.35,
    };
    this.addNpcActor(playerId, archetype, spawnPoint);
    this.labActorIds.add(playerId);
    this.log(`lab spawned ${archetype.name}`);
  }

  private clearLabActors(): void {
    if (this.mode !== 'lab') {
      return;
    }
    for (const playerId of this.labActorIds) {
      this.engine?.removePlayer(playerId);
    }
    this.labActorIds.clear();
    this.log('lab actors cleared');
  }

  private resetLabActors(): void {
    if (this.mode !== 'lab' || !this.ruleset) {
      return;
    }
    this.clearLabActors();
    this.engine?.resetObjectives();
    this.spawnNpcSpawns(this.ruleset.npcs.labSpawns, 'lab');
    this.clearLabTrace();
    this.log('lab actors reset');
  }

  private clearLabTrace(): void {
    this.engine?.clearTrace();
    window.__BEAT_TRACE__ = [];
    window.__BEAT_AI_TRACE__ = [];
    this.renderTrace([], []);
  }

  private toggleLabPause(): void {
    if (this.mode !== 'lab') {
      return;
    }
    this.labPaused = !this.labPaused;
    this.engine?.setPaused(this.labPaused);
    this.syncLabControls();
    this.log(this.labPaused ? 'lab paused' : 'lab resumed');
  }

  private resetLabState(): void {
    this.labActorIds.clear();
    this.labSpawnIndex = 0;
    this.labPaused = false;
    if (this.labControlsRoot) {
      this.labControlsRoot.open = !window.matchMedia('(max-width: 760px), (pointer: coarse)').matches;
    }
    this.syncLabControls();
  }

  private syncLabControls(): void {
    if (!this.labControlsRoot) {
      return;
    }
    const labActive = this.mode === 'lab';
    this.labControlsRoot.hidden = !labActive;
    this.labPauseButton.textContent = this.labPaused ? 'Resume' : 'Pause';
    this.labPauseButton.setAttribute('aria-pressed', String(this.labPaused));
    const archetypes = this.ruleset?.npcs.archetypes ?? this.editableRuleset.npcs.archetypes;
    this.labSpawnSelect.replaceChildren(
      ...archetypes.map((archetype) => {
        const option = document.createElement('option');
        option.value = archetype.id;
        option.textContent = archetype.name;
        return option;
      }),
    );
    this.labSpawnButton.disabled = !labActive || archetypes.length === 0;
    this.labClearActorsButton.disabled = !labActive;
    this.labResetButton.disabled = !labActive;
    this.labClearTraceButton.disabled = !labActive;
    this.labPauseButton.disabled = !labActive;
  }

  private readArenaSetup(): GameSetup<Ruleset> | undefined {
    try {
      return createArenaClassicSetup(this.currentRuleset());
    } catch (error) {
      this.workbenchDiagnostics = diagnosticsFromError(error);
      this.showWorkbench();
      this.selectWorkbenchTab('advanced');
      this.rulesJsonInput.focus();
      this.log(`rules rejected: ${readError(error)}`);
      return undefined;
    }
  }

  private async resetRules(): Promise<void> {
    this.editableRuleset = createDefaultRuleset();
    this.kitDraft = {
      selection: createExperimentSelection('combo-preset'),
      fingerprint: rulesetFingerprint(this.editableRuleset),
    };
    updateWorkbenchDraft(this.workbenchState, this.editableRuleset);
    this.workbenchDiagnostics = [];
    this.rulesJsonInput.value = stringifyRulesDocument(this.editableRuleset);
    await this.refreshRulesHash();
    this.syncWorkbenchControls();
    this.log('rules reset to default preset');
  }

  private async applyRulesJson(): Promise<void> {
    try {
      const parsed = parseWorkbenchDocumentJson(this.rulesJsonInput.value);
      this.editableRuleset = parsed.ruleset;
      this.workbenchState = createWorkbenchState(this.editableRuleset, parsed.editor);
      this.workbenchDiagnostics = [];
      this.rulesJsonInput.value = stringifyRulesDocument(this.editableRuleset);
      await this.refreshRulesHash();
      this.syncWorkbenchControls();
      this.log(`rules applied: ${this.editableRuleset.name}`);
    } catch (error) {
      this.workbenchDiagnostics = diagnosticsFromError(error);
      this.renderWorkbenchDiagnostics();
      this.log(`rules rejected: ${readError(error)}`);
    }
  }

  private async copyRulesJson(): Promise<void> {
    const json = stringifyRulesDocument(parseWorkbenchDocumentJson(this.rulesJsonInput.value).ruleset);
    this.rulesJsonInput.value = json;
    await navigator.clipboard?.writeText(json).catch(() => undefined);
    this.log('rules JSON ready to export');
  }

  private async refreshRulesHash(): Promise<void> {
    await this.refreshRulesInspector();
  }

  private async refreshRulesInspector(): Promise<void> {
    const refreshId = ++this.rulesInspectorRefreshId;
    try {
      const { ruleset } = parseWorkbenchDocumentJson(this.rulesJsonInput.value);
      const hash = await hashRuleset(ruleset);
      if (refreshId !== this.rulesInspectorRefreshId) {
        return;
      }
      this.editableRuleset = ruleset;
      updateWorkbenchDraft(this.workbenchState, ruleset);
      this.editableRulesetHash = hash;
      this.rulesHashLine.textContent = `${ruleset.name} · ${shortHash(hash)}`;
      this.rulesValidationLine.textContent = `valid · ${ruleset.abilities.length} abilities · ${ruleset.objectives.length} objectives · ${ruleset.mechanics.statuses.length} statuses · ${ruleset.mechanics.triggers.length} triggers · ${ruleset.npcs.archetypes.length} NPCs`;
      this.rulesValidationLine.classList.remove('is-error');
      this.rulesInspector.innerHTML = rulesInspectorHtml(ruleset);
      this.workbenchDiagnostics = [];
      this.renderWorkbenchDiagnostics();
      this.syncWorkbenchControls();
      this.syncLabControls();
    } catch (error) {
      if (refreshId !== this.rulesInspectorRefreshId) {
        return;
      }
      this.rulesValidationLine.textContent = `invalid · ${readError(error)}`;
      this.rulesValidationLine.classList.add('is-error');
      this.rulesInspector.innerHTML = '<div class="inspector-empty">Invalid JSON</div>';
      this.workbenchDiagnostics = diagnosticsFromError(error);
      this.renderWorkbenchDiagnostics();
      this.syncWorkbenchControls();
    }
  }

  private async insertExperiment(example: string): Promise<void> {
    try {
      const ruleset = parseWorkbenchDocumentJson(this.rulesJsonInput.value).ruleset;
      const nextRuleset = applyExperiment(ruleset, example);
      this.editableRuleset = validateRuleset(nextRuleset);
      updateWorkbenchDraft(this.workbenchState, this.editableRuleset);
      this.workbenchDiagnostics = [];
      this.rulesJsonInput.value = stringifyRulesDocument(this.editableRuleset);
      await this.refreshRulesInspector();
      this.syncWorkbenchControls();
      this.log(`rules example applied: ${example}`);
    } catch (error) {
      this.workbenchDiagnostics = diagnosticsFromError(error);
      this.renderWorkbenchDiagnostics();
      this.log(`rules example rejected: ${readError(error)}`);
    }
  }

  private showMenu(): void {
    this.menuView.hidden = false;
    this.workbenchView.hidden = true;
    this.arenaView.hidden = true;
    this.syncLabControls();
    void this.refreshRoomsNow();
    this.syncFullscreenButton();
  }

  private showWorkbench(): void {
    blurActiveElement();
    this.menuView.hidden = true;
    this.workbenchView.hidden = false;
    this.arenaView.hidden = true;
    this.setRulesLocked(false);
    this.syncWorkbenchControls();
    void this.refreshRulesInspector();
  }

  private showArena(): void {
    blurActiveElement();
    this.menuView.hidden = true;
    this.workbenchView.hidden = true;
    this.arenaView.hidden = false;
    if (this.matchSetup) this.input.start(resolveSetupTickRate(this.matchSetup));
    this.syncLabControls();
    this.syncFullscreenButton();
    requestAnimationFrame(() => this.renderer.resizeNow());
    this.setRulesLocked(true);
    this.updateSkillBar(this.lastSnapshot);
  }

  private canFullscreen(): boolean {
    return typeof this.root.requestFullscreen === 'function' && document.fullscreenEnabled !== false;
  }

  private syncFullscreenButton(): void {
    const active = document.fullscreenElement === this.root;
    for (const button of this.fullscreenButtons) {
      button.disabled = !this.canFullscreen();
      button.textContent = active ? 'Window' : 'Fullscreen';
      button.setAttribute('aria-pressed', String(active));
      button.title = this.canFullscreen() ? (active ? 'Exit fullscreen' : 'Enter fullscreen') : 'Fullscreen is unavailable in this browser';
    }
  }

  private async toggleFullscreen(): Promise<void> {
    if (!this.canFullscreen()) {
      return;
    }
    try {
      if (document.fullscreenElement === this.root) {
        await document.exitFullscreen();
        return;
      }
      await this.root.requestFullscreen({ navigationUI: 'hide' });
    } catch (error) {
      this.log(`fullscreen unavailable: ${readError(error)}`);
    } finally {
      this.syncFullscreenButton();
    }
  }

  private async exitFullscreen(): Promise<void> {
    if (document.fullscreenElement !== this.root) {
      this.syncFullscreenButton();
      return;
    }
    await document.exitFullscreen().catch(() => undefined);
    this.syncFullscreenButton();
  }

  private setRulesLocked(locked: boolean): void {
    this.rulesJsonInput.disabled = locked;
    this.resetRulesButton.disabled = locked;
    this.applyRulesButton.disabled = locked;
    this.copyRulesButton.disabled = locked;
    for (const control of this.workbenchView.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>(
      'input, select, textarea, button',
    )) {
      if (control.id !== 'workbench-back-menu') {
        control.disabled = locked;
      }
    }
  }

  private updateAimOrigin(snapshot: EngineSnapshot): void {
    if (!this.localPlayerId) {
      this.input.setAimOrigin(undefined);
      return;
    }
    const local = snapshot.players.find((player) => player.playerId === this.localPlayerId);
    this.input.setAimOrigin(local ? this.renderer.worldToClient(local.x, local.y) : undefined);
  }

  private updateSkillBar(snapshot: EngineSnapshot | undefined): void {
    const ruleset = this.ruleset;
    const local = this.localPlayerId ? snapshot?.players.find((player) => player.playerId === this.localPlayerId) : undefined;
    const nextCooldowns: number[] = [];
    for (const [index, button] of this.skillButtons.entries()) {
      const abilityId = ruleset?.loadout.abilityIds[index];
      const ability = abilityId ? ruleset?.abilities.find((candidate) => candidate.id === abilityId) : undefined;
      const cooldown = local?.slotCooldownTicks[index] ?? 0;
      const wasCooling = (this.previousSlotCooldowns?.[index] ?? 0) > 0;
      const charging = local?.charging?.slot === index;
      const chargeRatio = charging ? local.charging?.ratio ?? 0 : 0;
      const ratio = ability && ability.cooldownTicks > 0 ? Math.max(0, Math.min(1, cooldown / ability.cooldownTicks)) : 0;
      nextCooldowns[index] = cooldown;
      button.style.setProperty('--skill-color', ability?.color ?? '#6a6760');
      button.style.setProperty('--cooldown-ratio', String(ratio));
      button.style.setProperty('--charge-ratio', String(chargeRatio));
      button.classList.toggle('is-cooling', cooldown > 0);
      button.classList.toggle('is-charging', charging);
      button.classList.toggle('is-unavailable', !ability || Boolean(local && !local.alive));
      button.disabled = !ability || Boolean(local && !local.alive);
      if (ability && local?.alive && wasCooling && cooldown === 0) {
        button.classList.remove('is-ready-flash');
        void button.offsetWidth;
        button.classList.add('is-ready-flash');
      }
      button.title = ability ? `${index + 1} ${ability.name}` : `Slot ${index + 1}`;
      button.setAttribute('aria-label', ability ? `Slot ${index + 1}: ${ability.name}` : `Slot ${index + 1}`);
      button.querySelector('.skill-slot__name')?.replaceChildren(document.createTextNode(ability?.name ?? `Slot ${index + 1}`));
      button.querySelector('.skill-slot__timer')?.replaceChildren(document.createTextNode(cooldown > 0 ? String(cooldown) : ''));
    }
    this.previousSlotCooldowns = snapshot ? nextCooldowns : undefined;
  }

  private updateLocalMechanics(snapshot: EngineSnapshot | undefined): void {
    const local = this.localPlayerId ? snapshot?.players.find((player) => player.playerId === this.localPlayerId) : undefined;
    if (!local) {
      this.localMechanicsRoot.replaceChildren();
      return;
    }
    const chips = [
      ...local.resources.map((resource) =>
        mechanicsChipHtml(resource.name, `${Math.round(resource.value)}/${Math.round(resource.max)}`, resource.color),
      ),
      ...local.statuses.map((status) =>
        mechanicsChipHtml(status.name, status.stacks > 1 ? `${status.stacks}x` : `${Math.ceil(status.remainingTicks / (this.ruleset?.tickRate ?? 30))}s`, status.color),
      ),
    ];
    this.localMechanicsRoot.innerHTML = chips.length > 0 ? chips.join('') : '<span class="mechanic-chip mechanic-chip--empty">No statuses</span>';
  }

  private updateMatchHud(snapshot: EngineSnapshot | undefined): void {
    if (!snapshot) {
      this.matchLine.textContent = 'match idle';
      return;
    }
    const seconds = Math.ceil(snapshot.match.remainingTicks / (this.ruleset?.tickRate ?? 30));
    const scores = snapshot.match.teams.map((team) => `${team.name} ${team.score}`).join(' · ');
    const winner = snapshot.match.winnerTeamId ? snapshot.match.teams.find((team) => team.id === snapshot.match.winnerTeamId)?.name : undefined;
    this.matchLine.textContent = snapshot.match.finished
      ? `${winner ? `${winner} wins` : 'draw'} · ${scores}`
      : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} · ${scores}`;
  }

  private renderTrace(mechanicTraces: MechanicTraceSnapshot[], aiTraces: AiTraceSnapshot[]): void {
    const visible = [
      ...mechanicTraces.map((trace) => ({ tick: trace.tick, type: 'mechanic' as const, trace })),
      ...aiTraces.map((trace) => ({ tick: trace.tick, type: 'ai' as const, trace })),
    ]
      .sort((a, b) => a.tick - b.tick)
      .slice(-18)
      .reverse();
    this.traceRoot.innerHTML =
      visible.length > 0
        ? visible
            .map((entry) =>
              entry.type === 'mechanic'
                ? `<div class="trace-line trace-line--${entry.trace.kind}">${escapeHtml(traceLabel(entry.trace))}</div>`
                : `<div class="trace-line trace-line--ai-${entry.trace.kind}">${escapeHtml(aiTraceLabel(entry.trace))}</div>`,
            )
            .join('')
        : '<div class="trace-line trace-line--empty">No mechanics yet</div>';
  }

  private touchControls(): TouchControlElements {
    return {
      root: requireNode<HTMLElement>('#touch-controls'),
      joystick: requireNode<HTMLElement>('#touch-joystick'),
      joystickKnob: requireNode<HTMLElement>('#touch-joystick-knob'),
      firePad: requireNode<HTMLElement>('#touch-fire'),
      fireKnob: requireNode<HTMLElement>('#touch-fire-knob'),
      skillButtons: this.skillButtons,
    };
  }
}

function loadSessionPeerId(): string {
  const existing = readSessionItem(PEER_ID_STORAGE_KEY);
  if (existing) {
    return existing;
  }
  const peerId = createId('peer');
  writeSessionItem(PEER_ID_STORAGE_KEY, peerId);
  return peerId;
}

function readActiveClientSession(): StoredActiveClientSession | undefined {
  const raw = readSessionItem(ACTIVE_CLIENT_SESSION_KEY);
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredActiveClientSession>;
    if (typeof parsed.roomId !== 'string' || typeof parsed.savedAt !== 'number') {
      removeActiveClientSession();
      return undefined;
    }
    if (Date.now() - parsed.savedAt > ACTIVE_CLIENT_SESSION_TTL_MS) {
      removeActiveClientSession();
      return undefined;
    }
    return { roomId: parsed.roomId, savedAt: parsed.savedAt };
  } catch {
    removeActiveClientSession();
    return undefined;
  }
}

function writeActiveClientSession(session: StoredActiveClientSession): void {
  writeSessionItem(ACTIVE_CLIENT_SESSION_KEY, JSON.stringify(session));
}

function removeActiveClientSession(): void {
  try {
    window.sessionStorage.removeItem(ACTIVE_CLIENT_SESSION_KEY);
  } catch {
    // Storage may be unavailable in private or embedded contexts.
  }
}

function readSessionItem(key: string): string | undefined {
  try {
    return window.sessionStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeSessionItem(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable in private or embedded contexts.
  }
}

function roomIsStale(room: RoomInfo | undefined): boolean {
  return Boolean(room && Date.now() - room.lastHeartbeat > ROOM_STALE_MS);
}

function roomSetupSummary(room: RoomInfo): string {
  const content = `content ${shortHash(room.contentHash)}`;
  if (room.gameId !== ARENA_CLASSIC_GAME_ID) return content;
  const rules = room.rulesetName ?? room.rulesetId;
  return `rules ${rules} · map ${room.mapBundleId} · ${content} · rules ${shortHash(room.rulesetHash)}`;
}

function roomHasOpenSlot(room: RoomInfo): boolean {
  return room.status === 'open' && room.playerCount < room.maxPlayers;
}

const CONTROL_PROFILE_OPTIONS: ReadonlyArray<{ value: UiProfileId; label: string }> = getControlProfileOptions();

const UI_PROFILE_ID_SET: ReadonlySet<UiProfileId> = new Set<UiProfileId>([...BUILTIN_PROFILE_IDS, 'custom']);

function isUiProfileId(value: string): value is UiProfileId {
  return UI_PROFILE_ID_SET.has(value as UiProfileId);
}

function setupPickerHtml(game: GameDescriptor): string {
  const picker = game.setupPicker;
  if (!picker) return '';
  const options = picker.choices.map(({ id, label }) => `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`);
  return `<label class="field" data-setup-for="${escapeHtml(game.id)}" hidden>
    <span>${escapeHtml(picker.label)}</span><select>${options.join('')}</select>
  </label>`;
}

function shellHtml(): string {
  const games = listGameDescriptors();
  return `
    <main class="app-shell">
      <section id="menu-view" class="menu-view">
        <div class="brand">
          <div class="brand__mark"></div>
          <h1>Beat</h1>
        </div>
        <div class="menu-grid">
          <section class="menu-section">
            <h2>Play</h2>
            <label class="field" ${games.length === 1 ? 'hidden' : ''}>
              <span>Game</span>
              <select id="game-select">${games.map(game => `<option value="${escapeHtml(game.id)}">${escapeHtml(game.name)}</option>`).join('')}</select>
            </label>
            <p id="game-description" class="game-description" hidden></p>
            ${games.map(setupPickerHtml).join('')}
            <section id="arena-configuration" class="menu-configuration" aria-label="Current configuration">
              <h2>Current configuration</h2>
              <div id="menu-current-rules" class="menu-current-rules"></div>
              <button id="open-workbench" class="button" type="button">Choose match / experiment</button>
            </section>
            <label class="field">
              <span>Name</span>
              <input id="display-name" value="Player" autocomplete="off" maxlength="24" />
            </label>
            <label class="field">
              <span>Room</span>
              <input id="room-name" value="Beat room" autocomplete="off" maxlength="36" />
            </label>
            <div class="button-grid button-grid--lobby">
              <button id="host-room" class="button button--primary" type="button">Host</button>
              <button id="solo-room" class="button" type="button">Solo</button>
              <button id="lab-room" class="button" type="button">Lab</button>
            </div>
            <div id="menu-status-line" class="menu-status">starting</div>
          </section>
          <div class="menu-library">
            <section class="menu-section room-section">
              <div class="room-section__header">
                <h2>Rooms</h2>
                <button id="refresh-rooms" class="button room-refresh-button" type="button">Refresh</button>
              </div>
              <div id="room-summary" class="room-summary"></div>
              <div id="room-list" class="room-list"></div>
            </section>
            <section class="menu-section replay-library" aria-labelledby="replay-heading">
              <h2 id="replay-heading">Replays</h2>
              <div class="button-grid">
                <button id="watch-replay" class="button" type="button" disabled>Watch last replay</button>
                <button id="export-replay" class="button" type="button" disabled>Export replay</button>
                <button id="import-replay" class="button" type="button">Import replay</button>
                <input id="replay-file" type="file" accept=".beat" aria-label="Replay file" hidden />
              </div>
              <div id="replay-summary" class="room-summary" role="status"></div>
            </section>
            <section class="menu-section">
              ${settingsHtml()}
              ${deviceSessionHtml()}
            </section>
          </div>
        </div>
      </section>

      ${workbenchHtml()}
      <section id="arena-view" class="arena-view" hidden>
        <canvas id="arena" class="arena" aria-label="Beat arena" tabindex="-1"></canvas>
        <div class="hud">
          <div id="status-line">starting</div>
          <div id="match-line">match idle</div>
          <div id="hash-line">rules idle</div>
          <div id="peer-line">peer</div>
          <div id="network-line">net idle</div>
          <div id="local-mechanics" class="local-mechanics"></div>
        </div>
        <div id="arena-hint" class="arena-hint" data-arena-hint hidden></div>
        <div class="arena-actions">
          <label class="control-profile-picker">
            <span class="control-profile-picker__label">Controls</span>
            <select id="control-profile-select" class="control-profile-picker__select" aria-label="Control profile">
              ${CONTROL_PROFILE_OPTIONS.map(
                (option) => `<option value="${option.value}">${option.label}</option>`,
              ).join('')}
            </select>
          </label>
          <button id="leave-room" class="button arena-action-button" type="button">Menu</button>
          <button class="button arena-action-button" type="button" data-wake-lock data-wake-lock-compact aria-label="Keep screen awake" aria-pressed="false">☀</button>
          <button id="export-live-replay" class="button arena-action-button" type="button" disabled>Save replay</button>
        </div>
        <dialog id="match-menu" class="match-menu" aria-labelledby="match-menu-title">
          <h2 id="match-menu-title">Match menu</h2>
          <div class="match-menu__actions">
            <button id="resume-match" class="button" type="button" autofocus>Resume match</button>
            <button id="exit-session" class="button" type="button" hidden>Leave room</button>
            <button id="pass-hosting" class="button button--primary" type="button" hidden>Leave and pass hosting</button>
            <button id="end-match" class="button" type="button">End match for everyone</button>
          </div>
          <p id="match-menu-status" role="status"></p>
        </dialog>
        <dialog id="end-match-dialog" class="match-menu" aria-labelledby="end-match-title">
          <h2 id="end-match-title">End the match for everyone?</h2>
          <form method="dialog" class="match-menu__actions">
            <button type="submit" class="button" autofocus>Cancel</button>
            <button id="confirm-end-match" type="button" class="button button--danger">End match</button>
          </form>
        </dialog>
        <div id="replay-live-status" class="replay-live-status" role="status"></div>
        <section id="replay-controls" class="replay-controls" aria-label="Replay controls" hidden>
          <div class="replay-controls__row">
            <button id="replay-toggle" class="button" type="button" aria-pressed="false">Play replay</button>
            <button id="replay-back" class="button" type="button" aria-label="Previous replay frame">−1 frame</button>
            <button id="replay-forward" class="button" type="button" aria-label="Next replay frame">+1 frame</button>
            <label>Speed <select id="replay-speed" aria-label="Replay speed"><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option></select></label>
            <label><input id="replay-ghost" type="checkbox" checked /> Prediction ghost</label>
          </div>
          <input id="replay-timeline" type="range" min="0" max="0" step="1" value="0" aria-label="Replay position" />
          <div id="replay-time"></div>
          <div id="replay-details" class="room-summary"></div>
        </section>
        <details id="lab-controls" class="lab-controls" open hidden>
          <summary class="lab-controls__title">Lab Bench</summary>
          <div class="lab-controls__body">
            <div class="lab-controls__row">
              <button id="lab-pause" class="button lab-control-button" type="button" aria-pressed="false">Pause</button>
              <button id="lab-reset" class="button lab-control-button" type="button">Reset</button>
              <button id="lab-clear-trace" class="button lab-control-button" type="button">Clear Trace</button>
            </div>
            <div class="lab-controls__row">
              <select id="lab-spawn-select" class="lab-select" aria-label="NPC archetype"></select>
              <button id="lab-spawn" class="button lab-control-button" type="button">Spawn</button>
              <button id="lab-clear-actors" class="button lab-control-button" type="button">Clear Actors</button>
            </div>
          </div>
        </details>
        <div id="skill-bar" class="skill-bar" aria-label="Skill bar">
          <button class="skill-slot" type="button" data-slot="0">
            <span class="skill-slot__cooldown-fill"></span>
            <span class="skill-slot__charge-fill"></span>
            <span class="skill-slot__key">1</span>
            <span class="skill-slot__name">Slot 1</span>
            <span class="skill-slot__timer"></span>
          </button>
          <button class="skill-slot" type="button" data-slot="1">
            <span class="skill-slot__cooldown-fill"></span>
            <span class="skill-slot__charge-fill"></span>
            <span class="skill-slot__key">2</span>
            <span class="skill-slot__name">Slot 2</span>
            <span class="skill-slot__timer"></span>
          </button>
          <button class="skill-slot" type="button" data-slot="2">
            <span class="skill-slot__cooldown-fill"></span>
            <span class="skill-slot__charge-fill"></span>
            <span class="skill-slot__key">3</span>
            <span class="skill-slot__name">Slot 3</span>
            <span class="skill-slot__timer"></span>
          </button>
          <button class="skill-slot" type="button" data-slot="3">
            <span class="skill-slot__cooldown-fill"></span>
            <span class="skill-slot__charge-fill"></span>
            <span class="skill-slot__key">4</span>
            <span class="skill-slot__name">Slot 4</span>
            <span class="skill-slot__timer"></span>
          </button>
        </div>
        <div id="touch-controls" class="touch-controls" aria-hidden="true">
          <div id="touch-joystick" class="touch-pad touch-pad--move">
            <div id="touch-joystick-knob" class="touch-knob"></div>
          </div>
          <div id="touch-fire" class="touch-pad touch-pad--fire">
            <div id="touch-fire-knob" class="touch-knob"></div>
          </div>
        </div>
        <details id="arena-log" class="arena-log">
          <summary>Trace / Log</summary>
          <div class="arena-log__title">Mechanics</div>
          <div id="trace-log" class="trace-log"></div>
          <div class="arena-log__title">Session</div>
          <div id="log" class="log"></div>
        </details>
      </section>
    </main>
  `;
}

function requireNode<T extends Element>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) {
    throw new Error(`missing ${selector}`);
  }
  return node;
}

function readError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function blurActiveElement(): void {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

function shouldPreferEditPath(diagnosticPath: string): boolean {
  return (
    diagnosticPath === '$' ||
    diagnosticPath.startsWith('ability.effect') ||
    diagnosticPath.startsWith('mechanics.trigger') ||
    diagnosticPath.startsWith('objective.')
  );
}

function setControlValue(root: ParentNode, selector: string, value: string): void {
  const control = root.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selector);
  if (control && control.value !== value) {
    control.value = value;
  }
}

function setControlChecked(root: ParentNode, selector: string, checked: boolean): void {
  const control = root.querySelector<HTMLInputElement>(selector);
  if (control) {
    control.checked = checked;
  }
}

function setSelectOptions(root: ParentNode, selector: string, options: Array<{ value: string; label: string }>, selected: string): void {
  const select = root.querySelector<HTMLSelectElement>(selector);
  if (select) {
    replaceOptions(select, options, selected);
  }
}

function replaceOptions(select: HTMLSelectElement, options: Array<{ value: string; label: string }>, selected: string): void {
  const previous = select.value;
  select.replaceChildren(
    ...options.map((option) => {
      const element = document.createElement('option');
      element.value = option.value;
      element.textContent = option.label;
      return element;
    }),
  );
  select.value = options.some((option) => option.value === selected) ? selected : previous;
}

function npcRuntimeConfig(archetype: NpcArchetype, team: string): RuntimeNpcConfig {
  return {
    archetypeId: archetype.id,
    team,
    hpMultiplier: archetype.hpMultiplier,
    speedMultiplier: archetype.speedMultiplier,
    loadoutAbilityIds: archetype.loadout.abilityIds,
    behavior: archetype.behavior,
    casting: archetype.casting,
  };
}
