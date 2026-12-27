import json, pixie, times, options, strformat, strutils, locks, tables, sequtils, os
import pixie/fileformats/png
import checksums/md5
import system/scenes as systemScenesRegistry
import frameos/layout_choice
import frameos/channels
from frameos/events import isSceneSettings, SceneSettingsId
import frameos/cloud/scene_guard
import frameos/hal/files as halFiles
import frameos/scene_image_store
import frameos/types
import frameos/scene_rhythm
import frameos/interpreter
import frameos/values
from frameos/utils/system import writeFileAtomically
import frameos/refresh_interval
import frameos/js_runtime/runtime
import frameos/js_runtime/app_runtime

# Where to store the persisted states
const SCENE_STATE_JSON_FOLDER = "./state"
const UPLOADED_SCENES_JSON_PATH* = &"{SCENE_STATE_JSON_FOLDER}/uploaded.json"
# Runtimes before 2026.10.18 registered every uploaded scene as
# "uploaded/<id>". An uploaded scene is registered under its own id now (one
# that a deployed scene also has is the uploaded one until it is replaced);
# the prefix is only read back, from what an older runtime left on disk or a
# client written for one sends (withoutLegacyUploadedPrefix).
const LEGACY_UPLOADED_PREFIX = "uploaded/"

# Stamped into state/uploaded.json: the deployed scene set the upload was made
# over (dropUploadsTheDeployReplaced).
const DEPLOYED_SCENES_KEY = "deployedScenes"

proc withoutLegacyUploadedPrefix*(sceneId: SceneId): SceneId =
  if sceneId.string.startsWith(LEGACY_UPLOADED_PREFIX):
    SceneId(sceneId.string[LEGACY_UPLOADED_PREFIX.len .. ^1])
  else:
    sceneId

type SceneImageSaveResult* = object
  sceneId*: string
  path*: string
  size*: int

var sceneRegistryLock: Lock
initLock(sceneRegistryLock)
type RetiredExportedScenes = object
  generation: int
  scenes: Table[SceneId, ExportedScene]

var systemScenes*: Table[SceneId, ExportedScene] = getSystemScenes()
var interpretedScenes*: Table[SceneId, ExportedInterpretedScene] = getInterpretedScenes()
var uploadedScenes*: Table[SceneId, ExportedInterpretedScene] = initTable[SceneId, ExportedInterpretedScene]()
var exportedScenesGeneration = 1
var retiredExportedScenes: seq[RetiredExportedScenes] = @[]

proc buildExportedScenesTable(
    interpreted: Table[SceneId, ExportedInterpretedScene],
    uploaded: Table[SceneId, ExportedInterpretedScene]
  ): Table[SceneId, ExportedScene] =
  result = initTable[SceneId, ExportedScene]()
  for sceneId, scene in systemScenes:
    result[sceneId] = scene
  for sceneId, scene in interpreted:
    result[sceneId] = scene.ExportedScene
  for sceneId, scene in uploaded:
    result[sceneId] = scene.ExportedScene

for sceneId, scene in systemScenes:
  registerNativeScene(sceneId, scene)

var exportedScenes*: Table[SceneId, ExportedScene] = buildExportedScenesTable(interpretedScenes, uploadedScenes)

# The public state fields of every exported scene as PLAIN VALUES, for readers
# on other threads (the HTTP workers' `/image`, `/state`, `/c`; the hub client).
#
# An ExportedScene and its StateFields are refs the runner owns. Handing one
# to a mummy worker — findExportedScene's `some(scene)`, or a copy of
# `publicStateFields` — makes two threads move the same refcounts, which ORC
# does not do atomically, and registers the scene (a cyclic type: it carries
# closures) in the WORKER's cycle roots, where the runner's final decref
# cannot find it. Four threads calling getLastPublicState() segfaulted within
# a second (test_public_state_threads.nim); on a frame that is two browser
# tabs on the admin page. Same class as the auth cache (docs/todo.md, "refs
# shared across HTTP worker threads"): the registry keeps values for them,
# rebuilt by whoever publishes a new scene table, and each reader builds its
# own StateFields from its own copy.
# Single-task builds (ESP32, wasm: --threads:off) have no other thread to
# protect, and the ESP32 has no heap to spend on a second copy.
const keepPublicStateFieldValues = compileOption("threads")

type PublicStateFieldValues = object
  name, label, fieldType, placeholder, persist, access, role: string
  valueJson, showIfJson: string ## "" when the node is nil
  options: seq[StateFieldOption]
  required, secret: bool

var publicStateFieldValues = initTable[SceneId, seq[PublicStateFieldValues]]()

proc jsonOrEmpty(node: JsonNode): string =
  if node.isNil: "" else: $node

proc nodeOrNil(text: string): JsonNode =
  if text.len == 0: nil else: parseJson(text)

proc snapshotPublicStateFields(scenes: Table[SceneId, ExportedScene]) =
  ## Called with sceneRegistryLock held (or at module init), by the thread
  ## that built `scenes`.
  when not keepPublicStateFieldValues:
    return
  var next = initTable[SceneId, seq[PublicStateFieldValues]]()
  for sceneId, scene in scenes:
    if scene.isNil or scene.publicStateFields.len == 0:
      continue
    var values: seq[PublicStateFieldValues] = @[]
    for field in scene.publicStateFields:
      if field.isNil:
        continue
      values.add(PublicStateFieldValues(
        name: field.name, label: field.label, fieldType: field.fieldType,
        placeholder: field.placeholder, persist: field.persist, access: field.access,
        role: field.role, valueJson: jsonOrEmpty(field.value), showIfJson: jsonOrEmpty(field.showIf),
        options: field.options, required: field.required, secret: field.secret,
      ))
    next[sceneId] = values
  publicStateFieldValues = next

snapshotPublicStateFields(exportedScenes)

