## The scene's refresh interval as a state field.
##
## Every scene has one state key that holds "seconds between renders":
##
## - a field marked `role: "refreshInterval"` (the first one wins), else
## - a float or integer field literally named `refreshInterval`, else
## - an implicit public field `refreshInterval`, seeded from
##   `settings.refreshInterval` and appended after the scene's own fields, so
##   every control surface (the /c panel, the admin UI, the cloud) ends with
##   "Refresh interval (seconds)".
##
## A field the scene declares stays where the scene put it: declaring it is
## how an author decides where the control goes, what it is called, and — with
## `access: "private"` — that people do not get one. (A `refreshInterval`
## field of any other type is the scene using the name for something else:
## it is left alone and no implicit field is added over it.)
##
## The runtime reads the interval back out of the scene's state after every
## run, so `frameos.setState("refreshInterval", 60)`, a logic/setAsState node,
## a setSceneState from a control panel and a schedule's state all do the same
## thing. (logic/nextSleepDuration and frameos.setNextSleep() are something
## else: a one-time override of the sleep after the current render, which
## leaves the interval alone.) The same rules live in
## `frontend/src/utils/refreshInterval.ts`, `frameos/wasm/src/refreshInterval.ts`
## and `backend/app/utils/refresh_interval.py`; keep them in step.

import std/[json, math, strutils]
import frameos/types

const
  RefreshIntervalRole* = "refreshInterval"
  RefreshIntervalFieldName* = "refreshInterval"
  RefreshIntervalLabel* = "Refresh interval (seconds)"
  DefaultRefreshIntervalSeconds* = 300.0

proc isNumericFieldType(fieldType: string): bool =
  fieldType == "float" or fieldType == "integer"

proc refreshIntervalFieldIndex*(fields: seq[StateField]): int =
  ## Index of the field that carries the refresh interval, -1 when the scene
  ## declares none. An explicit role beats the literal name, and the name only
  ## counts on a numeric field.
  for i, field in fields:
    if not field.isNil and field.role == RefreshIntervalRole:
      return i
  for i, field in fields:
    if not field.isNil and field.name == RefreshIntervalFieldName and isNumericFieldType(field.fieldType):
      return i
  -1

proc refreshIntervalNameTaken*(fields: seq[StateField]): bool =
  ## The scene has a `refreshInterval` field (of whatever type), so an
  ## implicit one cannot be added next to it.
  for field in fields:
    if not field.isNil and field.name == RefreshIntervalFieldName:
      return true
  false

proc parseRefreshSeconds*(value: JsonNode): float =
  ## Lenient on purpose: control forms deliver numbers as strings. Returns 0
  ## for anything that is not a positive, finite number of seconds.
  if value.isNil:
    return 0.0
  var seconds = 0.0
  case value.kind
  of JInt: seconds = value.getInt().float
  of JFloat: seconds = value.getFloat()
  of JString:
    try:
      seconds = parseFloat(value.getStr().strip())
    except ValueError:
      return 0.0
  else:
    return 0.0
  if seconds > 0.0 and seconds.classify notin {fcNan, fcInf, fcNegInf}: seconds else: 0.0

proc refreshIntervalFromState*(state: JsonNode, key: string, fallback: float): float =
  if key.len > 0 and not state.isNil and state.kind == JObject and state.hasKey(key):
    let seconds = parseRefreshSeconds(state[key])
    if seconds > 0.0:
      return seconds
  fallback

proc implicitRefreshIntervalField*(defaultSeconds: float): StateField =
  StateField(
    name: RefreshIntervalFieldName,
    label: RefreshIntervalLabel,
    fieldType: "float",
    value: %defaultSeconds,
    persist: "disk",
    access: "public",
    role: RefreshIntervalRole,
  )

type ResolvedRefreshInterval* = object
  fields*: seq[StateField] ## the scene's fields in their own order, plus the implicit one last
  key*: string             ## the state key that holds the interval ("" = settings only)
  defaultSeconds*: float   ## what the scene ships with
  implicit*: bool          ## the field was added here, not declared by the scene

proc resolveRefreshInterval*(fields: seq[StateField], settingsSeconds: float): ResolvedRefreshInterval =
  let settingsDefault = if settingsSeconds > 0.0: settingsSeconds else: DefaultRefreshIntervalSeconds
  result.fields = fields
  result.defaultSeconds = settingsDefault
  let index = refreshIntervalFieldIndex(fields)
  if index >= 0:
    let field = fields[index]
    result.key = field.name
    let declared = parseRefreshSeconds(field.value)
    if declared > 0.0:
      result.defaultSeconds = declared
  elif not refreshIntervalNameTaken(fields):
    result.fields.add(implicitRefreshIntervalField(settingsDefault))
    result.key = RefreshIntervalFieldName
    result.implicit = true

proc ownRefreshInterval*(scene: FrameScene): float =
  ## The interval the scene's own state holds, before its embedded scenes or
  ## its layout move it.
  if scene.isNil:
    return 0.0
  if scene.refreshIntervalKey.len == 0:
    return (if scene.refreshFollowsChildren or scene.layoutPaced: scene.refreshIntervalDefault
            else: scene.refreshInterval)
  refreshIntervalFromState(scene.state, scene.refreshIntervalKey, scene.refreshIntervalDefault)

proc contentInterval*(scene: FrameScene): float =
  ## How long the scene itself may wait, its layout aside. A generated split
  ## draws nothing that changes with time: it waits for its first panel, and
  ## its own interval only holds it back on a display that cannot show frames
  ## back to back. A JSX `<Scene>` brings the scene forward instead: the rest
  ## of the UI still has its own interval (scene_rhythm.nim). Not on such a
  ## display: there the scene's own interval is the fastest it renders, as a
  ## split's is (a panel at 24 fps must not make e-paper refresh back to
  ## back, and a graph's scene nodes, which are `<Scene>`s now, never did).
  let own = ownRefreshInterval(scene)
  if scene.refreshFollowsChildren and scene.followInterval >= 0:
    if scene.holdsIntervalFloor: max(own, scene.followInterval) else: scene.followInterval
  elif scene.embedPaced:
    if scene.holdsIntervalFloor: own else: min(own, scene.followInterval)
  else:
    own

proc syncRefreshInterval*(scene: FrameScene) =
  ## `FrameScene.refreshInterval` is what every host's render loop reads; the
  ## scene's state, its embedded scenes and its layout are where it comes from.
  if scene.isNil:
    return
  if scene.layoutPaced:
    scene.refreshInterval = scene.layoutInterval
  elif scene.refreshFollowsChildren and scene.followInterval >= 0 or scene.embedPaced:
    scene.refreshInterval = contentInterval(scene)
  elif scene.refreshIntervalKey.len > 0:
    scene.refreshInterval = refreshIntervalFromState(
      scene.state, scene.refreshIntervalKey, scene.refreshIntervalDefault)
