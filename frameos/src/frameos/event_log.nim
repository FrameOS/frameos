## What the frame log may say about a scene event. The log is stored by the
## control plane and, with telemetry on, sent to the cloud — so a key event is
## logged by name and never with its payload: from the moment a scene has a
## text field, anything else makes the frame a keylogger. Pointer and wheel
## events are not logged at all (one per motion report). A field a scene marks
## `secret` (an API key, a token) is logged by name, its value `[redacted]`,
## and scenes pushed to the frame by their ids and names.
##
## Which event is which is the `log` column of docs/events-contract.json.

import std/json
import ./events

export events.eventIsLogged, events.eventLogsPayload

const RedactedValue* = "[redacted]"

proc isSaid(value: JsonNode): bool =
  ## Whether there is anything to hide: a cleared field shows as cleared.
  value.kind != JNull and not (value.kind == JString and value.getStr().len == 0)

proc addSecretFields(scenes: JsonNode, names: var seq[string]) =
  ## The secret fields of the scenes a payload brings (`uploadScenes`), which
  ## no host knows yet.
  for scene in scenes.elems:
    let fields = scene{"fields"}
    if fields.isNil or fields.kind != JArray: continue
    for field in fields.elems:
      let secret = field{"secret"}
      if not secret.isNil and secret.kind == JBool and secret.getBool():
        let name = field{"name"}.getStr()
        if name.len > 0 and name notin names:
          names.add name

proc sceneNames(scenes: JsonNode): JsonNode =
  ## The scenes a payload brings, as the log says them: which ones. What they
  ## hold is a push of its own (megabytes), and a key typed into a node's
  ## config is marked secret nowhere in it.
  result = newJArray()
  for scene in scenes.elems:
    let said = newJObject()
    for key in ["id", "name"]:
      let value = scene{key}
      if not value.isNil: said[key] = value
    result.elems.add said

proc withoutSecrets(node: JsonNode, names: openArray[string]): JsonNode =
  ## `node` with the value of every key in `names` redacted. What holds none
  ## is `node` itself: a payload is the scene's too and is never changed, and
  ## only what changes is copied.
  proc isSame(a, b: JsonNode): bool = cast[pointer](a) == cast[pointer](b)
  result = node
  case node.kind
  of JObject:
    for key, value in node.pairs:
      let kept = if key in names and value.isSaid: newJString(RedactedValue)
                 else: withoutSecrets(value, names)
      if not isSame(kept, value):
        if isSame(result, node):
          result = newJObject()
          for each, was in node.pairs:
            result[each] = was
        result[key] = kept
  of JArray:
    for i, item in node.elems:
      let kept = withoutSecrets(item, names)
      if not isSame(kept, item):
        if isSame(result, node):
          result = JsonNode(kind: JArray, elems: node.elems)
        result.elems[i] = kept
  else: discard

proc loggedPayload*(payload: JsonNode, secretFields: openArray[string] = [],
                    unknownScene = false): JsonNode =
  ## An event's payload as the log may hold it. `secretFields`: the names of
  ## the scenes' secret fields. `unknownScene`: the scene its `state` is for is
  ## not one whose fields the host knows (an ESP32's is on flash until it
  ## shows), so nobody can say which are secret: all of them are redacted.
  if payload.isNil:
    return newJNull()
  var names = @secretFields
  let
    scenes = payload{"scenes"}
    state = payload{"state"}
    brings = not scenes.isNil and scenes.kind == JArray
    hides = unknownScene and not brings and not state.isNil and state.kind == JObject
  if brings:
    addSecretFields(scenes, names)
  elif not hides:
    return withoutSecrets(payload, names)
  let rest = newJObject()
  result = newJObject()
  for key, value in payload.pairs:
    if brings and key == "scenes":
      result[key] = sceneNames(scenes)
    elif hides and key == "state":
      let hidden = newJObject()
      for field, was in state.pairs:
        hidden[field] = if was.isSaid: newJString(RedactedValue) else: was
      result[key] = hidden
    else:
      rest[key] = value
  for key, value in withoutSecrets(rest, names).pairs:
    result[key] = value

proc withEventPayload*(entry: JsonNode, event: string, payload: JsonNode,
                       secretFields: openArray[string] = [], unknownScene = false): JsonNode =
  ## `entry` with the event's payload added, when that event's payload may be
  ## logged at all.
  if eventLogsPayload(event):
    entry["payload"] = loggedPayload(payload, secretFields, unknownScene)
  entry
