import { MakeLogicType, actions, afterMount, connect, kea, key, listeners, path, props, reducers, selectors } from 'kea'
import type { DeepPartial } from 'kea-forms'

import { FrameScene, FrameId } from '../../../../types'
import { frameLogic, sanitizeScene } from '../../frameLogic'
import { clearCloudSceneJsonCache, framesModel, rehydrateCloudFrameScenes } from '../../../../models/framesModel'
import { longRunningTasksModel, reportTaskOutcome } from '../../../../models/longRunningTasksModel'
import { repositoriesModel } from '../../../../models/repositoriesModel'
import { cloudDriveLogic } from '../Templates/cloudDriveLogic'
import { loadRepositoryTemplateScenes } from '../Templates/templatesLogic'
import {
  findTemplateForOrigin,
  sameTemplateOrigin,
  sceneOriginForTemplate,
  sceneUpdateVersion,
  shortSceneVersion,
} from '../../../../utils/sceneOrigin'
import { isCloudMode } from '../../../../utils/cloudMode'
import { fetchStoreSceneScenesJson, updateCloudFrameStoreScene } from '../../../../utils/cloudFrameApi'
import { activeSceneFromLastState, pendingCloudSceneUpdates } from '../../../../utils/cloudFrameScenes'
import { diffSceneFiles, type SceneFileDiff } from '../../../../utils/sceneDiff'
import { templateUpdatePatches, type SceneUpdatePatch } from '../../../../utils/sceneTemplateUpdate'
import { sceneEdits, type SceneEdits } from '../../../../utils/sceneEdits'
import { confirmDialog } from '../../../../utils/confirmDialogLogic'
import { sceneAccessChanges, sceneAccessFlagChanges, sceneAccessFlags } from '../../../../utils/sceneAccess'
import { type SceneUpdateAccess, sceneUpdateAccessNotice } from '../../../../utils/sceneUpdateAccess'
import type { FrameType, RepositoryType, TemplateType } from '../../../../types'

// How old the catalogs may be before a surface showing scenes asks again. The
// models load once at mount, and a workspace tab stays open for days; without
// this a new version only showed after a reload. (The backend itself re-reads
// a repository at most once a day; the cloud lists its assignments every
// minute and needs no catalog at all.)
const CATALOG_MAX_AGE_MS = 15 * 60 * 1000

// How long an update waits for the workspace to re-list the frame's scenes
// before it lets go of its spinner. The re-list is a handful of requests; past
// this the network is the problem and the next poll finishes the job.
const REHYDRATE_WAIT_MS = 20_000

// How long the update dialog waits for the new versions' content to say which
// permissions they gain. Past this it opens without the new content (a
// repository template's catalog flags stand in) rather than hold the update up.
const UPDATE_ACCESS_WAIT_MS = 3_000

/** `promise`'s value, or null when it fails or takes longer than `ms`. */
export function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const timer = window.setTimeout(() => resolve(null), ms)
    promise.then(
      (value) => {
        window.clearTimeout(timer)
        resolve(value)
      },
      () => {
        window.clearTimeout(timer)
        resolve(null)
      }
    )
  })
}

export interface SceneUpdatesLogicProps {
  frameId: FrameId
}

/**
 * One update the deploy drawer lists: a store scene's pack on the cloud, a
 * template's installed copies on a backend. Its scenes move together.
 */
export interface PendingSceneUpdate {
  /** Cloud: the store scene's uuid. Backend: the template, by repository. */
  key: string
  name: string
  /** The installed scenes it replaces. */
  sceneIds: string[]
  /** The version the frame holds (a store version number, or a template version), when known. */
  fromVersion: string | null
  toVersion: string
  /**
   * Whether its scenes hold changes of the owner's that it would replace, or
   * may (utils/sceneEdits.ts). Nothing takes such an update along unasked.
   */
  edits: SceneEdits
}

/** The open "what changes" view of one pending update. */
export interface SceneUpdateDiffView {
  key: string
  loading: boolean
  files: SceneFileDiff[] | null
  error: string | null
}

export type SceneUpdateDeployKind = 'deploy' | 'fast' | 'full'

/** The backend's key for a template's copies (sceneOrigin's matching). */
function templateUpdateKey(repository: RepositoryType, template: TemplateType): string {
  return `${repository.id ?? repository.url}::${template.id ?? template.name}`
}

/**
 * Backend: everywhere an installed scene's source may be listed, the tracked
 * repositories plus the account's private cloud scenes, which live in their
 * own logic (one authenticated index, not a repository row).
 */
export function sceneUpdateRepositories(
  repositories: RepositoryType[],
  driveRepository: RepositoryType,
  driveTemplates: TemplateType[]
): RepositoryType[] {
  return driveTemplates.length > 0 ? [...repositories, { ...driveRepository, templates: driveTemplates }] : repositories
}

