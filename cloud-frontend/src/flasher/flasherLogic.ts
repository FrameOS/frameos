import {
  MakeLogicType,
  actions,
  afterMount,
  beforeUnmount,
  connect,
  kea,
  listeners,
  path,
  reducers,
  selectors,
} from 'kea'

import { timezoneOptions } from '../../../frontend/src/decorators/timezones'
import {
  askForPortAgain,
  embeddedUsbLogsModel,
  startEmbeddedUsbLogStream,
  stopEmbeddedUsbLogStream,
  usbClear,
  usbProvisionWifi,
  usbRestart,
  usbSet,
  usbStatus,
  type EmbeddedUsbLogStreamState,
} from '../../../frontend/src/models/embeddedUsbLogsModel'
import type { FlashPhase } from '../../../frontend/src/scenes/workspace/embeddedFlashShared'
import {
  flashAndSetUpBoard,
  provisionOverUsb,
  skippedSettingsNotice,
  takeFlashPort,
  updateBoardKeepingSettings,
  type BoardSetup,
  type FlashReporter,
  type ProvisioningCommands,
} from '../../../frontend/src/scenes/workspace/embeddedFlashRun'
import {
  genericReleasePlatform,
  httpFirmwareSource,
  type FirmwareSource,
} from '../../../frontend/src/scenes/workspace/releaseFirmware'
import type { LogType } from '../../../frontend/src/types'
import { FrameSetupError, parseFrameSetupDocument, type FlasherJob } from '../../../frontend/src/utils/flasherBridge'
import { subscriptions } from '../../../frontend/src/utils/keaSubscriptions'
import { DEFAULT_TIMEZONE } from '../../../frontend/src/utils/timezone'
import { webSerialNeedsFlasher, webSerialSupported } from '../../../frontend/src/utils/webSerial'
import { browserTimeZone } from '../lib/browser-time-zone'
import { esp32Panels } from '../lib/generated-devices'
import { bridgeFirmwareSource, listenForBridgeJob, type BridgeConnection } from './bridgeClient'
import {
  countFlashRun,
  sendFlasherEvent,
  type FinishFlashRun,
  type FlashOutcome,
  type FlasherEventProperties,
} from '../../../frontend/src/utils/flasherEvents'
import { cloudStoreRepository } from '../../../frontend/src/utils/cloudStoreRepository'
import { storeScenesOfSamples } from '../components/starterPresets'
import { starterScenesOf, type StarterScene } from '../components/starterScenes'
import { boardLinkPlan } from './boardLink'
import {
  accountFullMessage,
  flasherAccountRoom,
  flasherCloud,
  flasherCloudPageUrl,
  flasherCloudSignedIn,
  flasherCloudSignInUrl,
  flasherNavigation,
  flasherWasJustSentToCloud,
  mintFlasherClaimToken,
  noteFlasherSentToCloud,
  type FlasherAccountRoom,
  type FlasherClaim,
  type FlasherCloud,
} from './cloudLink'
import { flasherLinkHash, parseFlasherLink, type FlasherLink } from './flasherLink'
import { type FlasherLayout, type FlasherSample } from './sampleCatalog'
import {
  FLASHER_SAMPLES_URL,
  flasherSampleGroups,
  storeCoversFromListing,
  withGroupPicked,
  type FlasherSampleGroup,
  type StoreCover,
} from './sampleList'
import {
  CUSTOM_BOARD,
  accountLinkSettings,
  boardFromQuery,
  boardLayouts,
  boardScenePresets,
  defaultScenePreset,
  flasherLayoutGroups,
  pickedSceneCount,
  pickedScenes,
  pickedScenesProblem,
  presetLayoutPicks,
  presetPicks,
  samplesForBoard,
  sceneUploadSeconds,
  scenesForRelease,
  standaloneBoard,
  standaloneBoardKind,
  standaloneMaxScenes,
  standaloneProblem,
  standaloneProvisioning,
  standaloneSceneRoom,
  starterSceneSet,
  withLayoutsPicked,
  type FlasherLayoutGroup,
  type LayoutPicks,
  type PickedScenes,
  type ScenePreset,
  type ScenePresetKey,
  type StandaloneBoardKind,
  type StandaloneChoices,
  type StandaloneSceneRoom,
} from './standalone'

// flash.frameos.net (cloud/docs/flasher.md). Three ways in, one page:
//   standalone  a board for nobody's plane, set up from what is picked here;
//   bridge      a job from the page that opened this window (a backend on
//               plain http, utils/flasherBridge.ts), reported back to it;
//   file        a job from a setup file dropped here.
// The flashing itself is the shared engine (embeddedFlashRun.ts), the same
// code the backend's own buttons run; this logic decides what goes in.

/** What this page's USB session and log lines are filed under. */
export const FLASHER_FRAME_ID = 'flasher'

/** The tool that adds a running board to an account: `?tool=link` opens on it. */
export const LINK_TOOL_ID = 'flasher-link-board'

/** The page's own release pipe (the cloud's, same origin), signed or nothing. */
export function publicFirmwareSource(): FirmwareSource {
  return httpFirmwareSource((url, init) => fetch(url, init), { requireSignature: true })
}

/** The store's public listing, which the flasher's host serves (surfaces.ts). */
const STORE_LISTING_PATH = '/api/store/repository.json'

/** The name a frame gets when none is typed. */
const DEFAULT_NAME = 'FrameOS'

/** How long the choices are quiet before the address says them: a browser
 * refuses a page that writes its address at every letter typed. */
const LINK_WRITE_DELAY_MS = 200

/** Opened by a backend to be handed a frame: nothing is chosen here. */
function openedAsBridge(): boolean {
  // The cloud's own copy takes no job from another page: a session is on it.
  return new URLSearchParams(window.location.search).get('bridge') === '1' && !flasherCloud()?.inside
}

/** The panels a board can be told to have, as console keys. */
function boardPanelKeys(board: string): string[] {
  const preset = standaloneBoard(board)
  if (preset ? !preset.panelSelectable : board !== CUSTOM_BOARD) {
    return []
  }
  return (preset?.panelChoices.length ? preset.panelChoices : esp32Panels).map((panel) => panel.key)
}

/** The layouts a link that names none has: those of its set of scenes, or with
 * scenes ticked by hand those the board starts with. */
function linkLayoutBase(
  preset: ScenePresetKey | null,
  board: string,
  layouts: FlasherLayout[],
  release: string | null
): LayoutPicks {
  return presetLayoutPicks(preset ?? defaultScenePreset(board), board, layouts, release)
}

/** The default among layouts named in a link that does not say which. */
function linkDefaultLayout(base: LayoutPicks, picked: string[]): string {
  return picked.includes(base.worn) ? base.worn : (picked[0] ?? '')
}

export type FlasherMode = 'standalone' | 'bridge' | 'file'