proc secretStateFieldNames*(): seq[string] =
  ## The names of every scene's `secret` fields: what the log leaves the
  ## values of out (event_log.nim). Safe from any thread.
  {.gcsafe.}:
    withLock sceneRegistryLock:
      when keepPublicStateFieldValues:
        for values in publicStateFieldValues.values:
          for value in values:
            if value.secret and value.name notin result:
              result.add value.name
      else:
        for scene in exportedScenes.values:
          if scene.isNil: continue
          for field in scene.publicStateFields:
            if not field.isNil and field.secret and field.name notin result:
              result.add field.name

proc publicStateFieldsCopy*(sceneId: SceneId): seq[StateField] =
  ## Fresh StateFields owned by the caller — safe from any thread.
  when not keepPublicStateFieldValues:
    withLock sceneRegistryLock:
      if exportedScenes.hasKey(sceneId):
        return exportedScenes[sceneId].publicStateFields
    return @[]
  var values: seq[PublicStateFieldValues]
  {.gcsafe.}:
    withLock sceneRegistryLock:
      if publicStateFieldValues.hasKey(sceneId):
        values = publicStateFieldValues[sceneId]
  for value in values:
    result.add(StateField(
      name: value.name, label: value.label, fieldType: value.fieldType,
      placeholder: value.placeholder, persist: value.persist, access: value.access,
      role: value.role, value: nodeOrNil(value.valueJson), showIf: nodeOrNil(value.showIfJson),
      options: value.options, required: value.required, secret: value.secret,
    ))

proc refreshExportedScenes*() =
  withLock sceneRegistryLock:
    exportedScenes = buildExportedScenesTable(interpretedScenes, uploadedScenes)
    snapshotPublicStateFields(exportedScenes)

proc currentExportedScenesGeneration*(): int =
  withLock sceneRegistryLock:
    return exportedScenesGeneration

proc hasExportedScene*(sceneId: SceneId): bool =
  ## Whether `findExportedScene` finds one: a scene's own settings on a desktop
  ## (`system/sceneSettings#<scene>`) are an instance of the settings' export.
  withLock sceneRegistryLock:
    return exportedScenes.hasKey(sceneId) or
      (isSceneSettings(sceneId.string) and exportedScenes.hasKey(SceneSettingsId.SceneId))

# Snapshot exported scene refs under the registry lock so reload can swap tables safely.
proc findExportedScene*(sceneId: SceneId): Option[ExportedScene] =
  withLock sceneRegistryLock:
    if exportedScenes.hasKey(sceneId):
      return some(exportedScenes[sceneId])
    # A scene's own settings on a desktop (event_loop.settingsWindows): the
    # settings' export, an instance a scene.
    if isSceneSettings(sceneId.string) and exportedScenes.hasKey(SceneSettingsId.SceneId):
      return some(exportedScenes[SceneSettingsId.SceneId])
  none(ExportedScene)

proc knowsSceneFields*(sceneId: string): bool =
  ## Whether `secretStateFieldNames` counts this scene's fields. All the
  ## frame's scenes are held here, so an event that names none is known too.
  ## Safe from any thread.
  {.gcsafe.}:
    sceneId.len == 0 or hasExportedScene(withoutLegacyUploadedPrefix(SceneId(sceneId)))

proc cleanupSceneRuntime*(scene: FrameScene) =
  if not scene.isNil and not scene.wornLayout.isNil:
    cleanupSceneRuntime(scene.wornLayout)
    scene.wornLayout = nil
  if scene.isNil:
    return
  if scene of InterpretedFrameScene:
    let interpreted = InterpretedFrameScene(scene)
    for _, childScene in interpreted.sceneNodes:
      cleanupSceneRuntime(childScene)
    rhythmReleaseScene(scene)
    forgetSceneGraph(interpreted)

proc cleanupSceneTableRuntime*(scenes: Table[SceneId, FrameScene]) =
  for _, scene in scenes:
    cleanupSceneRuntime(scene)

proc publishExportedScenes(
    nextExportedScenes: Table[SceneId, ExportedScene],
    logger: Logger = nil,
    reason = "unknown"
  ) =
  if logger != nil:
    logger.log(%*{
      "event": "reload:step",
      "step": "exportedScenes:publish:start",
      "reason": reason,
      "currentGeneration": exportedScenesGeneration,
      "nextGeneration": exportedScenesGeneration + 1,
      "retiredCount": retiredExportedScenes.len,
      "nextCount": nextExportedScenes.len
    })
  retiredExportedScenes.add(RetiredExportedScenes(
    generation: exportedScenesGeneration,
    scenes: exportedScenes
  ))
  inc exportedScenesGeneration
  exportedScenes = nextExportedScenes
  snapshotPublicStateFields(exportedScenes)
  if logger != nil:
    logger.log(%*{
      "event": "reload:step",
      "step": "exportedScenes:publish:done",
      "reason": reason,
      "currentGeneration": exportedScenesGeneration,
      "retiredCount": retiredExportedScenes.len,
      "exportedCount": exportedScenes.len
    })

proc reclaimRetiredExportedScenes*(
    renderedGeneration: int,
    logger: Logger = nil,
    keepGenerations = 1
  ) =
  let reclaimBeforeGeneration = renderedGeneration - keepGenerations
  if reclaimBeforeGeneration <= 0:
    return

  var reclaimed: seq[RetiredExportedScenes] = @[]
  var remainingRetiredCount = 0
  withLock sceneRegistryLock:
    var kept: seq[RetiredExportedScenes] = @[]
    for entry in retiredExportedScenes:
      if entry.generation < reclaimBeforeGeneration:
        reclaimed.add(entry)
      else:
        kept.add(entry)
    retiredExportedScenes = kept
    remainingRetiredCount = retiredExportedScenes.len

  if reclaimed.len == 0:
    return

  if logger != nil:
    logger.log(%*{
      "event": "reload:step",
      "step": "exportedScenes:reclaim:start",
      "renderedGeneration": renderedGeneration,
      "reclaimBeforeGeneration": reclaimBeforeGeneration,
      "reclaimedCount": reclaimed.len
    })
  reclaimed.setLen(0)
  if logger != nil:
    logger.log(%*{
      "event": "reload:step",
      "step": "exportedScenes:reclaim:done",
      "renderedGeneration": renderedGeneration,
      "reclaimBeforeGeneration": reclaimBeforeGeneration,
      "remainingRetiredCount": remainingRetiredCount
    })

