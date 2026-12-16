# values.nim
import std/[json]
import frameos/utils/json_depth
import strutils
import pixie
import options
import frameos/types

# ---------- Constructors ----------
proc VString*(s: string): Value {.inline.} = Value(kind: fkString, s: s)
proc VText*(s: string): Value {.inline.} = Value(kind: fkText, s: s)
proc VFloat*(x: float | float32 | float64): Value {.inline.} =
  Value(kind: fkFloat, f: x.float64)
proc VInt*(x: int | int32 | int64): Value {.inline.} =
  Value(kind: fkInteger, i: x.int64)
proc VBool*(x: bool): Value {.inline.} = Value(kind: fkBoolean, b: x)
proc VColor*(c: Color): Value = Value(kind: fkColor, col: c)
proc VJson*(n: JsonNode): Value {.inline.} = Value(kind: fkJson, j: n)
proc VImage*(im: Image): Value {.inline.} = Value(kind: fkImage, img: im)
proc VSpool*(sp: Spool): Value {.inline.} = Value(kind: fkSpool, sp: sp)
proc VNode*(nodeId: NodeId): Value {.inline.} = Value(kind: fkNode, nId: nodeId)
proc VScene*(sceneId: SceneId): Value {.inline.} = Value(kind: fkScene, sId: sceneId)
proc VNone*(): Value {.inline.} = Value(kind: fkNone)

# Optional: lightweight implicit conversions for convenience.
converter toValue*(s: string): Value = VString(s) # use VText(...) when you need 'text'
converter toValue*(x: int): Value = VInt(x)
converter toValue*(x: float): Value = VFloat(x)
converter toValue*(x: bool): Value = VBool(x)
converter toValue*(c: Color): Value = VColor(c)
converter toValue*(j: JsonNode): Value = VJson(j)
converter toValue*(im: Image): Value = VImage(im)
converter toValue*(sp: Spool): Value = VSpool(sp)
converter toValue*(n: NodeId): Value = VNode(n)
converter toValue*(s: SceneId): Value = VScene(s)

# ---------- Accessors (checked) ----------
template expectKind(v: Value; k: FieldKind) =
  if v.kind != k:
    raise newException(ValueError, "Value is " & $v.kind & ", expected " & $k)

proc asString*(v: Value): string =
  ## Materializes a spooled value, which is the tier floor: every existing
  ## consumer keeps working unchanged, it just pays for the bytes. Consumers
  ## that can fold incrementally should reach for `asSpool` instead.
  if v.kind == fkSpool:
    return v.sp.materialize()
  if v.kind notin {fkString, fkText}:
    raise newException(ValueError, "Value is " & $v.kind & ", expected fkString or fkText")
  v.s

proc asSpool*(v: Value): Spool =
  ## The bytes without materializing them. A plain string value answers as an
  ## in-memory spool, so a consumer written against this API does not have to
  ## care which tier it got.
  case v.kind
  of fkSpool: v.sp
  of fkString, fkText: newMemorySpool(v.s)
  else:
    raise newException(ValueError, "Value is " & $v.kind & ", expected a string or spool")
proc asFloat*(v: Value): float64 {.inline.} =
  case v.kind
  of fkFloat:
    v.f
  of fkInteger:
    v.i.float64
  else:
    raise newException(ValueError, "Value is " & $v.kind & ", expected fkFloat or fkInteger")
proc asInt*(v: Value): int64 {.inline.} = v.expectKind fkInteger; v.i
proc asBool*(v: Value): bool {.inline.} = v.expectKind fkBoolean; v.b
proc asColor*(v: Value): Color = (doAssert v.kind == fkColor; v.col)
proc asJson*(v: Value): JsonNode {.inline.} = v.expectKind fkJson; v.j
proc asImage*(v: Value): Image {.inline.} = v.expectKind fkImage; v.img
proc asNode*(v: Value): NodeId {.inline.} = v.expectKind fkNode; v.nId
proc asScene*(v: Value): SceneId {.inline.} = v.expectKind fkScene; v.sId
proc isNone*(v: Value): bool {.inline.} = v.kind == fkNone

# ---------- Debug string (safe; doesn’t dump big payloads) ----------
proc `$`*(v: Value): string =
  case v.kind
  of fkString: "string(" & $min(v.s.len, 64) & " chars)"
  of fkSpool: "spool(" & $v.sp.len & " bytes, " & (if v.sp.isFileBacked(): "file" else: "memory") & ")"
  of fkText: "text(" & $min(v.s.len, 64) & " chars)"
  of fkFloat: "float(" & $v.f & ")"
  of fkInteger: "integer(" & $v.i & ")"
  of fkBoolean: "boolean(" & $v.b & ")"
  of fkColor: "color(rgb:" & $v.col.r & "," & $v.col.g & "," & $v.col.b & ")"
  of fkJson: "json(" & $v.j.kind & ")"
  of fkImage: "image(" & $v.img.width & "x" & $v.img.height & ")"
  of fkNode: "node(" & $v.nId & ")"
  of fkScene: "scene(" & $v.sId & ")"
  of fkNone: "none"