/** Cloud: the updates as the deploy drawer lists them, one per store scene, in scene order. */
export function cloudPendingSceneUpdates(
  installedScenes: readonly FrameScene[],
  sources: NonNullable<FrameType['cloud_scene_sources']>
): PendingSceneUpdate[] {
  return pendingCloudSceneUpdates({ scenes: installedScenes, cloud_scene_sources: sources }).map((update) => {
    const sceneIds = installedScenes
      .filter((scene) => sources[scene.id]?.scene_id === update.storeSceneId)
      .map((scene) => scene.id)
    const firstId = sceneIds[0]
    const held = firstId ? sources[firstId]?.held_version : null
    return {
      key: update.storeSceneId,
      name: update.name,
      sceneIds,
      fromVersion: held ? String(held) : null,
      toVersion: String(update.version),
      // An edit there is a version of its own, or a fork: never replaced.
      edits: null,
    }
  })
}

/** Backend: installed scene id → the newer version its source template has. */
export function backendSceneUpdateVersions(
  installedScenes: readonly FrameScene[],
  updateRepositories: RepositoryType[]
): Record<string, string> {
  const versions: Record<string, string> = {}
  for (const scene of installedScenes) {
    const version = sceneUpdateVersion(scene, updateRepositories)
    if (version) {
      versions[scene.id] = version
    }
  }
  return versions
}

/** Backend: the updates as the deploy drawer lists them, one per template, in scene order. */
export function backendPendingSceneUpdates(
  installedScenes: readonly FrameScene[],
  sceneUpdateVersions: Record<string, string>,
  updateRepositories: RepositoryType[]
): PendingSceneUpdate[] {
  const updates: PendingSceneUpdate[] = []
  for (const scene of installedScenes) {
    const version = sceneUpdateVersions[scene.id]
    const match = version ? findTemplateForOrigin(updateRepositories, scene.origin) : null
    if (!version || !match) {
      continue
    }
    const key = templateUpdateKey(match.repository, match.template)
    const existing = updates.find((update) => update.key === key)
    if (existing) {
      existing.sceneIds.push(scene.id)
      const edits = sceneEdits(scene)
      existing.edits = existing.edits === 'edited' ? existing.edits : (edits ?? existing.edits)
      continue
    }
    updates.push({
      key,
      name: scene.name || match.template.name || 'Untitled scene',
      sceneIds: [scene.id],
      fromVersion: scene.origin?.version ?? null,
      toVersion: version,
      edits: sceneEdits(scene),
    })
  }
  return updates
}

/**
 * Backend: one update's scenes as the frame has them and as they would be
 * after it, and the patches that make the one into the other: what the diff
 * shows is what the deploy applies.
 */
export async function loadBackendSceneUpdate(
  installedScenes: readonly FrameScene[],
  update: PendingSceneUpdate,
  updateRepositories: RepositoryType[]
): Promise<{ before: FrameScene[]; after: FrameScene[]; patches: Map<string, SceneUpdatePatch> }> {
  const before = installedScenes.filter((scene) => update.sceneIds.includes(scene.id))
  const match = findTemplateForOrigin(updateRepositories, before[0]?.origin)
  if (!match) {
    throw new Error(`The source of "${update.name}" is not in any repository.`)
  }
  const { repository, template } = match
  const templateScenes = await loadRepositoryTemplateScenes(repository, template)
  const patches = templateUpdatePatches(before, templateScenes, (templateSceneId) =>
    sceneOriginForTemplate(repository, template, templateSceneId)
  )
  const after = before.map((scene) => {
    const patch = patches.get(scene.id)
    return patch ? ({ ...scene, ...patch } as FrameScene) : scene
  })
  return { before, after, patches }
}