proc reloadInterpretedScenes*(logger: Logger = nil) =
  let freshInterpreted = loadInterpretedScenesFromDisk()
  withLock sceneRegistryLock:
    replaceInterpretedScenesCache(freshInterpreted)
    interpretedScenes = freshInterpreted
    publishExportedScenes(buildExportedScenesTable(interpretedScenes, uploadedScenes), logger, "reload")

proc updateUploadedScenes*(newScenes: Table[SceneId, ExportedInterpretedScene]) =
  withLock sceneRegistryLock:
    setUploadedInterpretedScenes(newScenes)
    uploadedScenes = newScenes
    publishExportedScenes(buildExportedScenesTable(interpretedScenes, uploadedScenes), nil, "upload")


proc getSceneDisplayName*(sceneId: SceneId): Option[string] =
  withLock sceneRegistryLock:
    for (candidateId, sceneName) in systemScenesRegistry.sceneOptions:
      if candidateId == sceneId and sceneName.len > 0:
        return some(sceneName)
    if uploadedScenes.hasKey(sceneId):
      let uploaded = uploadedScenes[sceneId]
      if uploaded.name.len > 0:
        return some(uploaded.name)
    if interpretedScenes.hasKey(sceneId):
      let interpreted = interpretedScenes[sceneId]
      if interpreted.name.len > 0:
        return some(interpreted.name)
    return none(string)

proc getSceneListing*(sceneId: SceneId): tuple[windowSize, icon, category, opens: string] =
  ## What `app.frame.scenes` and the scene switcher list beside the scene's
  ## name (docs/scene-icons.md): its own window size on a desktop
  ## (`settings.windowSize`), its icon, its category and the file types it
  ## opens, "" each for none.
  withLock sceneRegistryLock:
    let scene = uploadedScenes.getOrDefault(sceneId, interpretedScenes.getOrDefault(sceneId, nil))
    if not scene.isNil:
      return (scene.windowSize, scene.icon, scene.category, scene.opens)

proc dynamicSceneCount*(): int =
  ## How many interpreted scenes this frame holds (deployed and uploaded; an
  ## uploaded scene with a deployed scene's id is one scene), for the cloud
  ## hello's `scene_count`. Keys only: the hub thread calls this, and touching
  ## the values would copy the runner's scene refs on a foreign thread (see
  ## publicStateFieldValues).
  withLock sceneRegistryLock:
    result = uploadedScenes.len
    for sceneId in interpretedScenes.keys:
      if not uploadedScenes.hasKey(sceneId):
        inc result

proc getDynamicSceneOptions*(): seq[tuple[id: SceneId, name: string]] =
  withLock sceneRegistryLock:
    for sceneId, scene in interpretedScenes:
      if not uploadedScenes.hasKey(sceneId):
        result.add((sceneId, if scene.name.len > 0: scene.name else: sceneId.string))
    for sceneId, scene in uploadedScenes:
      result.add((sceneId, if scene.name.len > 0: scene.name else: sceneId.string))

var
  lastImageLock: Lock
  lastImage {.guard: lastImageLock.} = newImage(1, 1)
  lastImagePresent = false
  lastPublicStatesLock: Lock
  lastPublicStates {.guard: lastPublicStatesLock.} = %*{}
  lastPublicSceneId {.guard: lastPublicStatesLock.} = "".SceneId
  lastPublicStateUpdates {.guard: lastPublicStatesLock.} = initTable[SceneId, float]()
  lastPersistedStates = %*{}
  lastPersistedSceneId: Option[SceneId] = none(SceneId)
  uploadedScenePayloadLock: Lock
  uploadedScenePayload {.guard: uploadedScenePayloadLock.} = ""
  # The uploaded set is state/uploaded.json's: read from there when asked
  # for, not held in memory (its apps' files are megabytes, and the scenes
  # read them from there too).
  uploadedScenePayloadOnDisk {.guard: uploadedScenePayloadLock.} = false
  # Runtime origin of the uploaded scene set: "cloud" when the payload came in
  # over the provider's set_scenes verb (hub_client stamps it, the payload is
  # persisted verbatim so the stamp survives reboots), "" for local admin
  # uploads. Trust-boundary metadata, not the template-provenance
  # `scene.origin` the editor writes.
  uploadedScenesSource {.guard: uploadedScenePayloadLock.} = ""
  uploadedScenesLoaded = false

# Lets the cloud module recompute the LAN-deny policy when the uploaded scene
# set (and with it the recorded source) changes — scenes.nim cannot import
# hub_client, which imports this module. Registered by startCloudManagement.
var uploadedScenesChangedHook*: proc() {.gcsafe.} = nil

proc setUploadedScenePayload*(payload: string, onDisk = false) =
  ## `onDisk`: the payload is state/uploaded.json's `scenes`, read from there.
  withLock uploadedScenePayloadLock:
    uploadedScenePayload = if onDisk: "" else: payload
    uploadedScenePayloadOnDisk = onDisk

proc setUploadedScenesSource(source: string) =
  withLock uploadedScenePayloadLock:
    uploadedScenesSource = source

proc cloudUploadedScenesResident*(): bool =
  ## True while the resident uploaded scene set was pushed by a cloud
  ## provider. Keeps the private-network deny keyed to the scenes themselves:
  ## a frame demoted out of the managed state still runs them, so it keeps
  ## the deny until they are replaced.
  {.gcsafe.}:
    var isCloud = false
    withLock uploadedScenePayloadLock:
      isCloud = uploadedScenesSource == "cloud"
    isCloud

