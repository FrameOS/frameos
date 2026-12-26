## What the frame log may say about a scene event. The log is stored by the
## control plane and, with telemetry on, sent to the cloud — so a key event is
## logged by name and never with its payload: from the moment a scene has a
## text field, anything else makes the frame a keylogger. Pointer and wheel
## events are not logged at all (one per motion report). A field a scene marks
## `secret` (an API key, a token) is logged by name, its value `[redacted]`.
##
## Which event is which is the `log` column of docs/events-contract.json.

import std/json
import ./events

export events.eventIsLogged, events.eventLogsPayload

const RedactedValue* = "[redacted]"

proc declaresSecret(node: JsonNode): bool =
  ## A scene's field, as its JSON says it, with `secret: true`.
  let secret = node{"secret"}
  not secret.isNil and secret.kind == JBool and secret.getBool()

proc addSecretFields(node: JsonNode, names: var seq[string]) =
  ## The secret fields of the scenes a payload brings (`uploadScenes`), which
  ## no host knows yet.
  case node.kind
  of JObject:
    if node.declaresSecret():
      let name = node{"name"}.getStr()
      if name.len > 0 and name notin names:
        names.add name
    for _, value in node.pairs:
      addSecretFields(value, names)
  of JArray:
    for item in node.elems:
      addSecretFields(item, names)
  else: discard

proc withoutSecrets(node: JsonNode, names: openArray[string]): JsonNode =
  ## `node` with the value of every key in `names`, and the default of every
  ## secret field, redacted. What holds none is `node` itself: a payload is
  ## the scene's too and is never changed, and only what changes is copied.
  proc isSame(a, b: JsonNode): bool = cast[pointer](a) == cast[pointer](b)
  result = node
  case node.kind
  of JObject:
    let secretField = node.declaresSecret()
    for key, value in node.pairs:
      let hide = (key in names or secretField and key == "value") and value.kind != JNull and
        not (value.kind == JString and value.getStr().len == 0)
      let kept = if hide: newJString(RedactedValue) else: withoutSecrets(value, names)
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

proc withEventPayload*(entry: JsonNode, event: string, payload: JsonNode,
                       secretFields: openArray[string] = []): JsonNode =
  ## `entry` with the event's payload added, when that event's payload may be
  ## logged at all. `secretFields`: the names of the scenes' secret fields.
  if eventLogsPayload(event):
    if payload.isNil:
      entry["payload"] = newJNull()
    else:
      var names = @secretFields
      addSecretFields(payload, names)
      entry["payload"] = withoutSecrets(payload, names)
  entry