// The install's own bookkeeping, which a store version never carries: kept
// over the new version so the diff shows what the update changes and no more.
function withInstallBookkeeping(scene: FrameScene, installed: FrameScene | undefined): FrameScene {
  if (!installed) {
    return scene
  }
  return {
    ...scene,
    ...(installed.eventMap ? { eventMap: installed.eventMap } : {}),
    ...(installed.layout ? { layout: installed.layout } : {}),
  }
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface sceneUpdatesLogicValues {
  driveRepository: RepositoryType // cloudDriveLogic
  driveTemplates: TemplateType[] // cloudDriveLogic
  frame: FrameType // frameLogic
  frameForm: Partial<FrameType> // frameLogic
  unsavedChanges: boolean // frameLogic
  repositories: RepositoryType[] // repositoriesModel
  checkingUpdateSceneId: string | null
  installedScenes: FrameScene[]
  pendingSceneUpdates: PendingSceneUpdate[]
  sceneUpdateChoices: Record<string, boolean>
  sceneUpdateDiff: SceneUpdateDiffView | null
  sceneUpdateVersions: Record<string, string>
  selectedSceneUpdates: PendingSceneUpdate[]
  updateRepositories: RepositoryType[]
  updatingSceneIds: Record<string, boolean>
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface sceneUpdatesLogicActions {
  setFrameFormValues: (values: DeepPartial<FrameType>) => {
    values: DeepPartial<FrameType>
  } // frameLogic
  updateScene: (
    sceneId: string,
    scene: Partial<FrameScene>
  ) => {
    scene: Partial<FrameScene>
    sceneId: string
  } // frameLogic
  closeSceneUpdateDiff: () => {
    value: true
  }
  confirmSceneUpdate: (sceneId: string) => {
    sceneId: string
  }
  deployWithSceneUpdates: (kind: SceneUpdateDeployKind) => {
    kind: SceneUpdateDeployKind
  }
  openSceneUpdateDiff: (key: string) => {
    key: string
  }
  sceneUpdateDiffFailed: (
    key: string,
    error: string
  ) => {
    error: string
    key: string
  }
  sceneUpdateDiffLoaded: (
    key: string,
    files: SceneFileDiff[]
  ) => {
    files: SceneFileDiff[]
    key: string
  }
  sceneUpdateFinished: (sceneId: string) => {
    sceneId: string
  }
  scenesUpdateFinished: (sceneIds: string[]) => {
    sceneIds: string[]
  }
  setCheckingUpdateSceneId: (sceneId: string | null) => {
    sceneId: string | null
  }
  setSceneUpdateSelected: (
    key: string,
    selected: boolean
  ) => {
    key: string
    selected: boolean
  }
  updateSceneFromRepo: (sceneId: string) => {
    sceneId: string
  }
  updateScenesFromRepo: (sceneIds: string[]) => {
    sceneIds: string[]
  }
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface sceneUpdatesLogicMeta {
  key: FrameId
  __keaTypeGenInternalSelectorTypes: {
    installedScenes: (frameForm: Partial<FrameType>, frame: FrameType) => FrameScene[]
    updateRepositories: (
      repositories: RepositoryType[],
      driveRepository: RepositoryType,
      driveTemplates: TemplateType[]
    ) => RepositoryType[]
    sceneUpdateVersions: (
      installedScenes: FrameScene[],
      updateRepositories: RepositoryType[],
      frame: FrameType
    ) => Record<string, string>
    pendingSceneUpdates: (
      installedScenes: FrameScene[],
      sceneUpdateVersions: Record<string, string>,
      updateRepositories: RepositoryType[],
      frame: FrameType
    ) => PendingSceneUpdate[]
    selectedSceneUpdates: (
      pendingSceneUpdates: PendingSceneUpdate[],
      sceneUpdateChoices: Record<string, boolean>
    ) => PendingSceneUpdate[]
  }
}

export type sceneUpdatesLogicType = MakeLogicType<
  sceneUpdatesLogicValues,
  sceneUpdatesLogicActions,
  SceneUpdatesLogicProps
> &
  sceneUpdatesLogicMeta

/**
 * Cloud: move the store scenes behind `scenes` (one, or every scene with an
 * update) to their newest versions on this frame in ONE push, then bring the
 * workspace along — the hydration cache is keyed by version and the frame form
 * keeps its own copy of every scene, so both are refreshed here rather than
 * left for the next poll. `quiet` ("Update all", whose sidebar rows draw the
 * progress): no toast unless it fails, and no wait for the re-list.
 */
export async function updateCloudScenes(
  frameId: FrameId,
  scenes: readonly FrameScene[],
  frame: FrameType | undefined,
  /** The frame form's scenes when it has unsaved edits, else null. */
  editedFormScenes: FrameScene[] | null,
  setFormScenes: (scenes: FrameScene[]) => void,
  { quiet = false }: { quiet?: boolean } = {}
): Promise<void> {
  const storeSceneIds: string[] = []
  for (const scene of scenes) {
    const storeSceneId = frame?.cloud_scene_sources?.[scene.id]?.scene_id ?? scene.origin?.storeSceneId
    if (storeSceneId && !storeSceneIds.includes(storeSceneId)) {
      storeSceneIds.push(storeSceneId)
    }
  }
  const [firstStoreSceneId] = storeSceneIds
  if (!firstStoreSceneId) {
    return
  }
  const single = storeSceneIds.length === 1
  longRunningTasksModel.actions.startTask({
    frameId,
    kind: 'deploy',
    title: single ? `Updating "${scenes[0]?.name || 'scene'}"` : `Updating ${storeSceneIds.length} scenes`,
    detail: single ? 'Sending the latest version to this frame' : 'Sending the latest versions to this frame',
    quiet,
  })
  try {
    const result = await updateCloudFrameStoreScene(
      frameId,
      single ? firstStoreSceneId : storeSceneIds,
      activeSceneFromLastState(frame?.last_state)
    )
    if (result.updated && editedFormScenes) {
      // A form with unsaved edits does not reset itself when the frame's
      // scenes move (frameLogic's `frame` subscription), so it would keep
      // showing — and later save — the old version. Replace the updated
      // packs' scenes in it and leave the edits to every other scene alone.
      const updatedById = new Map<string, FrameScene>()
      for (const storeSceneId of storeSceneIds) {
        const version = result.sceneVersions[storeSceneId]
        const updatedScenes = version ? await fetchStoreSceneScenesJson(storeSceneId, version) : null
        for (const updated of updatedScenes ?? []) {
          updatedById.set(updated.id, updated)
        }
      }
      if (updatedById.size > 0) {
        setFormScenes(
          editedFormScenes.map((formScene) => {
            const updated = updatedById.get(formScene.id)
            return updated ? sanitizeScene(updated, frame ?? {}) : formScene
          })
        )
      }
    }
    storeSceneIds.forEach((storeSceneId) => clearCloudSceneJsonCache(storeSceneId))
    if (quiet) {
      // Nobody waits on a spinner here: the re-list lands when it lands.
      void rehydrateCloudFrameScenes(frameId)
    } else {
      // Wait for the re-list: until it lands the tiles still say "Update", and
      // an update that reported done while they did looked like it had failed.
      await Promise.race([
        rehydrateCloudFrameScenes(frameId),
        new Promise<void>((resolve) => window.setTimeout(resolve, REHYDRATE_WAIT_MS)),
      ])
    }
    framesModel.actions.loadFrame(frameId)
    const what = single ? `Version ${result.sceneVersion ?? 'latest'} is` : 'The latest versions are'
    longRunningTasksModel.actions.finishTask({
      frameId,
      kind: 'deploy',
      status: 'success',
      detail: !result.updated
        ? single
          ? 'This frame already has the latest version'
          : 'This frame already has the latest versions'
        : result.connected
          ? `${what} on ${single ? 'its' : 'their'} way to the frame`
          : `${what} queued — the frame takes ${single ? 'it' : 'them'} when it next connects`,
    })
  } catch (error) {
    longRunningTasksModel.actions.taskFailed({
      frameId,
      kind: 'deploy',
      detail: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * "Update available" / "Update to latest" for installed scenes. Kept separate
 * from scenesLogic on purpose: scenesLogic pulls in controlLogic, which syncs
 * the frame's state on mount — dropdowns on the frames home must not trigger
 * one such request per frame.
 *
 * The two control planes keep an installed scene differently, so they answer
 * "is there a newer version?" and "take it" differently:
 *
 *   * backend / on-device admin — the scene is a COPY in the frame's own
 *     scene list, stamped with its `origin` (repository, template, version).
 *     A newer version is the source template's version having moved, in any
 *     repository that lists it: the tracked repositories (the FrameOS Cloud
 *     store among them) and the linked account's private cloud scenes. The
 *     update re-applies the template into the frame form, unsaved — the owner
 *     reviews, then saves and deploys as usual.
 *   * cloud — the scene is an ASSIGNMENT of a store scene; the frame holds
 *     the version it was last sent (`cloud_scene_sources[…].held_version`),
 *     and the server says when the store is ahead of it. The update is a
 *     server-side move of that assignment plus the push
 *     (POST /api/frames/{id}/scenes/update) — there is no copy to re-apply.
 */
export const sceneUpdatesLogic = kea<sceneUpdatesLogicType>([
  path(['src', 'scenes', 'frame', 'panels', 'Scenes', 'sceneUpdatesLogic']),
  props({} as SceneUpdatesLogicProps),
  key((props) => props.frameId),
  connect(({ frameId }: SceneUpdatesLogicProps) => ({
    values: [
      frameLogic({ frameId }),
      ['frame', 'frameForm', 'unsavedChanges'],
      repositoriesModel,
      ['repositories'],
      cloudDriveLogic,
      ['driveRepository', 'driveTemplates'],
    ],
    actions: [frameLogic({ frameId }), ['updateScene', 'setFrameFormValues']],
  })),
  actions({
    /** Ask first, then update — what the banner and the scene menus call. */
    confirmSceneUpdate: (sceneId: string) => ({ sceneId }),
    updateSceneFromRepo: (sceneId: string) => ({ sceneId }),
    sceneUpdateFinished: (sceneId: string) => ({ sceneId }),
    /** "Update all scenes": every named scene, in one go (one push on the cloud). */
    updateScenesFromRepo: (sceneIds: string[]) => ({ sceneIds }),
    scenesUpdateFinished: (sceneIds: string[]) => ({ sceneIds }),
    setCheckingUpdateSceneId: (sceneId: string | null) => ({ sceneId }),
    /** The deploy drawer's tick: an unticked update keeps the version the frame has. */
    setSceneUpdateSelected: (key: string, selected: boolean) => ({ key, selected }),
    /** "What changes": the update's scenes before and after, as files. */
    openSceneUpdateDiff: (key: string) => ({ key }),
    sceneUpdateDiffLoaded: (key: string, files: SceneFileDiff[]) => ({ key, files }),
    sceneUpdateDiffFailed: (key: string, error: string) => ({ key, error }),
    closeSceneUpdateDiff: true,
    /** A deploy from the drawer, taking the ticked updates along (both planes). */
    deployWithSceneUpdates: (kind: SceneUpdateDeployKind) => ({ kind }),
  }),
  reducers({
    // The scene whose update dialog is waiting for the new version's content
    // (what it gains, utils/sceneAccess.ts): the banner says "Checking…" and a
    // second click does not open a second dialog over the first.
    checkingUpdateSceneId: [
      null as string | null,
      {
        setCheckingUpdateSceneId: (_, { sceneId }) => sceneId,
      },
    ],
    // What was ticked or unticked by hand; an update nobody touched goes by
    // its scenes' edits (selectedSceneUpdates).
    sceneUpdateChoices: [
      {} as Record<string, boolean>,
      {
        setSceneUpdateSelected: (state, { key, selected }) => ({ ...state, [key]: selected }),
      },
    ],
    sceneUpdateDiff: [
      null as SceneUpdateDiffView | null,
      {
        openSceneUpdateDiff: (_, { key }) => ({ key, loading: true, files: null, error: null }),
        sceneUpdateDiffLoaded: (state, { key, files }) =>
          state?.key === key ? { key, loading: false, files, error: null } : state,
        sceneUpdateDiffFailed: (state, { key, error }) =>
          state?.key === key ? { key, loading: false, files: null, error } : state,
        closeSceneUpdateDiff: () => null,
      },
    ],
    // Scenes with an update in flight — the banner spins over these, from the
    // click until the workspace shows the new version.
    updatingSceneIds: [
      {} as Record<string, boolean>,
      {
        updateSceneFromRepo: (state, { sceneId }) => ({ ...state, [sceneId]: true }),
        sceneUpdateFinished: (state, { sceneId }) => {
          const { [sceneId]: _, ...rest } = state
          return rest
        },
        updateScenesFromRepo: (state, { sceneIds }) => ({
          ...state,
          ...Object.fromEntries(sceneIds.map((sceneId) => [sceneId, true])),
        }),
        scenesUpdateFinished: (state, { sceneIds }) =>
          Object.fromEntries(Object.entries(state).filter(([sceneId]) => !sceneIds.includes(sceneId))),
      },
    ],
  }),
  selectors({
    installedScenes: [
      (s) => [s.frameForm, s.frame],
      (frameForm: sceneUpdatesLogicValues['frameForm'], frame: sceneUpdatesLogicValues['frame']): FrameScene[] =>
        frameForm?.scenes ?? frame?.scenes ?? [],
    ],
    updateRepositories: [
      (s) => [s.repositories, s.driveRepository, s.driveTemplates],
      (
        repositories: sceneUpdatesLogicValues['repositories'],
        driveRepository: sceneUpdatesLogicValues['driveRepository'],
        driveTemplates: sceneUpdatesLogicValues['driveTemplates']
      ): RepositoryType[] => sceneUpdateRepositories(repositories, driveRepository, driveTemplates),
    ],
    sceneUpdateVersions: [
      (s) => [s.installedScenes, s.updateRepositories, s.frame],
      (
        installedScenes: sceneUpdatesLogicValues['installedScenes'],
        updateRepositories: sceneUpdatesLogicValues['updateRepositories'],
        frame: sceneUpdatesLogicValues['frame']
      ): Record<string, string> => {
        const versions: Record<string, string> = {}
        if (isCloudMode()) {
          // The server compared the store's newest version with the one the
          // frame was last sent; hydration recorded the answer per runtime
          // scene (framesModel.hydrateCloudFrameScenes).
          const sources = frame?.cloud_scene_sources ?? {}
          for (const scene of installedScenes) {
            const version = sources[scene.id]?.update_version
            if (version) {
              versions[scene.id] = String(version)
            }
          }
          return versions
        }
        return backendSceneUpdateVersions(installedScenes, updateRepositories)
      },
    ],
    // The updates as the deploy drawer lists them, in scene order: one per
    // store scene on the cloud, one per template on a backend.
    pendingSceneUpdates: [
      (s) => [s.installedScenes, s.sceneUpdateVersions, s.updateRepositories, s.frame],
      (
        installedScenes: sceneUpdatesLogicValues['installedScenes'],
        sceneUpdateVersions: sceneUpdatesLogicValues['sceneUpdateVersions'],
        updateRepositories: sceneUpdatesLogicValues['updateRepositories'],
        frame: sceneUpdatesLogicValues['frame']
      ): PendingSceneUpdate[] => {
        if (isCloudMode()) {
          return cloudPendingSceneUpdates(installedScenes, frame?.cloud_scene_sources ?? {})
        }
        return backendPendingSceneUpdates(installedScenes, sceneUpdateVersions, updateRepositories)
      },
    ],
    selectedSceneUpdates: [
      (s) => [s.pendingSceneUpdates, s.sceneUpdateChoices],
      (
        pendingSceneUpdates: sceneUpdatesLogicValues['pendingSceneUpdates'],
        sceneUpdateChoices: sceneUpdatesLogicValues['sceneUpdateChoices']
      ): PendingSceneUpdate[] =>
        pendingSceneUpdates.filter((update) => sceneUpdateChoices[update.key] ?? update.edits === null),
    ],
  }),
  listeners(({ actions, values, props }) => {
    // Whoever awaits an update of a scene (the confirm dialog, which stays up
    // and spins until it is done). Resolved by the update itself rather than
    // by a listener, so it still settles when the logic unmounts mid-update.
    const updateWaiters = new Map<string, Array<() => void>>()
    const runSceneUpdate = (sceneId: string): Promise<void> =>
      new Promise<void>((resolve) => {
        updateWaiters.set(sceneId, [...(updateWaiters.get(sceneId) ?? []), resolve])
        actions.updateSceneFromRepo(sceneId)
      })
    // "Update all scenes" has one waiter at a time: the dialog that started it.
    let allUpdatesSettled: (() => void) | null = null
    const runAllSceneUpdates = (sceneIds: string[]): Promise<void> =>
      new Promise<void>((resolve) => {
        allUpdatesSettled = resolve
        actions.updateScenesFromRepo(sceneIds)
      })
    const sceneUpdateSettled = (sceneId: string): void => {
      actions.sceneUpdateFinished(sceneId)
      const waiters = updateWaiters.get(sceneId) ?? []
      updateWaiters.delete(sceneId)
      waiters.forEach((resolve) => resolve())
    }
    return {
      confirmSceneUpdate: async ({ sceneId }) => {
        const version = values.sceneUpdateVersions[sceneId]
        if (!version || values.updatingSceneIds[sceneId]) {
          return
        }
        if (values.checkingUpdateSceneId === sceneId) {
          return
        }
        const scene = values.installedScenes.find((s) => s.id === sceneId)
        const name = scene?.name ? `"${scene.name}"` : 'this scene'
        // Every scene with an update that is not already being updated — the
        // flags the owner can see. With more than one, the dialog offers the
        // lot next to the one that was clicked.
        // The lot leaves out scenes with edits, but for the clicked one.
        const editsOf = (id: string): SceneEdits =>
          values.pendingSceneUpdates.find((update) => update.sceneIds.includes(id))?.edits ?? null
        const edits = editsOf(sceneId)
        const allSceneIds = Object.keys(values.sceneUpdateVersions).filter(
          (id) => !values.updatingSceneIds[id] && (id === sceneId || editsOf(id) === null)
        )
        const offersUpdateAll = allSceneIds.length > 1
        // Which of them gain a permission (utils/sceneAccess.ts): said in the
        // dialog, and a red button when the clicked scene's gain reaches past
        // the frame's own data.
        actions.setCheckingUpdateSceneId(sceneId)
        let access: ReturnType<typeof sceneUpdateAccessNotice>
        try {
          access = sceneUpdateAccessNotice(
            sceneId,
            await loadUpdateAccess(offersUpdateAll ? allSceneIds : [sceneId], sceneId),
            offersUpdateAll
          )
        } finally {
          actions.setCheckingUpdateSceneId(null)
        }
        const withAccess = (message: string): string => (access.message ? `${message}\n\n${access.message}` : message)
        // The dialog runs the update itself and stays open, spinning, until it
        // is done — on the cloud that is a server round trip plus a re-list.
        await confirmDialog({
          onConfirm: () => runSceneUpdate(sceneId),
          busyLabel: 'Updating…',
          danger: access.danger || edits === 'edited',
          ...(offersUpdateAll
            ? {
                extraAction: {
                  label: `Update all scenes (${allSceneIds.length})`,
                  busyLabel: 'Updating…',
                  onConfirm: () => runAllSceneUpdates(allSceneIds),
                },
              }
            : {}),
          ...(isCloudMode()
            ? {
                title: 'Update to the latest version?',
                message: withAccess(
                  `Version ${shortSceneVersion(version)} of ${name} replaces the one on this frame and is pushed ` +
                    'to it right away. Unsaved changes to the scene are lost.'
                ),
                confirmLabel: 'Update to latest',
              }
            : {
                title: 'Update to the latest version?',
                message: withAccess(
                  `The latest published version of ${name} replaces this copy. ` +
                    (edits === 'edited'
                      ? 'You changed this copy, and those changes are lost: only the values of its fields are kept. '
                      : 'The values you set on its fields are kept, any other local changes to the scene are lost. ') +
                    'Push it afterwards to send it to the frame.'
                ),
                confirmLabel: 'Update to latest',
              }),
        })
      },
      updateSceneFromRepo: async ({ sceneId }) => {
        try {
          await applySceneUpdate(sceneId)
        } catch (error) {
          console.error(error)
        } finally {
          sceneUpdateSettled(sceneId)
        }
      },
      openSceneUpdateDiff: async ({ key }) => {
        const update = values.pendingSceneUpdates.find((candidate) => candidate.key === key)
        if (!update) {
          actions.sceneUpdateDiffFailed(key, 'This scene has no update any more.')
          return
        }
        try {
          const { before, after } = await loadSceneUpdate(update)
          const frame = values.frameForm ?? values.frame ?? {}
          const files = diffSceneFiles(
            before.map((scene) => sanitizeScene(scene, frame)),
            after.map((scene) => sanitizeScene(scene, frame))
          )
          actions.sceneUpdateDiffLoaded(key, files)
        } catch (error) {
          actions.sceneUpdateDiffFailed(key, error instanceof Error ? error.message : String(error))
        }
      },
      deployWithSceneUpdates: async ({ kind }) => {
        const updates = values.selectedSceneUpdates
        // Looked up, not connected: the embedded editor's frameLogic shim has
        // no deploy actions, and only the deploy drawer deploys.
        const frame = frameLogic.findMounted({ frameId: props.frameId })
        if (!frame) {
          return
        }
        if (isCloudMode()) {
          // One push: the save moves them (cloudSaveAndDeploy).
          frame.actions.saveAndDeployFrame({ updateStoreSceneIds: updates.map((update) => update.key) })
          return
        }
        // A backend deploys the form: the updates go into it first, the way
        // "Update to latest" puts them there, and are saved with the deploy.
        const failed: string[] = []
        for (const update of updates) {
          try {
            const { patches } = await loadSceneUpdate(update)
            patches.forEach((patch, sceneId) => actions.updateScene(sceneId, patch))
          } catch (error) {
            console.error(error)
            failed.push(update.name)
          }
        }
        if (failed.length > 0) {
          reportTaskOutcome('error', {
            frameId: props.frameId,
            kind: 'deploy',
            title: 'Updating scenes',
            detail: `Could not load the newer version of ${failed.join(', ')}. Deploying without it.`,
          })
        }
        if (kind === 'fast') {
          frame.actions.saveAndFastDeployFrame()
        } else if (kind === 'full') {
          frame.actions.saveAndFullDeployFrame()
        } else {
          frame.actions.saveAndDeployFrame()
        }
      },
      updateScenesFromRepo: async ({ sceneIds }) => {
        try {
          await applySceneUpdates(sceneIds)
        } catch (error) {
          console.error(error)
        } finally {
          actions.scenesUpdateFinished(sceneIds)
          const settled = allUpdatesSettled
          allUpdatesSettled = null
          settled?.()
        }
      },
    }

    /**
     * What updating `sceneIds` changes in what they may do on the frame, one
     * entry per group that moves together: a store scene's pack on the cloud,
     * a template's installed scenes on the backend (applySceneUpdate updates
     * them as one). Read from the NEW content with the detector the tags use,
     * not from catalog flags, which can predate a detector change; a
     * repository template's catalog flags stand in when its content cannot be
     * loaded in time. Groups with neither are left out.
     */
    async function loadUpdateAccess(sceneIds: string[], clickedSceneId: string): Promise<SceneUpdateAccess[]> {
      const installedScenes = values.installedScenes
      const groups: Array<{
        before: FrameScene[]
        load: () => Promise<FrameScene[] | null>
        catalogFlags?: readonly string[]
      }> = []
      if (isCloudMode()) {
        const sources = values.frame?.cloud_scene_sources ?? {}
        const storeSceneIdOf = (scene: FrameScene): string | undefined =>
          sources[scene.id]?.scene_id ?? scene.origin?.storeSceneId
        const seen = new Set<string>()
        for (const sceneId of sceneIds) {
          const scene = installedScenes.find((s) => s.id === sceneId)
          const storeSceneId = scene ? storeSceneIdOf(scene) : undefined
          const version = sources[sceneId]?.update_version
          if (!storeSceneId || !version || seen.has(storeSceneId)) {
            continue
          }
          seen.add(storeSceneId)
          groups.push({
            before: installedScenes.filter((s) => storeSceneIdOf(s) === storeSceneId),
            load: () => fetchStoreSceneScenesJson(storeSceneId, version),
          })
        }
      } else {
        for (const sceneId of sceneIds) {
          if (groups.some((group) => group.before.some((s) => s.id === sceneId))) {
            continue
          }
          const scene = installedScenes.find((s) => s.id === sceneId)
          const origin = scene?.origin
          const match = findTemplateForOrigin(values.updateRepositories, origin)
          if (!scene || !origin || !match) {
            continue
          }
          const before = installedScenes.filter((s) => s.id === scene.id || sameTemplateOrigin(s.origin, origin))
          // The template's scenes this update writes over: those with an
          // installed counterpart (applySceneUpdate), or all of them.
          const templateSceneIds = new Set(before.map((s) => s.origin?.sceneId).filter(Boolean))
          groups.push({
            before,
            load: async () => {
              const templateScenes = await loadRepositoryTemplateScenes(match.repository, match.template)
              const updated = templateScenes.filter((s) => templateSceneIds.has(s.id))
              return updated.length > 0 ? updated : templateScenes
            },
            catalogFlags: match.template.flags,
          })
        }
      }
      const updates = await Promise.all(
        groups.map(async ({ before, load, catalogFlags }): Promise<SceneUpdateAccess | null> => {
          const after = await settleWithin(load(), UPDATE_ACCESS_WAIT_MS)
          const changes = after
            ? sceneAccessChanges(before, after)
            : catalogFlags
              ? sceneAccessFlagChanges(sceneAccessFlags(before), catalogFlags)
              : null
          const named = before.find((s) => s.id === clickedSceneId) ?? before[0]
          return changes ? { sceneIds: before.map((s) => s.id), name: named?.name || 'Untitled scene', changes } : null
        })
      )
      return updates.filter((update): update is SceneUpdateAccess => update !== null)
    }

    /**
     * An update's scenes as the frame has them and as they would be after
     * it, plus (backend) the patches that make the one into the other: what
     * the diff shows is what the deploy applies.
     */
    async function loadSceneUpdate(update: PendingSceneUpdate): Promise<{
      before: FrameScene[]
      after: FrameScene[]
      patches: Map<string, SceneUpdatePatch>
    }> {
      const before = values.installedScenes.filter((scene) => update.sceneIds.includes(scene.id))
      if (isCloudMode()) {
        const scenes = await fetchStoreSceneScenesJson(update.key, Number(update.toVersion))
        if (!scenes) {
          throw new Error(`Could not load version ${update.toVersion} of "${update.name}".`)
        }
        const after = scenes.map((scene) =>
          withInstallBookkeeping(
            scene,
            before.find((installed) => installed.id === scene.id)
          )
        )
        return { before, after, patches: new Map() }
      }
      return loadBackendSceneUpdate(values.installedScenes, update, values.updateRepositories)
    }

    async function applySceneUpdates(sceneIds: string[]): Promise<void> {
      if (isCloudMode()) {
        // One request, one push: the frame is sent the new set once.
        const scenes = values.installedScenes.filter((scene) => sceneIds.includes(scene.id))
        await updateCloudScenes(
          props.frameId,
          scenes,
          values.frame,
          values.unsavedChanges ? (values.frameForm.scenes ?? null) : null,
          (formScenes) => actions.setFrameFormValues({ scenes: formScenes })
        )
        return
      }
      // A multi-scene template updates as a group: once per template.
      const updates = values.pendingSceneUpdates.filter((update) =>
        update.sceneIds.some((sceneId) => sceneIds.includes(sceneId))
      )
      for (const update of updates) {
        const { patches } = await loadSceneUpdate(update)
        patches.forEach((patch, sceneId) => actions.updateScene(sceneId, patch))
      }
    }

    async function applySceneUpdate(sceneId: string): Promise<void> {
      const scene = values.installedScenes.find((s) => s.id === sceneId)
      if (scene && isCloudMode()) {
        await updateCloudScenes(
          props.frameId,
          [scene],
          values.frame,
          values.unsavedChanges ? (values.frameForm.scenes ?? null) : null,
          (scenes) => actions.setFrameFormValues({ scenes })
        )
        return
      }
      await applySceneUpdates([sceneId])
    }
  }),
  afterMount(() => {
    if (isCloudMode()) {
      return
    }
    repositoriesModel.actions.loadRepositoriesIfStale(CATALOG_MAX_AGE_MS)
    cloudDriveLogic.actions.loadDriveIfStale(CATALOG_MAX_AGE_MS)
  }),
])