proc getUploadedScenePayload*(): JsonNode =
  var onDisk = false
  withLock uploadedScenePayloadLock:
    onDisk = uploadedScenePayloadOnDisk
    if not onDisk:
      if uploadedScenePayload.len == 0:
        return %*[]
      return parseJson(uploadedScenePayload)
  try:
    let scenes = parseJson(readTextFile(UPLOADED_SCENES_JSON_PATH)){"scenes"}
    if not scenes.isNil and scenes.kind == JArray:
      return scenes
  except CatchableError:
    discard
  %*[]

proc prunePublicStates*(droppedSceneIds: seq[SceneId], mainSceneId: SceneId) =
  ## Forget the public state of scenes the frame no longer holds; the scene
  ## they showed hands over to `mainSceneId`.
  withLock lastPublicStatesLock:
    for sceneId in droppedSceneIds:
      if lastPublicStates.hasKey(sceneId.string):
        lastPublicStates.delete(sceneId.string)
      lastPublicStateUpdates.del(sceneId)
      if lastPublicSceneId == sceneId:
        lastPublicSceneId = mainSceneId

proc sanitizePathString*(s: string): string =
  var sanitized = newStringOfCap(s.len)
  for ch in s:
    if ch.isAlphaNumeric or ch in ['-', '_', '.']:
      sanitized.add(ch)
    else:
      sanitized.add('_')

  var collapsed = newStringOfCap(sanitized.len)
  var lastWasUnderscore = false
  for ch in sanitized:
    if ch == '_':
      if not lastWasUnderscore:
        collapsed.add(ch)
      lastWasUnderscore = true
    else:
      collapsed.add(ch)
      lastWasUnderscore = false

  var trimmed = collapsed.strip(chars = {'_', '.'})
  if trimmed.len == 0:
    return "untitled"
  if trimmed.len > 120:
    trimmed = trimmed[0 ..< 120]
  return trimmed

proc sceneImageFilename*(sceneId: string): string =
  var safe = ""
  for ch in sceneId:
    if ch.isAlphaNumeric() or ch in {'-', '_', '.'}:
      safe.add(ch)
    else:
      safe.add('_')
  safe = safe.strip(chars = {'_', '.', '-'})
  if safe.len == 0:
    safe = "scene"
  if safe.len > 64:
    safe = safe[0 .. 63]
  safe & "-" & getMD5(sceneId) & ".png"

proc sceneImagesAssetsRoot(assetsPath: string): string =
  normalizedPath(if assetsPath.len > 0: assetsPath else: "/srv/assets")

proc sceneImagePath*(assetsPath: string, sceneId: string): string =
  sceneImagesAssetsRoot(assetsPath) / ".frameos" / "scene_images" / sceneImageFilename(sceneId)

proc sceneImageRelativePath*(assetsPath, path: string): string =
  let root = sceneImagesAssetsRoot(assetsPath)
  let fullPath = normalizedPath(path)
  if fullPath == root:
    ""
  else:
    fullPath[(root.len + 1) .. ^1]

proc sceneImagePng*(assetsPath, sceneId: string): string =
  ## A scene's last snapshot: the memory copy the runner wrote, else one an
  ## older runtime left on the card.
  let path = sceneImagePath(assetsPath, sceneId)
  result = sceneImageMemoryPng(path)
  if result.len == 0 and storedFileExists(path):
    result = readFile(path)

proc sceneImageAgeSeconds*(assetsPath, sceneId: string): float =
  ## Seconds since the snapshot was written, -1 when the scene has none.
  let path = sceneImagePath(assetsPath, sceneId)
  let savedAt = sceneImageMemorySavedAt(path)
  if savedAt >= 0:
    epochTime() - savedAt
  else:
    storedFileAgeSeconds(path)

proc sceneImageExists*(assetsPath: string, sceneId: SceneId): bool =
  let path = sceneImagePath(assetsPath, sceneId.string)
  sceneImageMemoryPng(path).len > 0 or storedFileExists(path)

# How old a per-scene snapshot may get before the next render rewrites it.
#
# The snapshot used to be written once — on the first render of a scene and on
# every scene switch — which meant a frame that sits on one scene showed its
# boot render in the workspace forever. Rewriting on every pass is not the fix
# either: it is a full-canvas copy plus a PNG encode, and a scene on a
# sub-second interval would spend most of its time encoding previews nobody
# asked for. A minute is the compromise: a preview at most a minute behind the
# panel, and at most one encode a minute however fast the scene renders.
const SCENE_IMAGE_MAX_AGE_SECONDS* = 60.0

proc sceneImageIsStale*(assetsPath: string, sceneId: SceneId): bool =
  ## True when the snapshot is missing or older than SCENE_IMAGE_MAX_AGE_SECONDS.
  let age = sceneImageAgeSeconds(assetsPath, sceneId.string)
  age < 0 or age >= SCENE_IMAGE_MAX_AGE_SECONDS

proc sceneStatePath(sceneId: SceneId): string =
  &"{SCENE_STATE_JSON_FOLDER}/scene-{sanitizePathString(sceneId.string)}.json"

proc removePersistedState*(sceneId: SceneId) =
  if lastPersistedStates.hasKey(sceneId.string):
    lastPersistedStates.delete(sceneId.string)
  dropSceneImageMemory(sceneImageFilename(sceneId.string))
  let statePath = sceneStatePath(sceneId)
  try:
    if storedFileExists(statePath):
      removeStoredFile(statePath)
  except OSError:
    discard