proc approxByteSize*(j: JsonNode, depth = 0): int =
  ## Roughly how much memory a JSON tree holds. Not exact — it counts payload,
  ## not std/json's per-node overhead — and deliberately cheap, since this runs
  ## per node per render in debug mode.
  if j.isNil or depth > 32:
    return 0
  case j.kind
  of JString: result = j.getStr().len
  of JInt, JFloat: result = 8
  of JBool: result = 1
  of JNull: result = 0
  of JArray:
    for item in j.items:
      result += approxByteSize(item, depth + 1)
  of JObject:
    for key, item in j.pairs:
      result += key.len + approxByteSize(item, depth + 1)

proc approxByteSize*(v: Value): int =
  ## What this value costs to hold, for the memory profile in debug mode.
  ## Images dominate everything else by orders of magnitude, which is the whole
  ## point of measuring (docs/value-pipeline.md, phase 0).
  case v.kind
  of fkString, fkText: v.s.len
  of fkSpool:
    # What it costs to HOLD, which for a file-backed spool is a window, not the
    # body — that is the whole point of the tier.
    if v.sp.isFileBacked(): DefaultWindowBytes else: v.sp.len
  of fkJson: approxByteSize(v.j)
  of fkImage:
    if v.img.isNil: 0 else: v.img.byteSize
  else: 0

proc valueToJson*(v: Value): JsonNode =
  ## Convert interpreter Value -> JsonNode so we can write into scene.state.
  case v.kind
  of fkString, fkText: %* v.s
  of fkSpool: %* v.sp.materialize()
  of fkFloat: %* v.f
  of fkInteger: %* v.i
  of fkBoolean: %* v.b
  of fkColor: %* v.col.toHtmlHex # store colors as "#RRGGBB"
  of fkJson: v.j
  of fkNode: %* v.nId.int # store node ids as ints
  of fkScene: %* v.sId.string # store scene ids as strings
  of fkImage: # images cannot be serialized to json; log and drop
    newJNull()
  of fkNone:
    newJNull()

proc parseBoolish*(s: string): bool =
  let t = s.toLowerAscii()
  result = (t in ["true", "1", "yes", "y"])

# What a field of a type holds of a JSON value: one rule each, for the JSON
# a scene's state and an app's config are kept as (`typedJson`) and for a
# `Value` (`valueFromJsonByType`).

proc fieldInt*(j: JsonNode): int64 =
  ## 64 bits on every host: an ESP32's int is 32 (a timestamp overflowed it).
  if j.kind == JInt:
    result = j.getBiggestInt().int64
  elif j.kind == JFloat:
    result = int64(j.getFloat())
  elif j.kind == JString:
    try: result = parseBiggestInt(j.getStr()).int64
    except CatchableError: discard

proc fieldFloat*(j: JsonNode): float =
  if j.kind == JFloat:
    result = j.getFloat()
  elif j.kind == JInt:
    result = j.getBiggestInt().float
  elif j.kind == JString:
    try: result = parseFloat(j.getStr())
    except CatchableError: discard

proc fieldBool(j: JsonNode): bool =
  if j.kind == JBool:
    result = j.getBool()
  elif j.kind == JString:
    result = parseBoolish(j.getStr())

proc fieldColor(j: JsonNode): Color =
  if j.kind == JString:
    try: return parseHtmlColor(j.getStr())
    except CatchableError: discard
  parseHtmlColor("#000000")

proc fieldNode(j: JsonNode): int =
  if j.kind == JInt:
    result = j.getInt()
  elif j.kind == JFloat:
    result = int(j.getFloat())
  elif j.kind == JString:
    try: result = parseInt(j.getStr())
    except CatchableError: discard

proc fieldText(j: JsonNode): string =
  ## A string, a text, a select, anything unknown.
  if j.kind == JString: j.getStr() else: $j