export interface FlasherRunResult {
  kind: 'setup' | 'update' | 'provision'
  ok: boolean
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** This page's address with its choices as they are now (linkHash). */
function addressWith(link: string): { search: string; hash: string } {
  return { search: window.location.search, hash: link ? `#${link}` : '' }
}

const BOARD_ANSWER_TRIES = 20

/** How long the page waits between its tries: one place, which a test shortens. */
export const flasherWaits = { boardAnswerMs: 1500 }

/** After a restart the tools asked for: until the board's console answers. */
async function boardAnswersAgain(): Promise<void> {
  for (let tried = 1; ; tried++) {
    await new Promise((resolve) => window.setTimeout(resolve, flasherWaits.boardAnswerMs))
    try {
      await usbStatus(FLASHER_FRAME_ID)
      return
    } catch (error) {
      if (tried >= BOARD_ANSWER_TRIES) {
        throw error
      }
    }
  }
}

interface FlasherCache {
  stopListening?: () => void
  onHashChange?: () => void
  /** Asks again whether the browser is signed in, when the page is looked at again. */
  onFocus?: () => void
  connection?: BridgeConnection | null
  /** Each picked sample's scenes (and each layout's), fetched once. */
  sampleScenes?: Map<string, Promise<Record<string, unknown>[]>>
  /** Ends the run being counted (flasherEvents.ts countFlashRun). */
  finishRun?: FinishFlashRun
}

// This package runs no kea-typegen (frontend/ does), so the logic type is
// written by hand, as sceneLogic.tsx's is.
export interface flasherLogicValues {
  usbLogsByFrameId: Record<string, LogType[]>
  usbLogStreamStatesByFrameId: Record<string, EmbeddedUsbLogStreamState>
  mode: FlasherMode
  job: FlasherJob | null
  jobFrom: string | null
  waitingForBridge: boolean
  problem: string | null
  board: string
  panel: string
  pins: string
  name: string
  ssid: string
  password: string
  /** The password is readable as it is typed, until it is masked again. */
  passwordShown: boolean
  timeZone: string
  samples: FlasherSample[] | null
  samplesError: string | null
  /** The release the flasher writes ("v2026.11.17"), once its listing is in. */
  release: string | null
  /** What a set holds on that release (standaloneMaxScenes). */
  maxScenes: number
  layouts: FlasherLayout[]
  /** The layouts ticked and the default among them, by their samples' names. */
  layoutPicks: LayoutPicks
  /** Picked in the list: a board picked after it keeps it, if it can wear it. */
  layoutByHand: boolean
  /** What the address says of the layouts, until their list is in to read it by. */
  linkLayouts: Pick<FlasherLink, 'layouts' | 'layout'> | null
  /** The board the page starts with: a `?board=` link's, else "". */
  startBoard: string
  /** The choices as the address says them, after its #. */
  linkHash: string
  storeCovers: Record<string, StoreCover>
  picked: string[]
  preset: ScenePresetKey | null
  /** Picked from the presets: a board picked after it keeps it, if it has it. */
  presetByHand: boolean
  /** The presets the board is offered. */
  presets: ScenePreset[]
  /** How many scenes each preset ticks on this board, by its key. */
  presetCounts: Partial<Record<ScenePresetKey, number>>
  noRoom: string[]
  query: string
  phase: FlashPhase
  message: string | null
  progress: number | null
  lastRun: FlasherRunResult | null
  toolSsid: string
  toolPassword: string
  toolPasswordShown: boolean
  toolBusy: boolean
  toolMessage: string | null
  busy: boolean
  usbSupported: boolean
  usbBlockedHere: boolean
  /** Every zone there is to pick, this browser's among them. */
  timeZones: string[]
  choices: StandaloneChoices
  standaloneIssue: string | null
  boardKind: StandaloneBoardKind
  sceneRoom: StandaloneSceneRoom
  chosenLayouts: FlasherLayout[]
  defaultLayout: FlasherLayout | null
  layoutGroups: FlasherLayoutGroup[]
  /** The samples this board is offered (`samplesForBoard`). */
  boardSamples: FlasherSample[] | null
  chosenScenes: PickedScenes
  scenesIssue: string | null
  uploadSeconds: number
  sampleGroups: FlasherSampleGroup[]
  usbLogs: LogType[]
  boardConnected: boolean
  /** The FrameOS Cloud this copy of the flasher belongs to; null for none. */
  cloud: FlasherCloud | null
  /** What the cloud answered on the flasher's own host; null until it did. */
  cloudAsked: boolean | null
  /** Whether this browser is signed in there; null until it is known. */
  cloudSignedIn: boolean | null
  /** The person's own word on adding the frame to their account; null for none yet. */
  addToCloud: boolean | null
  /** The frame is added to the account: the cloud's own page, and not told otherwise. */
  cloudWanted: boolean
  /** The store's scenes a new frame can start with (starterScenesOf). */
  storeScenes: StarterScene[]
  /** The picked samples as the Scene store has them: what a cloud frame gets. */
  cloudScenes: StarterScene[]
  /** The new frame as the claim code says it. */
  cloudClaim: FlasherClaim
  /** The cloud's copy of this page, with this page's choices. */
  cloudPageUrl: string | null
  /** The cloud's sign-in, which goes on to that copy. */
  cloudSignInUrl: string | null
  /** A board was sent the link to the account in this visit. */
  cloudSent: boolean
  /** The account's frames of how many it may have; null while not known. */
  cloudRoom: FlasherAccountRoom | null
  /** Why no frame can be added to the account now, or null. */
  cloudFull: string | null
  /** The name a board linked without a flash gets in the account. */
  linkName: string
  /** What linking the board read stops at, asked before it goes on (boardLink.ts). */
  linkConfirm: string | null
  /** How linking a board went, or where it is. */
  linkMessage: string | null
  /** The board read last was linked to the account. */
  linkDone: boolean
  /** The tool a link into the page asked for. */
  toolAsked: string | null
}

export interface flasherLogicActions {
  appendUsbLog: (log: LogType) => { log: LogType }
  setMode: (mode: FlasherMode) => { mode: FlasherMode }
  setJob: (job: FlasherJob | null, from: string | null) => { job: FlasherJob | null; from: string | null }
  setWaitingForBridge: (waiting: boolean) => { waiting: boolean }
  setProblem: (problem: string | null) => { problem: string | null }
  openSetupFile: (file: File) => { file: File }
  setBoard: (board: string) => { board: string }
  setPanel: (panel: string) => { panel: string }
  setPins: (pins: string) => { pins: string }
  setName: (name: string) => { name: string }
  setSsid: (ssid: string) => { ssid: string }
  setPassword: (password: string) => { password: string }
  togglePasswordShown: () => { value: true }
  setTimeZone: (timeZone: string) => { timeZone: string }
  loadSamples: () => { value: true }
  loadRelease: () => { value: true }
  setRelease: (release: string | null) => { release: string | null }
  loadStoreCovers: () => { value: true }
  setStoreCovers: (covers: Record<string, StoreCover>) => { covers: Record<string, StoreCover> }
  setSamples: (
    samples: FlasherSample[] | null,
    error: string | null
  ) => {
    samples: FlasherSample[] | null
    error: string | null
  }
  setLayouts: (layouts: FlasherLayout[]) => { layouts: FlasherLayout[] }
  setLayoutPicks: (picks: LayoutPicks, byHand: boolean) => { picks: LayoutPicks; byHand: boolean }
  /** Set the form as an address says; what it does not say, as the page starts. */
  applyLink: (link: FlasherLink) => { link: FlasherLink }
  setLinkLayouts: (link: Pick<FlasherLink, 'layouts' | 'layout'> | null) => {
    link: Pick<FlasherLink, 'layouts' | 'layout'> | null
  }
  writeLink: () => { value: true }
  pickLayouts: (names: string[]) => { names: string[] }
  setDefaultLayout: (name: string) => { name: string }
  togglePicked: (name: string) => { name: string }
  setGroupPicked: (names: string[], picked: boolean) => { names: string[]; picked: boolean }
  applyPreset: (preset: ScenePresetKey, byHand: boolean) => { preset: ScenePresetKey; byHand: boolean }
  setPicks: (
    picked: string[],
    preset: ScenePresetKey | null,
    noRoom: string[]
  ) => { picked: string[]; preset: ScenePresetKey | null; noRoom: string[] }
  setQuery: (query: string) => { query: string }
  setPhase: (phase: FlashPhase) => { phase: FlashPhase }
  setMessage: (message: string | null) => { message: string | null }
  setProgress: (progress: number | null) => { progress: number | null }
  runSetup: () => { value: true }
  runUpdate: () => { value: true }
  runProvision: () => { value: true }
  setLastRun: (result: FlasherRunResult | null) => { result: FlasherRunResult | null }
  connectBoard: () => { value: true }
  disconnectBoard: () => { value: true }
  setToolSsid: (ssid: string) => { ssid: string }
  setToolPassword: (password: string) => { password: string }
  toggleToolPasswordShown: () => { value: true }
  applyToolWifi: () => { value: true }
  restartBoard: () => { value: true }
  setToolBusy: (busy: boolean) => { busy: boolean }
  setToolMessage: (message: string | null) => { message: string | null }
  checkCloudAccount: (move: boolean) => { move: boolean }
  setCloudAsked: (signedIn: boolean) => { signedIn: boolean }
  setAddToCloud: (add: boolean | null) => { add: boolean | null }
  setCloudSent: (sent: boolean) => { sent: boolean }
  loadCloudRoom: () => { value: true }
  setCloudRoom: (room: FlasherAccountRoom | null) => { room: FlasherAccountRoom | null }
  setLinkName: (name: string) => { name: string }
  setLinkConfirm: (confirm: string | null) => { confirm: string | null }
  setLinkMessage: (message: string | null, done?: boolean) => { message: string | null; done: boolean }
  linkBoard: (confirmed: boolean) => { confirmed: boolean }
  setStoreScenes: (scenes: StarterScene[]) => { scenes: StarterScene[] }
}

export type flasherLogicType = MakeLogicType<flasherLogicValues, flasherLogicActions>

export const flasherLogic = kea<flasherLogicType>([
  path(['cloud', 'frontend', 'flasher', 'flasherLogic']),
  connect(() => ({
    values: [embeddedUsbLogsModel, ['usbLogsByFrameId', 'usbLogStreamStatesByFrameId']],
    actions: [embeddedUsbLogsModel, ['appendUsbLog']],
  })),
  actions({
    setMode: (mode: FlasherMode) => ({ mode }),
    setJob: (job: FlasherJob | null, from: string | null) => ({ job, from }),
    setWaitingForBridge: (waiting: boolean) => ({ waiting }),
    setProblem: (problem: string | null) => ({ problem }),
    openSetupFile: (file: File) => ({ file }),
    setBoard: (board: string) => ({ board }),
    setPanel: (panel: string) => ({ panel }),
    setPins: (pins: string) => ({ pins }),
    setName: (name: string) => ({ name }),
    setSsid: (ssid: string) => ({ ssid }),
    setPassword: (password: string) => ({ password }),
    togglePasswordShown: true,
    setTimeZone: (timeZone: string) => ({ timeZone }),
    loadSamples: true,
    loadRelease: true,
    setRelease: (release: string | null) => ({ release }),
    loadStoreCovers: true,
    setStoreCovers: (covers: Record<string, StoreCover>) => ({ covers }),
    setSamples: (samples: FlasherSample[] | null, error: string | null) => ({ samples, error }),
    setLayouts: (layouts: FlasherLayout[]) => ({ layouts }),
    setLayoutPicks: (picks: LayoutPicks, byHand: boolean) => ({ picks, byHand }),
    applyLink: (link: FlasherLink) => ({ link }),
    setLinkLayouts: (link: Pick<FlasherLink, 'layouts' | 'layout'> | null) => ({ link }),
    writeLink: true,
    pickLayouts: (names: string[]) => ({ names }),
    setDefaultLayout: (name: string) => ({ name }),
    togglePicked: (name: string) => ({ name }),
    setGroupPicked: (names: string[], picked: boolean) => ({ names, picked }),
    applyPreset: (preset: ScenePresetKey, byHand: boolean) => ({ preset, byHand }),
    setPicks: (picked: string[], preset: ScenePresetKey | null, noRoom: string[]) => ({ picked, preset, noRoom }),
    setQuery: (query: string) => ({ query }),
    setPhase: (phase: FlashPhase) => ({ phase }),
    setMessage: (message: string | null) => ({ message }),
    setProgress: (progress: number | null) => ({ progress }),
    runSetup: true,
    runUpdate: true,
    runProvision: true,
    setLastRun: (result: FlasherRunResult | null) => ({ result }),
    connectBoard: true,
    disconnectBoard: true,
    setToolSsid: (ssid: string) => ({ ssid }),
    setToolPassword: (password: string) => ({ password }),
    toggleToolPasswordShown: true,
    applyToolWifi: true,
    restartBoard: true,
    setToolBusy: (busy: boolean) => ({ busy }),
    setToolMessage: (message: string | null) => ({ message }),
    checkCloudAccount: (move: boolean) => ({ move }),
    setCloudAsked: (signedIn: boolean) => ({ signedIn }),
    setAddToCloud: (add: boolean | null) => ({ add }),
    setCloudSent: (sent: boolean) => ({ sent }),
    loadCloudRoom: true,
    setCloudRoom: (room: FlasherAccountRoom | null) => ({ room }),
    setLinkName: (name: string) => ({ name }),
    setLinkConfirm: (confirm: string | null) => ({ confirm }),
    setLinkMessage: (message: string | null, done = false) => ({ message, done }),
    linkBoard: (confirmed: boolean) => ({ confirmed }),
    setStoreScenes: (scenes: StarterScene[]) => ({ scenes }),
  }),
  reducers({
    mode: ['standalone' as FlasherMode, { setMode: (_, { mode }) => mode }],
    job: [null as FlasherJob | null, { setJob: (_, { job }) => job }],
    jobFrom: [null as string | null, { setJob: (_, { from }) => from }],
    waitingForBridge: [false, { setWaitingForBridge: (_, { waiting }) => waiting, setJob: () => false }],
    problem: [null as string | null, { setProblem: (_, { problem }) => problem, setJob: () => null }],
    board: ['', { setBoard: (_, { board }) => board }],
    panel: ['', { setPanel: (_, { panel }) => panel, setBoard: () => '' }],
    pins: ['', { setPins: (_, { pins }) => pins }],
    name: [DEFAULT_NAME, { setName: (_, { name }) => name }],
    ssid: ['', { setSsid: (_, { ssid }) => ssid }],
    password: ['', { setPassword: (_, { password }) => password }],
    passwordShown: [false, { togglePasswordShown: (shown) => !shown }],
    timeZone: [DEFAULT_TIMEZONE, { setTimeZone: (_, { timeZone }) => timeZone }],
    samples: [null as FlasherSample[] | null, { setSamples: (_, { samples }) => samples }],
    samplesError: [null as string | null, { setSamples: (_, { error }) => error }],
    release: [null as string | null, { setRelease: (_, { release }) => release }],
    layouts: [[] as FlasherLayout[], { setLayouts: (_, { layouts }) => layouts }],
    layoutPicks: [{ picked: [], worn: '' } as LayoutPicks, { setLayoutPicks: (_, { picks }) => picks }],
    layoutByHand: [false, { setLayoutPicks: (_, { byHand }) => byHand }],
    linkLayouts: [
      null as Pick<FlasherLink, 'layouts' | 'layout'> | null,
      { setLinkLayouts: (_, { link }) => link },
    ],
    storeCovers: [{} as Record<string, StoreCover>, { setStoreCovers: (_, { covers }) => covers }],
    picked: [
      [] as string[],
      {
        setPicks: (_, { picked }) => picked,
        togglePicked: (state, { name }) =>
          state.includes(name) ? state.filter((picked) => picked !== name) : [...state, name],
        setGroupPicked: (state, { names, picked }) => withGroupPicked(state, names, picked),
      },
    ],
    // The preset the picks came from; null once a sample is ticked by hand.
    preset: [
      defaultScenePreset() as ScenePresetKey | null,
      { setPicks: (_, { preset }) => preset, togglePicked: () => null, setGroupPicked: () => null },
    ],
    presetByHand: [false, { applyPreset: (_, { byHand }) => byHand }],
    noRoom: [[] as string[], { setPicks: (_, { noRoom }) => noRoom, togglePicked: () => [], setGroupPicked: () => [] }],
    query: ['', { setQuery: (_, { query }) => query }],
    phase: ['idle' as FlashPhase, { setPhase: (_, { phase }) => phase, setJob: () => 'idle' }],
    message: [null as string | null, { setMessage: (_, { message }) => message, setJob: () => null }],
    progress: [null as number | null, { setProgress: (_, { progress }) => progress }],
    lastRun: [null as FlasherRunResult | null, { setLastRun: (_, { result }) => result, setJob: () => null }],
    toolSsid: ['', { setToolSsid: (_, { ssid }) => ssid }],
    toolPassword: ['', { setToolPassword: (_, { password }) => password }],
    toolPasswordShown: [false, { toggleToolPasswordShown: (shown) => !shown, applyToolWifi: () => false }],
    toolBusy: [false, { setToolBusy: (_, { busy }) => busy }],
    toolMessage: [null as string | null, { setToolMessage: (_, { message }) => message }],
    cloudAsked: [null as boolean | null, { setCloudAsked: (_, { signedIn }) => signedIn }],
    addToCloud: [null as boolean | null, { setAddToCloud: (_, { add }) => add }],
    storeScenes: [[] as StarterScene[], { setStoreScenes: (_, { scenes }) => scenes }],
    cloudSent: [false, { setCloudSent: (_, { sent }) => sent, runSetup: () => false }],
    cloudRoom: [null as FlasherAccountRoom | null, { setCloudRoom: (_, { room }) => room }],
    linkName: ['', { setLinkName: (_, { name }) => name }],
    linkConfirm: [
      null as string | null,
      { setLinkConfirm: (_, { confirm }) => confirm, setLinkName: () => null, disconnectBoard: () => null },
    ],
    linkMessage: [null as string | null, { setLinkMessage: (_, { message }) => message }],
    linkDone: [false, { setLinkMessage: (_, { done }) => done }],
  }),
  selectors({
    busy: [
      (s) => [s.phase, s.toolBusy],
      (phase: FlashPhase, toolBusy: boolean): boolean =>
        toolBusy || phase === 'connecting' || phase === 'preparing' || phase === 'flashing',
    ],
    usbSupported: [() => [], (): boolean => webSerialSupported()],
    usbBlockedHere: [() => [], (): boolean => webSerialNeedsFlasher()],
    timeZones: [
      () => [],
      (): string[] => {
        const zones = timezoneOptions.map((option) => option.value)
        const here = browserTimeZone()
        return here && !zones.includes(here) ? [here, ...zones] : zones
      },
    ],
    choices: [
      (s) => [s.board, s.panel, s.pins, s.name, s.ssid, s.password, s.timeZone],
      (board, panel, pins, name, ssid, password, timeZone): StandaloneChoices => ({
        board,
        panel: panel || standaloneBoard(board)?.defaultPanel || '',
        pins,
        name,
        timeZone,
        // As typed: a network's name may end in a space.
        wifi: ssid.trim() ? { ssid, password } : null,
      }),
    ],
    standaloneIssue: [(s) => [s.choices], (choices: StandaloneChoices): string | null => standaloneProblem(choices)],
    boardKind: [(s) => [s.board], (board: string): StandaloneBoardKind => standaloneBoardKind(board)],
    sceneRoom: [(s) => [s.boardKind], (kind: StandaloneBoardKind): StandaloneSceneRoom => standaloneSceneRoom(kind)],
    // The flasher writes the newest signed release: a set holds what its
    // firmware holds (256 from 2026.11.17), the fewer until the listing is in.
    maxScenes: [(s) => [s.release], (release: string | null): number => standaloneMaxScenes(release)],
    presets: [(s) => [s.board], (board: string): ScenePreset[] => boardScenePresets(board)],
    // The layouts ticked, those the board can wear.
    chosenLayouts: [
      (s) => [s.layouts, s.layoutPicks, s.board, s.release],
      (layouts: FlasherLayout[], picks: LayoutPicks, board: string, release: string | null): FlasherLayout[] =>
        boardLayouts(board, layouts, release).filter((entry) => picks.picked.includes(entry.name)),
    ],
    // The one every scene wears; null for none.
    defaultLayout: [
      (s) => [s.chosenLayouts, s.layoutPicks],
      (chosen: FlasherLayout[], { worn }: LayoutPicks): FlasherLayout | null =>
        worn ? (chosen.find((entry) => entry.name === worn) ?? chosen[0] ?? null) : null,
    ],
    layoutGroups: [
      (s) => [s.layouts, s.board, s.release],
      (layouts: FlasherLayout[], board: string, release: string | null): FlasherLayoutGroup[] =>
        flasherLayoutGroups(board, layouts, release),
    ],
    // The samples this board is offered: a scene that records goes only on a
    // board with a microphone. The list, the presets and what is sent all read
    // these, so a pick kept from another board does not go to this one.
    boardSamples: [
      (s) => [s.samples, s.boardKind],
      (samples: FlasherSample[] | null, kind: StandaloneBoardKind): FlasherSample[] | null =>
        samples ? samplesForBoard(samples, kind) : null,
    ],
    chosenScenes: [
      (s) => [s.boardSamples, s.picked, s.chosenLayouts],
      (samples: FlasherSample[] | null, picked: string[], layouts: FlasherLayout[]): PickedScenes =>
        pickedScenes(samples ?? [], picked, layouts),
    ],
    // As applyPreset ticks them, the room of the set's layouts kept.
    presetCounts: [
      (s) => [
        s.presets,
        s.boardSamples,
        s.boardKind,
        s.maxScenes,
        s.board,
        s.layouts,
        s.release,
        s.layoutByHand,
        s.chosenLayouts,
      ],
      (
        presets: ScenePreset[],
        samples: FlasherSample[] | null,
        kind: StandaloneBoardKind,
        maxScenes: number,
        board: string,
        layouts: FlasherLayout[],
        release: string | null,
        layoutByHand: boolean,
        chosenLayouts: FlasherLayout[]
      ): Partial<Record<ScenePresetKey, number>> =>
        Object.fromEntries(
          presets.map(({ key }) => {
            const names = presetLayoutPicks(key, board, layouts, release).picked
            const worn = layoutByHand ? chosenLayouts : layouts.filter((layout) => names.includes(layout.name))
            const { picked } = presetPicks(key, samples ?? [], kind, maxScenes, board, worn)
            return [key, pickedScenes(samples ?? [], picked).scenes]
          })
        ),
    ],
    scenesIssue: [
      (s) => [s.chosenScenes, s.boardKind, s.boardSamples, s.maxScenes],
      (
        chosen: PickedScenes,
        kind: StandaloneBoardKind,
        samples: FlasherSample[] | null,
        maxScenes: number
      ): string | null => pickedScenesProblem(chosen, kind, samples, maxScenes),
    ],
    uploadSeconds: [
      (s) => [s.chosenScenes, s.sceneRoom],
      (chosen: PickedScenes, room: StandaloneSceneRoom): number =>
        sceneUploadSeconds(chosen.bytes, pickedSceneCount(chosen), room.flashSize),
    ],
    sampleGroups: [
      (s) => [s.boardSamples, s.picked, s.storeCovers, s.query],
      (samples: FlasherSample[] | null, picked: string[], covers: Record<string, StoreCover>, query: string) =>
        flasherSampleGroups(samples, picked, covers, query),
    ],
    startBoard: [() => [], (): string => boardFromQuery(window.location.search) ?? ''],
    // Only what was changed, never the Wi-Fi (flasherLink.ts).
    linkHash: [
      (s) => [
        s.startBoard,
        s.choices,
        s.preset,
        s.presetByHand,
        s.picked,
        s.samples,
        s.layouts,
        s.release,
        s.chosenLayouts,
        s.defaultLayout,
        s.linkLayouts,
        s.addToCloud,
      ],
      (
        startBoard: string,
        { board, panel, pins, name, timeZone }: StandaloneChoices,
        preset: ScenePresetKey | null,
        presetByHand: boolean,
        picked: string[],
        samples: FlasherSample[] | null,
        layouts: FlasherLayout[],
        release: string | null,
        chosenLayouts: FlasherLayout[],
        defaultLayout: FlasherLayout | null,
        linkLayouts: Pick<FlasherLink, 'layouts' | 'layout'> | null,
        addToCloud: boolean | null
      ): string => {
        const link: FlasherLink = {}
        if (addToCloud !== null) {
          link.cloud = addToCloud ? '1' : '0'
        }
        if (board !== startBoard) {
          link.board = board
        }
        if (panel !== (standaloneBoard(board)?.defaultPanel ?? '') && boardPanelKeys(board).includes(panel)) {
          link.panel = panel
        }
        if (board === CUSTOM_BOARD && pins.trim()) {
          link.pins = pins
        }
        if (name !== DEFAULT_NAME) {
          link.name = name
        }
        if (timeZone && timeZone !== (browserTimeZone() ?? DEFAULT_TIMEZONE)) {
          link.timeZone = timeZone
        }
        if (preset === null) {
          // In the list's order, once it is in.
          link.scenes = samples
            ? samples.filter((sample) => !sample.store && picked.includes(sample.name)).map((sample) => sample.name)
            : picked
        } else if (presetByHand && preset !== defaultScenePreset(board)) {
          link.preset = preset
        }
        if (linkLayouts || layouts.length === 0) {
          return flasherLinkHash({ ...link, ...linkLayouts })
        }
        const base = linkLayoutBase(preset, board, layouts, release)
        const names = chosenLayouts.map((layout) => layout.name)
        const same = names.length === base.picked.length && names.every((layout) => base.picked.includes(layout))
        if (!same) {
          link.layouts = names
        }
        const worn = defaultLayout?.name ?? ''
        if (worn !== (same ? base.worn : linkDefaultLayout(base, names))) {
          link.layout = worn
        }
        return flasherLinkHash(link)
      },
    ],
    // The cloud's own page, or the flasher's host, whose shell names the cloud.
    cloud: [() => [], (): FlasherCloud | null => flasherCloud()],
    // The cloud's own page is served to someone signed in; the flasher's host
    // knows what the cloud answered.
    cloudSignedIn: [
      (s) => [s.cloud, s.cloudAsked],
      (cloud: FlasherCloud | null, asked: boolean | null): boolean | null => (cloud?.inside ? true : asked),
    ],
    // Added to the account unless told otherwise: whoever is signed in and
    // flashes a board in the cloud expects to find it there. Only the cloud's
    // own page can: the flasher's host has no session to add one with.
    cloudWanted: [
      (s) => [s.cloud, s.addToCloud, s.mode],
      (cloud: FlasherCloud | null, add: boolean | null, mode: FlasherMode): boolean =>
        mode === 'standalone' && cloud !== null && cloud.inside && add !== false,
    ],
    cloudScenes: [
      (s) => [s.chosenScenes, s.storeScenes],
      (chosen: PickedScenes, storeScenes: StarterScene[]): StarterScene[] =>
        storeScenesOfSamples(chosen.samples, storeScenes),
    ],
    cloudClaim: [
      (s) => [s.choices, s.cloudScenes],
      ({ name, timeZone }: StandaloneChoices, scenes: StarterScene[]): FlasherClaim => ({
        name: name.trim() || DEFAULT_NAME,
        timeZone,
        sceneIds: scenes.map((scene) => scene.id),
      }),
    ],
    // With the choices as they stand now: the address is written a moment late.
    cloudPageUrl: [
      (s) => [s.cloud, s.linkHash],
      (cloud: FlasherCloud | null, link: string): string | null =>
        cloud && !cloud.inside ? flasherCloudPageUrl(cloud.url, addressWith(link)) : null,
    ],
    cloudSignInUrl: [
      (s) => [s.cloud, s.linkHash],
      (cloud: FlasherCloud | null, link: string): string | null =>
        cloud && !cloud.inside ? flasherCloudSignInUrl(cloud.url, addressWith(link)) : null,
    ],
    cloudFull: [(s) => [s.cloudRoom], (room: FlasherAccountRoom | null): string | null => accountFullMessage(room)],
    toolAsked: [() => [], (): string | null => new URLSearchParams(window.location.search).get('tool')],
    usbLogs: [
      (s) => [s.usbLogsByFrameId],
      (logs: Record<string, LogType[]>): LogType[] => logs[FLASHER_FRAME_ID] ?? [],
    ],
    boardConnected: [
      (s) => [s.usbLogStreamStatesByFrameId],
      (states: Record<string, EmbeddedUsbLogStreamState>): boolean => states[FLASHER_FRAME_ID]?.status === 'streaming',
    ],
  }),
  subscriptions(({ actions }) => ({
    linkHash: () => actions.writeLink(),
  })),
  listeners(({ actions, values, cache }) => {
    const state = cache as FlasherCache

    // Every status change also goes to the page that sent the job.
    const reporter = (): FlashReporter => ({
      frameId: FLASHER_FRAME_ID,
      setPhase: (phase) => {
        actions.setPhase(phase)
        state.connection?.status(phase, values.message, values.progress)
      },
      setProgress: (progress) => {
        actions.setProgress(progress)
        state.connection?.status(values.phase, values.message, progress)
      },
      setMessage: (message) => {
        actions.setMessage(message)
        state.connection?.status(values.phase, message, values.progress)
      },
      askForPort: (message) => askForPortAgain(FLASHER_FRAME_ID, message),
    })

    const firmware = (): FirmwareSource =>
      values.mode === 'bridge' && state.connection ? bridgeFirmwareSource(state.connection) : publicFirmwareSource()

    // What happens after any run that left the board on a port: its log
    // stream, so the tools below work and (on a bridge) the opener's Logs
    // panel keeps getting the board's lines.
    const keepListening = async (port: SerialPort): Promise<void> => {
      await startEmbeddedUsbLogStream(FLASHER_FRAME_ID, port)
    }

    // A picked sample's scenes, fetched once (build.mjs writes one file each).
    const sampleScenes = (sample: Pick<FlasherSample, 'file' | 'title'>): Promise<Record<string, unknown>[]> => {
      state.sampleScenes ??= new Map()
      let scenes = state.sampleScenes.get(sample.file)
      if (!scenes) {
        scenes = fetch(`${FLASHER_SAMPLES_URL}${encodeURIComponent(sample.file)}`).then(async (response) => {
          if (!response.ok) {
            throw new Error(`Could not fetch the scenes of ${sample.title} (HTTP ${response.status}).`)
          }
          const json: unknown = await response.json()
          if (!Array.isArray(json)) {
            throw new Error(`The scenes of ${sample.title} are not a list.`)
          }
          return json as Record<string, unknown>[]
        })
        scenes.catch(() => state.sampleScenes?.delete(sample.file))
        state.sampleScenes.set(sample.file, scenes)
      }
      return scenes
    }

    // What a run is counted with: the board and how many scenes, never a
    // name, a network or an address.
    const runFacts = (kind: FlasherRunResult['kind']): FlasherEventProperties => {
      const job = values.job
      if (job) {
        const settings = job.setup.provisioning.settings
        return {
          kind,
          mode: values.mode,
          board: settings.find((setting) => setting.key === 'hardware')?.value,
          panel: settings.find((setting) => setting.key === 'panel')?.value,
          platform: job.setup.provisioning.platform,
          scenes: job.setup.scenes.length,
        }
      }
      if (kind !== 'setup') {
        return { kind, mode: values.mode }
      }
      const panelPicked = values.board === CUSTOM_BOARD || standaloneBoard(values.board)?.panelSelectable
      return {
        kind,
        mode: values.mode,
        board: values.board || undefined,
        panel: panelPicked ? values.choices.panel || undefined : undefined,
        preset: values.preset ?? 'hand',
        scenes: values.cloudWanted ? values.cloudScenes.length : values.chosenScenes.scenes,
        // Nothing of a cloud frame's scenes goes over the cable.
        scene_bytes: values.cloudWanted ? 0 : values.chosenScenes.bytes,
        // Added to an account or not: never which.
        cloud: values.cloudWanted,
      }
    }

    const started = (kind: FlasherRunResult['kind']): void => {
      state.finishRun = countFlashRun(runFacts(kind))
    }

    const finish = (
      kind: FlasherRunResult['kind'],
      outcome: FlashOutcome,
      found: FlasherEventProperties = {}
    ): void => {
      if (outcome !== 'cancelled') {
        actions.setLastRun({ kind, ok: outcome === 'done' })
      }
      state.connection?.send({ type: 'finished', outcome, message: values.message })
      const finishRun = state.finishRun
      state.finishRun = undefined
      if (finishRun) {
        finishRun(outcome, found)
      } else {
        sendFlasherEvent('flasher flash finished', { kind, mode: values.mode, outcome, ...found })
      }
    }

    // The layouts the address names, once there is a list to read them by.
    const applyLinkLayouts = (): void => {
      const link = values.linkLayouts
      if (!link || values.layouts.length === 0) {
        return
      }
      const base = linkLayoutBase(values.preset, values.board, values.layouts, values.release)
      const picked = link.layouts ?? base.picked
      const worn = link.layout ?? (link.layouts ? linkDefaultLayout(base, picked) : base.worn)
      actions.setLayoutPicks({ picked, worn }, link.layouts !== undefined || link.layout !== undefined)
      actions.setLinkLayouts(null)
    }

    return {
      applyLink: ({ link }) => {
        const { board, panel, pins, name, timeZone, preset, scenes, layouts, layout, cloud } = link
        actions.setAddToCloud(cloud === '1' ? true : cloud === '0' ? false : null)
        actions.setLinkLayouts(null)
        actions.setLayoutPicks({ picked: [], worn: '' }, false)
        const known = board !== undefined && (!board || board === CUSTOM_BOARD || standaloneBoard(board) !== null)
        actions.setBoard(known ? board : values.startBoard)
        actions.setPanel(panel && boardPanelKeys(values.board).includes(panel) ? panel : '')
        actions.setPins(pins ?? '')
        actions.setName(name ?? DEFAULT_NAME)
        actions.setTimeZone(
          timeZone && values.timeZones.includes(timeZone) ? timeZone : (browserTimeZone() ?? DEFAULT_TIMEZONE)
        )
        if (scenes) {
          actions.setPicks(scenes, null, [])
        } else {
          const picked = values.presets.find((option) => option.key === preset)?.key
          actions.applyPreset(picked ?? defaultScenePreset(values.board), picked !== undefined)
        }
        if (scenes || layouts || layout !== undefined) {
          actions.setLinkLayouts({
            ...(layouts ? { layouts } : {}),
            ...(layout !== undefined ? { layout } : {}),
          })
          applyLinkLayouts()
        }
      },
      writeLink: async (_, breakpoint) => {
        await breakpoint(LINK_WRITE_DELAY_MS)
        const hash = values.linkHash ? `#${values.linkHash}` : ''
        if (openedAsBridge() || window.location.hash === hash) {
          return
        }
        // Replaced, not pushed: Back leaves the page, it does not undo a letter.
        window.history.replaceState(
          window.history.state,
          '',
          `${window.location.pathname}${window.location.search}${hash}`
        )
      },
      appendUsbLog: ({ log }) => {
        if (state.connection && String(log.frame_id) === FLASHER_FRAME_ID) {
          state.connection.send({ type: 'log', line: log.line })
        }
      },
      openSetupFile: async ({ file }) => {
        actions.setProblem(null)
        try {
          if (file.size > 16 * 1024 * 1024) {
            throw new FrameSetupError('This file is too big to be a FrameOS setup file.')
          }
          const setup = parseFrameSetupDocument(JSON.parse(await file.text()))
          actions.setMode('file')
          // A file may meet a board that is blank or one that already runs
          // FrameOS: both buttons, and either sends the frame's Wi-Fi.
          actions.setJob({ kind: 'setup', setup, withWifi: true }, file.name)
        } catch (error) {
          actions.setProblem(
            error instanceof SyntaxError ? 'This is not a FrameOS setup file (it is not JSON).' : errorDetail(error)
          )
        }
      },
      loadSamples: async () => {
        try {
          const response = await fetch(`${FLASHER_SAMPLES_URL}index.json`)
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`)
          }
          const index = (await response.json()) as { samples?: FlasherSample[]; layouts?: FlasherLayout[] }
          actions.setLayouts(Array.isArray(index.layouts) ? index.layouts : [])
          actions.setSamples(Array.isArray(index.samples) ? index.samples : [], null)
        } catch (error) {
          actions.setSamples(null, `Could not load the scenes to start with (${errorDetail(error)}).`)
        }
      },
      loadRelease: async () => {
        // The release the flasher writes, for how many scenes its firmware
        // holds. Without it the fewer: the engine looks it up again to flash.
        try {
          const listing = await publicFirmwareSource().listing()
          actions.setRelease(typeof listing.release === 'string' && listing.release ? listing.release : null)
        } catch {
          // The fewer scenes, as before the listing.
        }
      },
      setRelease: () => {
        // A preset is ticked again for the scenes the release holds, and its
        // layouts for those this release runs (`chosenLayouts` leaves the
        // others out of a set ticked by hand).
        if (values.preset !== null && values.samples) {
          actions.applyPreset(values.preset, values.presetByHand)
        }
      },
      loadStoreCovers: async () => {
        // Thumbnails only: without the listing the list is as it was.
        try {
          const response = await fetch(STORE_LISTING_PATH)
          if (response.ok) {
            const listing: unknown = await response.json()
            actions.setStoreCovers(
              storeCoversFromListing(listing, new URL(STORE_LISTING_PATH, window.location.origin).href)
            )
            // And the scenes themselves, for a frame added to an account:
            // it gets the store's, by id (starterPresets.ts).
            actions.setStoreScenes(
              starterScenesOf(
                cloudStoreRepository(
                  'flasher',
                  STORE_LISTING_PATH,
                  listing as Parameters<typeof cloudStoreRepository>[2]
                ).templates ?? []
              )
            )
          }
        } catch {
          // No covers.
        }
      },
      setSamples: () => {
        // Scenes the address names are ticked before the list is in.
        if (values.preset !== null) {
          actions.applyPreset(values.preset, values.presetByHand)
        }
      },
      setBoard: ({ board }) => {
        // Layouts follow the board too: the set's on it (applyPreset), or the
        // board's own when the scenes were ticked by hand, unless some were
        // ticked that this board can wear.
        if (!values.layoutByHand || values.chosenLayouts.length === 0) {
          actions.setLayoutPicks(presetLayoutPicks(values.preset, board, values.layouts, values.release), false)
        }
        // Picks a preset made follow the board (what fits its panel and its
        // room), and the preset is the board's own ("Best for Sticky") unless
        // another was picked that this board has too; scenes ticked by hand stay.
        if (values.preset !== null) {
          const keep = values.presetByHand && values.presets.some((option) => option.key === values.preset)
          actions.applyPreset(keep ? values.preset : defaultScenePreset(board), keep)
        }
      },
      setLayouts: ({ layouts }) => {
        if (values.linkLayouts) {
          applyLinkLayouts()
        } else if (!values.layoutByHand) {
          actions.setLayoutPicks(presetLayoutPicks(values.preset, values.board, layouts, values.release), false)
        }
      },
      pickLayouts: ({ names }) => {
        const shown = {
          picked: values.chosenLayouts.map((layout) => layout.name),
          worn: values.defaultLayout?.name ?? '',
        }
        actions.setLayoutPicks(withLayoutsPicked(shown, names), true)
      },
      setDefaultLayout: ({ name }) => {
        actions.setLayoutPicks({ picked: values.chosenLayouts.map((layout) => layout.name), worn: name }, true)
      },
      applyPreset: ({ preset }) => {
        // The set's layouts first, unless layouts were ticked by hand: the
        // scenes fill the room they leave.
        if (!values.layoutByHand) {
          actions.setLayoutPicks(presetLayoutPicks(preset, values.board, values.layouts, values.release), false)
        }
        const { picked, noRoom } = presetPicks(
          preset,
          values.boardSamples ?? [],
          values.boardKind,
          values.maxScenes,
          values.board,
          values.chosenLayouts
        )
        actions.setPicks(picked, preset, noRoom)
      },
      runSetup: async () => {
        // In the click: the port prompt is the engine's first await.
        const job = values.job
        let plan: ProvisioningCommands
        let scenes: () => Promise<unknown[]>
        let chipPlatform = 'esp32-s3-generic'
        let configuredPlatform = 'esp32-s3-generic'
        let configuredFlashSize: string | null = null
        let sentToCloud = false
        let lateSettings: BoardSetup['lateSettings']
        if (job) {
          plan = job.setup.provisioning
          scenes = async () => job.setup.scenes
          chipPlatform = genericReleasePlatform(job.setup.provisioning.platform)
          configuredPlatform = job.setup.provisioning.releasePlatform || chipPlatform
          configuredFlashSize = job.setup.provisioning.releaseFlashSize
        } else {
          if (values.standaloneIssue) {
            actions.setMessage(values.standaloneIssue)
            actions.setPhase('error')
            return
          }
          if (values.scenesIssue) {
            actions.setMessage(values.scenesIssue)
            actions.setPhase('error')
            return
          }
          // For an account: the link to it, and neither scenes nor a layout
          // over the cable. The cloud installs the store's scenes as the
          // frame enrolls, and what they wear is the account's.
          const enrollUrl = values.cloudWanted ? values.cloud?.enrollUrl ?? null : null
          const account = enrollUrl !== null
          sentToCloud = account
          if (enrollUrl) {
            // The claim code is single use: made once the firmware is on the
            // board and it answers, so a flash that failed spends none.
            const claim = values.cloudClaim
            lateSettings = async () => accountLinkSettings(enrollUrl, await mintFlasherClaimToken(claim))
          }
          const layouts = account ? [] : values.chosenLayouts
          const worn = account ? null : values.defaultLayout
          plan = standaloneProvisioning(values.choices, worn)
          // The board's chip picks the image: the S3's, or an ESP32-S31's own.
          chipPlatform = genericReleasePlatform(standaloneBoard(values.choices.board)?.platform ?? 'esp32-s3')
          configuredPlatform = chipPlatform
          const kind = values.boardKind
          // Fetched now, without waiting: the port prompt must stay the
          // click's first await. The engine asks for them after the flash.
          const fetched = Promise.all((account ? [] : values.chosenScenes.samples).map((sample) => sampleScenes(sample)))
          fetched.catch(() => undefined)
          const layoutsFetched = Promise.all(layouts.map((layout) => sampleScenes(layout)))
          layoutsFetched.catch(() => undefined)
          // As the release being written reads them (a scene that is one app
          // is its graph to a firmware from before `app`).
          const release = values.release
          scenes = account
            ? async () => []
            : async () =>
                scenesForRelease(starterSceneSet(await fetched, kind, (await layoutsFetched).flat(), worn?.id), release)
        }
        started('setup')
        const connection = state.connection
        const outcome = await flashAndSetUpBoard(reporter(), {
          firmware: firmware(),
          chipPlatform,
          configuredPlatform,
          configuredFlashSize,
          plan,
          lateSettings,
          scenes,
          onFlashSizeDetected:
            connection && values.mode === 'bridge'
              ? async (flashSize) => connection.send({ type: 'flash-size', flashSize })
              : undefined,
          onScenesUploaded:
            connection && values.mode === 'bridge'
              ? async () => connection.send({ type: 'scenes-uploaded' })
              : undefined,
        })
        if (outcome.status === 'done') {
          const notice = skippedSettingsNotice(outcome.skipped)
          if (notice) {
            actions.setToolMessage(notice)
          }
        }
        if (sentToCloud && outcome.status === 'done') {
          actions.setCloudSent(true)
        }
        finish(
          'setup',
          outcome.status,
          outcome.status === 'done' ? { platform: outcome.platform, flash_size: outcome.detectedFlashSize } : {}
        )
        if (outcome.status === 'done' || outcome.status === 'written') {
          await keepListening(outcome.port)
        }
      },
      checkCloudAccount: async ({ move }) => {
        const cloud = values.cloud
        if (!cloud || cloud.inside || values.mode !== 'standalone') {
          return
        }
        const signedIn = await flasherCloudSignedIn(cloud.url)
        // No answer says nothing new: only the first time is it a no.
        if (signedIn !== null || values.cloudAsked === null) {
          actions.setCloudAsked(signedIn ?? false)
        }
        // Signed in: the cloud's own copy of this page is where a frame is
        // added to the account, with the workspace around it. Only as the
        // page opens: later the person has typed things an address cannot
        // carry (the Wi-Fi), and the page offers the way there instead.
        if (signedIn && move && !values.busy && values.mode === 'standalone' && !flasherWasJustSentToCloud()) {
          noteFlasherSentToCloud()
          flasherNavigation.replace(
            flasherCloudPageUrl(cloud.url, { search: window.location.search, hash: window.location.hash })
          )
        }
      },
      loadCloudRoom: async () => {
        if (values.cloud?.inside) {
          actions.setCloudRoom(await flasherAccountRoom())
        }
      },
      // One more frame in the account, once it enrolls: asked again then.
      setCloudSent: ({ sent }) => {
        if (sent) {
          actions.loadCloudRoom()
        }
      },
      linkBoard: async ({ confirmed }) => {
        const cloud = values.cloud
        if (!cloud?.inside || !cloud.enrollUrl) {
          return
        }
        if (values.cloudFull) {
          actions.setLinkMessage(values.cloudFull)
          return
        }
        const enrollUrl = cloud.enrollUrl
        actions.setToolBusy(true)
        actions.setLinkMessage(null)
        let outcome: FlashOutcome = 'failed'
        try {
          // What the board says it is: nothing is sent to one that should not be.
          const status = await usbStatus(FLASHER_FRAME_ID, { promptIfNeeded: true })
          const plan = boardLinkPlan(status, enrollUrl)
          if (plan.kind === 'refused') {
            actions.setLinkConfirm(null)
            actions.setLinkMessage(plan.message)
            return
          }
          if (plan.confirm && !confirmed) {
            outcome = 'cancelled'
            actions.setLinkConfirm(plan.confirm)
            return
          }
          actions.setLinkConfirm(null)
          const name = values.linkName.trim() || values.choices.name.trim() || DEFAULT_NAME
          const usb = { promptIfNeeded: true }
          if (plan.restart) {
            // The board reads who holds it as it boots, and a claim code is
            // spent by the first try to use it: so it leaves its backend and
            // restarts first, and is given the code once it answers again.
            for (const key of plan.clear) {
              await usbClear(FLASHER_FRAME_ID, key, usb)
            }
            for (const setting of plan.set) {
              await usbSet(FLASHER_FRAME_ID, setting.key, setting.value, usb)
            }
            actions.setLinkMessage('The board is restarting without its backend…')
            await usbRestart(FLASHER_FRAME_ID, usb)
            await boardAnswersAgain()
          }
          // No scenes on the code: the board keeps its own, and the account
          // offers to take them in.
          const token = await mintFlasherClaimToken({ name, timeZone: browserTimeZone() ?? null, sceneIds: [] })
          for (const setting of accountLinkSettings(enrollUrl, token)) {
            await usbSet(FLASHER_FRAME_ID, setting.key, setting.value, usb)
          }
          outcome = 'done'
          // One more frame in the account, once it enrolls. Not the flash
          // form's "sent" note: nothing was flashed.
          actions.loadCloudRoom()
          actions.setLinkMessage(
            `The board is “${name}” in your FrameOS Cloud account from its next connection: it shows up under Frames in a moment.` +
              (plan.noWifi ? ' It has no Wi-Fi network yet: give it one below.' : ''),
            true
          )
        } catch (error) {
          actions.setLinkMessage(`Could not link the board: ${errorDetail(error)}`)
        } finally {
          actions.setToolBusy(false)
          sendFlasherEvent('flasher tool used', { tool: 'link', outcome })
        }
      },
      runUpdate: async () => {
        const job = values.job
        started('update')
        const outcome = await updateBoardKeepingSettings(reporter(), {
          firmware: firmware(),
          knownChip: job?.setup.provisioning.platform.startsWith('esp32') ? job.setup.provisioning.platform : undefined,
          fallbackPlatform: async () =>
            job?.setup.provisioning.releasePlatform ||
            genericReleasePlatform(job?.setup.provisioning.platform ?? 'esp32-s3'),
          scenes: job?.pushScenes ? job.setup.scenes : null,
        })
        finish('update', outcome.status)
        if (outcome.status === 'done' || outcome.status === 'written') {
          await keepListening(outcome.port)
        }
      },
      runProvision: async () => {
        const job = values.job
        if (!job) {
          return
        }
        started('provision')
        const report = reporter()
        report.setPhase('connecting')
        report.setMessage('Choose the board’s port in the browser’s prompt.')
        let port: SerialPort | null = null
        try {
          port = await takeFlashPort(FLASHER_FRAME_ID)
          if (!port) {
            report.setPhase('idle')
            report.setMessage(null)
            finish('provision', 'cancelled')
            return
          }
          report.setPhase('preparing')
          const plan = job.setup.provisioning
          const { skipped } = await provisionOverUsb(FLASHER_FRAME_ID, plan, port, report.setMessage)
          const sent = plan.settings.length - skipped.length
          const wifi = job.withWifi ? plan.wifi : null
          if (wifi) {
            report.setMessage(`Sent ${sent} settings. The board is restarting and joining ${wifi.ssid}.`)
            await usbProvisionWifi(FLASHER_FRAME_ID, wifi.ssid, wifi.password, { port, keepOpen: true })
          } else {
            report.setMessage(`Sent ${sent} settings. The board is restarting to use them.`)
            await usbRestart(FLASHER_FRAME_ID, { port, keepOpen: true })
          }
          const notice = skippedSettingsNotice(skipped)
          report.setPhase('done')
          report.setMessage(
            `Sent ${sent} settings. The board restarted${wifi ? ` and is joining ${wifi.ssid}` : ' with them'}.${
              notice ? ` ${notice}` : ''
            }`
          )
          finish('provision', 'done')
        } catch (error) {
          const detail = errorDetail(error)
          if (/No port selected|NotFoundError/i.test(detail)) {
            report.setPhase('idle')
            report.setMessage(null)
            finish('provision', 'cancelled')
            return
          }
          report.setPhase('error')
          report.setMessage(`Could not send the settings: ${detail}`)
          finish('provision', 'failed')
        }
      },
      connectBoard: async () => {
        actions.setToolMessage(null)
        sendFlasherEvent('flasher tool used', { tool: 'connect' })
        await startEmbeddedUsbLogStream(FLASHER_FRAME_ID)
      },
      disconnectBoard: async () => {
        await stopEmbeddedUsbLogStream(FLASHER_FRAME_ID)
      },
      applyToolWifi: async () => {
        const ssid = values.toolSsid
        if (!ssid.trim()) {
          actions.setToolMessage('Enter the Wi-Fi network’s name first.')
          return
        }
        actions.setToolBusy(true)
        actions.setToolMessage(null)
        try {
          await usbProvisionWifi(FLASHER_FRAME_ID, ssid, values.toolPassword, { promptIfNeeded: true })
          // Once the board has it: a reducer on this action runs before this
          // listener, and the board was given no password.
          actions.setToolPassword('')
          actions.setToolMessage(`Wi-Fi saved. The board restarted and is joining “${ssid}”.`)
          sendFlasherEvent('flasher tool used', { tool: 'wifi', outcome: 'done' })
        } catch (error) {
          actions.setToolMessage(`Could not set the Wi-Fi: ${errorDetail(error)}`)
          sendFlasherEvent('flasher tool used', { tool: 'wifi', outcome: 'failed' })
        } finally {
          actions.setToolBusy(false)
        }
      },
      restartBoard: async () => {
        actions.setToolBusy(true)
        actions.setToolMessage(null)
        try {
          await usbRestart(FLASHER_FRAME_ID, { promptIfNeeded: true })
          actions.setToolMessage('The board is restarting.')
          sendFlasherEvent('flasher tool used', { tool: 'restart', outcome: 'done' })
        } catch (error) {
          actions.setToolMessage(`Could not restart the board: ${errorDetail(error)}`)
          sendFlasherEvent('flasher tool used', { tool: 'restart', outcome: 'failed' })
        } finally {
          actions.setToolBusy(false)
        }
      },
    }
  }),
  afterMount(({ actions, values, cache }) => {
    const state = cache as FlasherCache
    const bridge = openedAsBridge()
    actions.applyLink(bridge ? {} : parseFlasherLink(window.location.hash))
    if (!bridge) {
      // Another link pasted over this one: the browser does not load the page again.
      state.onHashChange = () => actions.applyLink(parseFlasherLink(window.location.hash))
      window.addEventListener('hashchange', state.onHashChange)
    }
    const board = values.board
    sendFlasherEvent('flasher opened', {
      entry: bridge ? 'bridge' : values.cloud?.inside ? 'cloud' : 'page',
      usb: values.usbSupported ? 'yes' : values.usbBlockedHere ? 'blocked' : 'no',
      board: board || undefined,
      board_from_link: Boolean(board),
    })
    actions.loadSamples()
    actions.loadRelease()
    actions.loadStoreCovers()
    actions.loadCloudRoom()
    if (values.toolAsked === 'link') {
      // Once the page is drawn: the tool is at its end.
      window.setTimeout(() => document.getElementById(LINK_TOOL_ID)?.scrollIntoView?.({ block: 'center' }), 300)
    }
    if (!bridge && values.cloud && !values.cloud.inside) {
      // Signed in to the cloud or not: asked now, and again whenever the
      // page is come back to (from the tab they signed in on, say).
      actions.checkCloudAccount(true)
      state.onFocus = () => {
        if (!values.busy) {
          actions.checkCloudAccount(false)
        }
      }
      window.addEventListener('focus', state.onFocus)
    }
    if (bridge) {
      actions.setMode('bridge')
      actions.setWaitingForBridge(true)
      state.stopListening = listenForBridgeJob(
        (connection) => {
          state.connection = connection
          actions.setJob(connection.job, connection.origin)
        },
        (problem) => {
          actions.setWaitingForBridge(false)
          actions.setProblem(problem)
        }
      )
    }
  }),
  beforeUnmount(({ cache }) => {
    const state = cache as FlasherCache
    state.stopListening?.()
    if (state.onHashChange) {
      window.removeEventListener('hashchange', state.onHashChange)
    }
    if (state.onFocus) {
      window.removeEventListener('focus', state.onFocus)
    }
  }),
])

export { CUSTOM_BOARD }