proc updateUploadedScenesFromPayload*(
    payload: JsonNode,
    persistPayload: bool = true
  ): tuple[mainScene: Option[SceneId], sceneIds: seq[SceneId]] =
  var scenePayload: JsonNode
  if payload.kind == JObject and payload.hasKey("scenes") and payload["scenes"].kind == JArray:
    scenePayload = payload["scenes"]
  else:
    return (none(SceneId), @[])

  # Runtime origin stamp (hub_client sets "cloud" on the set_scenes verb; the
  # payload round-trips through state/uploaded.json, so the stamp survives a
  # reboot). Cloud-origin payloads repeat the refused-app check the verb
  # dispatcher already ran at transport time: a payload edited on disk, or
  # persisted before a keyword joined the list, must not reach those apps by
  # being replayed at boot.
  let payloadSource = payload{"source"}.getStr("")
  if payloadSource == "cloud":
    let refused = refusedCloudAppKeyword(scenePayload)
    if refused.len > 0:
      log(%*{"event": "uploadScenes:refused", "source": payloadSource,
             "keyword": refused,
             "message": "Cloud-origin scene payload references a refused app; not loading it."})
      return (none(SceneId), @[])

  # nim json -> jsony -> FrameSceneInput
  # clunky but works...
  let payloadString = $scenePayload
  # The apps' files stay in state/uploaded.json, which holds this set from
  # here on (written below, or read from at boot), and an interpreter reads
  # them from there when it starts.
  let sceneInputs = parseInterpretedSceneInputs(payloadString,
    SceneFiles(kind: sfJson, path: UPLOADED_SCENES_JSON_PATH))
  if sceneInputs.len == 0:
    return (none(SceneId), @[])
  # On disk before the scenes are registered: their apps read their files
  # from it.
  if persistPayload:
    payload[DEPLOYED_SCENES_KEY] = %deployedScenesFingerprint()
    writeFileAtomically(UPLOADED_SCENES_JSON_PATH, $payload)

  let newScenes = buildInterpretedScenes(sceneInputs)
  var oldUploaded = initTable[SceneId, ExportedInterpretedScene]()
  withLock sceneRegistryLock:
    oldUploaded = uploadedScenes
  updateUploadedScenes(newScenes)
  setUploadedSceneOrder(sceneInputs.mapIt(it.id))
  setUploadedScenePayload(payloadString, onDisk = true)
  setUploadedScenesSource(payloadSource)
  # The LAN-deny policy keys on the recorded source; recompute it now rather
  # than on the next hub tick (the hub thread idles on a demoted frame).
  if not uploadedScenesChangedHook.isNil:
    uploadedScenesChangedHook()
  # The uploaded set replaces the last one. A scene that left it and that the
  # frame no longer holds at all loses its persisted state; one a deployed
  # scene shares the id (and with it the state file) of keeps it.
  var droppedSceneIds: seq[SceneId] = @[]
  for sceneId in oldUploaded.keys:
    if not newScenes.hasKey(sceneId) and not hasExportedScene(sceneId):
      droppedSceneIds.add(sceneId)
      removePersistedState(sceneId)
  let sceneIds = sceneInputs.mapIt(it.id)
  let oldSceneIds = oldUploaded.keys.toSeq()
  var mainSceneId = sceneInputs[0].id
  if payload{"sceneId"}.getStr("").len > 0:
    let requestedId = withoutLegacyUploadedPrefix(SceneId(payload["sceneId"].getStr()))
    if newScenes.hasKey(requestedId):
      mainSceneId = requestedId
  prunePublicStates(droppedSceneIds, mainSceneId)
  return (some(mainSceneId), sceneIds & oldSceneIds)

proc setLastImage*(image: Image) =
  withLock lastImageLock:
    lastImage = copy(image)
    lastImagePresent = true

proc getLastImageCopy*(): Image =
  ## The last rendered picture, unrotated and unflipped (as `setLastImage`
  ## stored it): the scene switcher's snapshot of it. nil before the first
  ## render.
  if not lastImagePresent:
    return nil
  withLock lastImageLock:
    result = copy(lastImage)

proc lastImagePixels*(): tuple[width, height: int, pixels: seq[ColorRGBX]] =
  ## The last rendered picture's pixels, the caller's own (a value, for another
  ## thread to encode: scene_snapshot_writer.nim). Empty before the first
  ## render.
  if not lastImagePresent:
    return
  withLock lastImageLock:
    result = (lastImage.width, lastImage.height, lastImage.toContiguousSeq())

proc getLastImagePng*(): string =
  if not lastImagePresent:
    raise newException(Exception, "No image rendered yet")
  var copy: seq[ColorRGBX]
  var width, height: int
  withLock lastImageLock:
    copy = lastImage.toContiguousSeq()
    width = lastImage.width
    height = lastImage.height
  return encodePng(width, height, 4, copy[0].addr, copy.len * 4)

proc saveSceneImagePng*(assetsPath: string, sceneId: string, png: string): SceneImageSaveResult =
  ## On an Android frame the PNG is kept in memory and served from there: a
  ## snapshot is a preview, and the card wears out (an eMMC: ~22 MB a day at
  ## one PNG a minute). Gone at a restart; the next render writes it again.
  ## Every other host keeps the file, as before.
  let path = sceneImagePath(assetsPath, sceneId)
  when defined(android):
    putSceneImageMemory(path, png)
  else:
    ensureParentDir(path)
    writeTextFile(path, png)
  SceneImageSaveResult(
    sceneId: sceneId,
    path: path,
    size: png.len,
  )

proc getLastPublicSceneState*(): (SceneId, JsonNode, float) =
  ## The scene on the panel, a copy of its public state and when that last
  ## changed — for callers on other threads that do not need the field
  ## definitions (`/image` only wants the id and the timestamp).
  {.gcsafe.}:
    var sceneId = "".SceneId
    var state = %*{}
    var lastUpdate = 0.0
    withLock lastPublicStatesLock:
      sceneId = lastPublicSceneId
      if lastPublicStates.hasKey(sceneId.string):
        state = lastPublicStates[sceneId.string].copy()
      if lastPublicStateUpdates.hasKey(sceneId):
        lastUpdate = lastPublicStateUpdates[sceneId]
    return (sceneId, state, lastUpdate)

proc shownSceneId*(): SceneId =
  ## The scene on the panel, from any thread.
  {.gcsafe.}:
    withLock lastPublicStatesLock:
      result = lastPublicSceneId