proc typedJson*(value: JsonNode; fieldType: string): JsonNode =
  ## `value` as a field of this type holds it, as JSON: what a scene's state
  ## is seeded with and an app's config is given. The same value
  ## `valueToJson(valueFromJsonByType(value, fieldType))` is
  ## (tests/test_values.nim holds the two together), with no `Value` made.
  let j = if value.isNil: newJNull() else: value
  case fieldType
  of "integer": newJInt(fieldInt(j))
  of "float": newJFloat(fieldFloat(j))
  of "boolean": newJBool(fieldBool(j))
  of "color": newJString(fieldColor(j).toHtmlHex) # "#RRGGBB"
  of "json": j
  of "node": newJInt(fieldNode(j))
  of "scene": newJString(if j.kind == JString: j.getStr() else: "")
  else: newJString(fieldText(j))

proc valueFromJsonByType*(j: JsonNode; fieldType: string): Value =
  if j.isNil:
    return valueFromJsonByType(newJNull(), fieldType)
  case fieldType
  of "integer": VInt(fieldInt(j))
  of "float": VFloat(fieldFloat(j))
  of "boolean": VBool(fieldBool(j))
  of "color": VColor(fieldColor(j))
  of "json": VJson(j)
  of "node": VNode(NodeId(fieldNode(j)))
  of "scene": VScene(SceneId(if j.kind == JString: j.getStr() else: ""))
  else: VString(fieldText(j))

proc eventFilterValue*(value: JsonNode): string =
  ## A listener filter's (or an event map rule's) value as the string the
  ## payload is compared with: "" for nothing, numbers and booleans spelled
  ## out, strings trimmed.
  if value.isNil:
    return ""
  case value.kind
  of JString:
    return strip(value.getStr())
  of JInt:
    return $value.getBiggestInt()
  of JFloat:
    return $value.getFloat()
  of JBool:
    if value.getBool():
      return "true"
    return "false"
  of JNull:
    return "null"
  else:
    return $value

proc eventPayloadValueMatches*(payload: JsonNode, key: string, expected: string): bool =
  ## Event listener filters: does the payload's value for key match the
  ## configured filter string? Empty filters match anything.
  if expected.len == 0:
    return true
  if payload.isNil or payload.kind != JObject or not payload.hasKey(key):
    return false
  let value = payload[key]
  case value.kind
  of JString:
    return value.getStr() == expected
  of JInt:
    return $value.getBiggestInt() == expected
  of JFloat:
    return $value.getFloat() == expected
  of JBool:
    if value.getBool():
      return expected == "true"
    return expected == "false"
  of JNull:
    return expected == "null"
  else:
    return $value == expected

# ------------------------------------------------- state field defaults

proc stateFieldSeed*(field: StateField): JsonNode =
  ## What a scene's `init` seeds `state[field.name]` with: the declared
  ## default converted to the field's runtime type, or nil when the field
  ## seeds nothing (no default, a null, an empty string). The one place this
  ## conversion lives: the interpreter seeds with it and the two state
  ## persisters compare against it.
  if field.isNil or field.value.isNil or field.value.kind == JNull:
    return nil
  if field.value.kind == JString and field.value.getStr().len == 0:
    return nil
  var seedValue = field.value
  if field.fieldType == "json" and seedValue.kind == JString:
    # A json field's default may be written as a string: parse it
    try:
      seedValue = parseJsonBounded(seedValue.getStr())
    except CatchableError:
      discard
  typedJson(seedValue, field.fieldType)

proc stateAtDeclaredDefault*(field: StateField, value: JsonNode): bool =
  ## The live value is the field's declared default, so a state file would
  ## only pin it: after a redeploy with a new default the file would win and
  ## the editor's change would never reach the frame. Control forms and
  ## state events deliver numbers as strings and floats as ints, so the live
  ## value is compared in the field's type, the way `init` would seed it.
  if value.isNil:
    return false
  let seed = stateFieldSeed(field)
  if seed.isNil:
    # A field that seeds nothing: an empty value is what a fresh init leaves
    # (no key at all), so there is nothing to remember either
    return value.kind == JNull or (value.kind == JString and value.getStr().len == 0)
  if value == seed:
    return true
  try:
    typedJson(value, field.fieldType) == seed
  except CatchableError:
    false

proc declaredStateFields*(exported: ExportedScene): seq[StateField] =
  ## Every field the scene declares, defaults included: all of them for an
  ## interpreted scene, only the public ones for a native one (its private
  ## persisted fields keep persisting unconditionally).
  if exported.isNil:
    return @[]
  if exported of ExportedInterpretedScene:
    let fields = ExportedInterpretedScene(exported).stateFields
    if fields.len > 0:
      return fields
  exported.publicStateFields

proc worthPersistingState*(fields: seq[StateField], key: string, value: JsonNode): bool =
  ## A persisted key earns its place in the state file once it leaves the
  ## declared default; a key no field declares always does.
  for field in fields:
    if field.name == key:
      return not stateAtDeclaredDefault(field, value)
  true