proc getLastPublicState*(): (SceneId, JsonNode, seq[StateField], float) =
  ## Everything handed back is the caller's own: the state is copied under its
  ## lock and the fields are rebuilt from the registry's value snapshot. This
  ## must never return the runner's StateField refs (see publicStateFieldValues).
  let (sceneId, state, lastUpdate) = getLastPublicSceneState()
  return (sceneId, state, publicStateFieldsCopy(sceneId), lastUpdate)

proc getAllPublicStates*(): (SceneId, JsonNode) =
  {.gcsafe.}: # It's fine: state is copied and .publicStateFields don't change
    withLock lastPublicStatesLock:
      return (lastPublicSceneId, lastPublicStates.copy())

proc setLastPublicSceneId*(sceneId: SceneId) =
  if not hasExportedScene(sceneId):
    raise newException(ValueError, "Scene not exported: " & sceneId.string)
  withLock lastPublicStatesLock:
    lastPublicSceneId = sceneId

proc updateLastPublicState*(self: FrameScene) =
  let sceneExport = findExportedScene(self.id)
  if sceneExport.isNone:
    return
  withLock lastPublicStatesLock:
    if not lastPublicStates.hasKey(self.id.string):
      lastPublicStates[self.id.string] = %*{}
    let lastSceneState = lastPublicStates[self.id.string]
    for field in sceneExport.get().publicStateFields:
      let key = field.name
      if self.state.hasKey(key) and self.state[key] != lastSceneState{key}:
        lastSceneState[key] = copy(self.state[key])
    lastPublicStateUpdates[self.id] = epochTime()
  self.lastPublicStateUpdate = epochTime()

# State persistence runs from the render loop; a full SD card must degrade to
# in-memory state, not crash the runner thread. Log failures at most once a
# minute to avoid flooding the log pipeline at one failed write per render.
var lastPersistFailureLoggedAt: float = 0.0

proc persistStateFile(path: string, contents: string) =
  ## Whole or not at all: an Android frame's app kills its runtime to restart
  ## it, and a file cut short read as no state (the frame came back on some
  ## other scene).
  try:
    writeFileAtomically(path, contents)
  except IOError, OSError:
    let now = epochTime()
    if now - lastPersistFailureLoggedAt > 60.0:
      lastPersistFailureLoggedAt = now
      log(%*{"event": "scene:persist:error", "path": path, "error": getCurrentExceptionMsg()})

proc setPersistedStateFromPayload*(sceneId: SceneId, payload: JsonNode) =
  if payload.isNil or payload.kind != JObject:
    return
  if not lastPersistedStates.hasKey(sceneId.string):
    lastPersistedStates[sceneId.string] = %*{}
  let persistedState = lastPersistedStates[sceneId.string]
  for key in payload.keys:
    persistedState[key] = copy(payload[key])
  persistStateFile(&"{SCENE_STATE_JSON_FOLDER}/scene-{sanitizePathString(sceneId.string)}.json", $persistedState)

proc loadPersistedState*(sceneId: SceneId): JsonNode

proc readLayoutState(id: string): JsonNode {.nimcall, gcsafe.} =
  ## Off the disk the first time: nothing else reads the frame's own layout
  ## choice, which is no scene's state, and a layout's may be asked for before
  ## it runs. Kept in memory alone, both were gone after a restart.
  {.cast(gcsafe).}:
    if not lastPersistedStates.hasKey(id):
      discard loadPersistedState(id.SceneId)
      if not lastPersistedStates.hasKey(id):
        lastPersistedStates[id] = newJObject() # none: looked for once
    if lastPersistedStates[id].len > 0:
      result = lastPersistedStates[id]

proc writeLayoutState(id: string, state: JsonNode) {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    setPersistedStateFromPayload(id.SceneId, state)

layoutStateRead = readLayoutState
layoutStateWrite = writeLayoutState

proc migrateLegacyUploadedStateFiles(uploadedSceneIds: seq[SceneId]) =
  ## Runtimes before 2026.10.18 kept an uploaded scene's state in
  ## scene-uploaded_<id>.json. The scene is registered under its own id now,
  ## so that state moves to the scene's own file; the uploaded copy was the
  ## one running, so its state wins over a deployed copy's. Files of scenes
  ## the frame no longer holds go, as that runtime's own sweep did.
  for sceneId in uploadedSceneIds:
    let legacyPath = sceneStatePath(SceneId(LEGACY_UPLOADED_PREFIX & sceneId.string))
    try:
      if storedFileExists(legacyPath):
        writeTextFile(sceneStatePath(sceneId), readTextFile(legacyPath))
        removeStoredFile(legacyPath)
    except IOError, OSError:
      discard
  var ownStateFiles = initTable[string, bool]()
  withLock sceneRegistryLock:
    for sceneId in exportedScenes.keys:
      ownStateFiles[extractFilename(sceneStatePath(sceneId))] = true
  for filePath in walkFiles(&"{SCENE_STATE_JSON_FOLDER}/scene-uploaded_*.json"):
    try:
      if not ownStateFiles.hasKey(extractFilename(filePath)):
        removeStoredFile(filePath)
    except OSError:
      discard

proc dropUploadsTheDeployReplaced(payload: JsonNode): bool =
  ## An uploaded scene stands in for the deployed scene with its id until the
  ## deployed set changes: a deploy after an upload wins. `payload` is the
  ## persisted upload, which records the deployed set it was made over; when
  ## that set has changed since, its scenes that a deployed scene shares an id
  ## with are taken out of it. True when the payload is out of date (scenes
  ## taken out, or no record yet: an older runtime wrote it) and should be
  ## written again.
  let madeOver = payload{DEPLOYED_SCENES_KEY}.getStr("")
  if madeOver == deployedScenesFingerprint() or interpretedScenesLoadError().len > 0:
    # Unchanged, or unreadable right now (a deploy that lost its writes):
    # nothing to compare with.
    return false
  if madeOver.len > 0:
    var kept = newJArray()
    var replaced: seq[string] = @[]
    withLock sceneRegistryLock:
      for scene in payload["scenes"]:
        let sceneId = scene{"id"}.getStr("")
        if sceneId.len > 0 and interpretedScenes.hasKey(SceneId(sceneId)):
          replaced.add(sceneId)
        else:
          kept.add(scene)
    if replaced.len > 0:
      payload["scenes"] = kept
      log(%*{"event": "uploadScenes:replacedByDeploy", "sceneIds": replaced})
  true

proc clearUploadedScenes() =
  var oldUploaded = initTable[SceneId, ExportedInterpretedScene]()
  withLock sceneRegistryLock:
    oldUploaded = uploadedScenes
  updateUploadedScenes(initTable[SceneId, ExportedInterpretedScene]())
  setUploadedScenePayload("")
  setUploadedScenesSource("")
  if not uploadedScenesChangedHook.isNil:
    uploadedScenesChangedHook()
  var droppedSceneIds: seq[SceneId] = @[]
  for sceneId in oldUploaded.keys:
    if not hasExportedScene(sceneId):
      droppedSceneIds.add(sceneId)
      removePersistedState(sceneId)
  prunePublicStates(droppedSceneIds, "".SceneId)
  try:
    if storedFileExists(UPLOADED_SCENES_JSON_PATH):
      removeStoredFile(UPLOADED_SCENES_JSON_PATH)
  except OSError:
    discard

proc readUploadedPayload(): JsonNode =
  ## state/uploaded.json, or nil when there is none worth reading.
  try:
    if storedFileExists(UPLOADED_SCENES_JSON_PATH):
      result = parseJson(readTextFile(UPLOADED_SCENES_JSON_PATH))
  except JsonParsingError, IOError:
    return nil
  if result.isNil or result.kind != JObject or result{"scenes"}.isNil or result["scenes"].kind != JArray:
    return nil

proc loadUploadedScenes*() =
  ## The uploaded scene set the frame held before it started
  ## (state/uploaded.json), registered once, before the first scene is
  ## chosen, minus what a deploy has replaced since.
  if uploadedScenesLoaded:
    return
  uploadedScenesLoaded = true
  var sceneIds: seq[SceneId] = @[]
  let payload = readUploadedPayload()
  if not payload.isNil:
    let outOfDate = dropUploadsTheDeployReplaced(payload)
    if payload["scenes"].len > 0:
      sceneIds = updateUploadedScenesFromPayload(payload, persistPayload = outOfDate).sceneIds
    else:
      clearUploadedScenes()
  migrateLegacyUploadedStateFiles(sceneIds)

proc applyDeployToUploads*() =
  ## After the deployed scenes were read again (a reload, which is how a
  ## deploy lands without a restart): the same rule as at boot.
  let payload = readUploadedPayload()
  if payload.isNil or not dropUploadsTheDeployReplaced(payload):
    return
  if payload["scenes"].len > 0:
    discard updateUploadedScenesFromPayload(payload)
  else:
    clearUploadedScenes()

when defined(testing):
  proc setUploadedScenesLoadedForTest*(value: bool) =
    uploadedScenesLoaded = value

  proc retiredExportedScenesCountForTest*(): int =
    withLock sceneRegistryLock:
      return retiredExportedScenes.len

  proc resetRetiredExportedScenesForTest*() =
    withLock sceneRegistryLock:
      exportedScenesGeneration = 1
      retiredExportedScenes = @[]


proc updateLastPersistedState*(self: FrameScene, shown = true) =
  ## `shown`: this is the frame's scene, the one a restart comes back to. Not
  ## one that runs in a window beside it, nor one the frame left while its
  ## render was under way.
  let sceneExport = findExportedScene(self.id)
  if sceneExport.isNone:
    return
  let exported = sceneExport.get()
  let persistedStateKeys = exported.persistedStateKeys
  let declaredFields = declaredStateFields(exported)
  var hasChanges = false
  # A field still on the scene's declared default is not worth a file:
  # persisting it would pin the old value when the scene is redeployed with a
  # new default (the refresh interval, an album id...), and the editor's
  # change would never reach the frame. Once somebody customizes it, it
  # persists like any other field, and going back to the default drops it.
  proc worthPersisting(key: string): bool =
    if not self.state.hasKey(key):
      return false
    if exported.refreshIntervalImplicit and key == exported.refreshIntervalKey:
      return parseRefreshSeconds(self.state[key]) != exported.refreshIntervalDefault
    worthPersistingState(declaredFields, key, self.state[key])
  if not lastPersistedStates.hasKey(self.id.string):
    discard loadPersistedState(self.id)
  if not lastPersistedStates.hasKey(self.id.string):
    lastPersistedStates[self.id.string] = %*{}
  let persistedState = lastPersistedStates[self.id.string]
  for key in persistedState.keys.toSeq():
    if key notin persistedStateKeys:
      persistedState.delete(key)
      hasChanges = true
  for key in persistedStateKeys:
    let keep = worthPersisting(key)
    if keep and self.state[key] != persistedState{key}:
      persistedState[key] = copy(self.state[key])
      hasChanges = true
    elif not keep and persistedState.hasKey(key):
      persistedState.delete(key)
      hasChanges = true
  if hasChanges:
    let statePath = &"{SCENE_STATE_JSON_FOLDER}/scene-{sanitizePathString(self.id.string)}.json"
    if persistedState.len > 0:
      persistStateFile(statePath, $persistedState)
    else:
      try:
        if storedFileExists(statePath):
          removeStoredFile(statePath)
      except OSError:
        discard
  self.lastPersistedStateUpdate = epochTime()
  if shown and not systemScenes.hasKey(self.id) and not isSceneSettings(self.id.string):
    # Persist the sceneId to know where to come back to. Do not persist system scenes.
    if lastPersistedSceneId.isNone() or lastPersistedSceneId.get() != self.id:
      persistStateFile(&"{SCENE_STATE_JSON_FOLDER}/scene.json", $(%*{"sceneId": self.id.string}))
      lastPersistedSceneId = some(self.id)

proc loadPersistedState*(sceneId: SceneId): JsonNode =
  try:
    let persisted = parseJson(readTextFile(&"{SCENE_STATE_JSON_FOLDER}/scene-{sanitizePathString(sceneId.string)}.json"))
    if persisted.kind == JObject:
      lastPersistedStates[sceneId.string] = copy(persisted)
      return persisted
    return %*{}
  except JsonParsingError, IOError:
    return %*{}

# ---------------------------------------------------------------------------
# What a layout keeps through a restart (docs/scene-layouts.md "Windows").

const
  DESKTOP_STATE_PATH = &"{SCENE_STATE_JSON_FOLDER}/desktop.json"
  DESKTOP_STARTS_LIMIT = 3
    ## Starts in a row that did not last: the desktop is left out of the next.

var
  desktopWritten = "" ## what desktop.json holds
  desktopSeen = "" ## the last look at the desktop, written once it holds still
  desktopStarts = 0 ## starts on this desktop that have not lasted yet

proc keepLayoutFields(layout: FrameScene, exported: ExportedScene) =
  ## A layout's own fields on disk (where a desktop's icons are, the page a
  ## contents list is on). The private ones alone: its public ones are the
  ## install's to set, or the frame page's, which keeps them itself.
  let declared = declaredStateFields(exported)
  let kept = savedLayoutState(layout.id.string)
  var next: JsonNode
  for key in exported.persistedStateKeys:
    if exported.publicStateFields.anyIt(it.name == key) or not declared.anyIt(it.name == key):
      continue
    let value = layout.state{key}
    let before = if kept.isNil: nil else: kept{key}
    if value.isNil or (if before.isNil: not worthPersistingState(declared, key, value) else: value == before):
      continue
    if next.isNil:
      next = if kept.isNil: newJObject() else: copy(kept)
    next[key] = copy(value)
  if not next.isNil:
    saveLayoutState(layout.id.string, next)

proc keepDesktop*(layout: FrameScene, now = false) =
  ## The layout the frame wears, looked at every few seconds: its own fields,
  ## and a desktop's windows (which are open, where, in what order), for the
  ## next start. Written when two looks agree, so a window under way is not,
  ## or `now` (the runtime is about to go).
  if layout.isNil or layout.state.isNil or layout.state.kind != JObject:
    return
  let sceneExport = findExportedScene(layout.id)
  if sceneExport.isNone:
    return
  let exported = sceneExport.get()
  keepLayoutFields(layout, exported)
  let open = layout.state{"openScenes"}
  if open.isNil or open.kind != JArray:
    return # no desktop of windows
  # What its app keeps by itself. Its fields have their own places, and its
  # theme is made from them by the layout's code, which may be newer next time.
  let declared = declaredStateFields(exported)
  let state = newJObject()
  for key, value in layout.state.pairs:
    if key notin ["theme", "themeOf", exported.refreshIntervalKey] and not declared.anyIt(it.name == key):
      state[key] = value
  let text = $(%*{"layout": layout.id.string, "starts": desktopStarts, "state": state})
  if text == desktopWritten:
    return
  if not now and text != desktopSeen:
    desktopSeen = text
    return
  persistStateFile(DESKTOP_STATE_PATH, text)
  desktopWritten = text

proc desktopLasted*() =
  ## The frame has run on its desktop for a while: the next start may too.
  desktopStarts = 0

proc keptDesktop*(): tuple[layoutId: string, state: JsonNode] =
  ## The desktop as the runtime before this one left it, "" for none. One the
  ## frame went down with several times in a row (more windows than its memory
  ## holds) is left out: every start would open it again.
  desktopWritten = ""
  desktopSeen = ""
  desktopStarts = 0
  try:
    let kept = parseJson(readTextFile(DESKTOP_STATE_PATH))
    let state = kept{"state"}
    if state.isNil or state.kind != JObject:
      return
    let starts = kept{"starts"}.getInt()
    if starts >= DESKTOP_STARTS_LIMIT:
      log(%*{"event": "desktop:skipped", "starts": starts})
      return
    desktopStarts = starts + 1
    kept["starts"] = %desktopStarts
    desktopWritten = $kept
    persistStateFile(DESKTOP_STATE_PATH, desktopWritten)
    result = (kept{"layout"}.getStr(), state)
  except JsonParsingError, IOError, OSError:
    discard

proc loadLastScene*(): Option[SceneId] =
  try:
    let json = parseJson(readTextFile(&"{SCENE_STATE_JSON_FOLDER}/scene.json"))
    if json.hasKey("sceneId"):
      result = some(withoutLegacyUploadedPrefix(SceneId(json["sceneId"].getStr())))
      lastPersistedSceneId = result
  except JsonParsingError, IOError:
    return none(SceneId)

proc getFirstSceneId*(): SceneId =
  ## The scene to start with: the one the frame showed last, while it still
  ## has it; else one of its own scenes; else the status screen.
  {.gcsafe.}:
    loadUploadedScenes()
    let lastSceneId = loadLastScene()
    if lastSceneId.isSome() and hasExportedScene(lastSceneId.get()):
      return lastSceneId.get()
    withLock sceneRegistryLock:
      # The first of the frame's list, as everybody sees it: the tables below
      # are in no order.
      for sceneId in sceneOrderSnapshot():
        if exportedScenes.hasKey(sceneId):
          return sceneId
      # Never a layout: it has nothing to show on its own.
      for key, scene in uploadedScenes.pairs:
        if not (scene of ExportedInterpretedScene and ExportedInterpretedScene(scene).isLayout):
          return key
      for key, scene in interpretedScenes.pairs:
        if not (scene of ExportedInterpretedScene and ExportedInterpretedScene(scene).isLayout):
          return key
      let indexSceneId = "system/index".SceneId
      if systemScenes.hasKey(indexSceneId):
        return indexSceneId
      if len(systemScenes) > 0:
        for key in keys(systemScenes):
          return key
  return "".SceneId
