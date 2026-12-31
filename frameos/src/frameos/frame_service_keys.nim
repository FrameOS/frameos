## Service keys typed on the frame itself, on the frame page's Service keys
## (system/sceneSettings, docs/scene-settings.md "Service keys"). They are
## the frame's own: the host keeps them (a Pi's state/service_keys.json, an
## ESP32's NVS) and no control plane is told. Field by field they win over
## the keys a plane sends (`frameConfig.settings`), an address with its
## group whole, and an app reads them
## where it reads those, `frameos.getSetting` (js_runtime/app_runtime.nim):
## the one reader of service keys on a frame. A new one goes through
## `withServiceKeys`.

import std/[json, tables]

const MaxServiceKeysBytes* = 4096
  ## The most a host keeps: eight keys of a few hundred bytes each.

var
  serviceKeysLoad*: proc(): string {.nimcall, gcsafe, raises: [].}
    ## The keys as the host kept them, `{group: {field: value}}` as JSON text,
    ## "" for none. nil where the host keeps none (a plane's render of a
    ## board): there the frame page offers no Service keys.
  serviceKeysSave*: proc(text: string): bool {.nimcall, gcsafe, raises: [].}
    ## Keeps them; false when the host could not.
  typed {.threadvar.}: JsonNode
    ## Read from the host once, on the thread that renders: the apps and the
    ## page that types them both run there.

proc forgetServiceKeys*() =
  ## The next read asks the host again.
  typed = nil

when not defined(frameosEmbedded):
  var held {.threadvar.}: string
  var heldChanged {.threadvar.}: proc() {.nimcall, gcsafe, raises: [].}

  proc holdServiceKeys*(on: bool, changed: proc() {.nimcall, gcsafe, raises: [].} = nil) =
    ## The browser's host: what is typed is held in the runtime's memory, and
    ## gone with it (a reload, a Restart). Off: no host, nothing held.
    ## `changed` is told of every save.
    held = ""
    heldChanged = changed
    forgetServiceKeys()
    serviceKeysLoad = nil
    serviceKeysSave = nil
    if on:
      serviceKeysLoad = proc(): string {.nimcall, gcsafe, raises: [].} = held
      serviceKeysSave = proc(text: string): bool {.nimcall, gcsafe, raises: [].} =
        held = text
        if not heldChanged.isNil:
          heldChanged()
        true

proc serviceKeysTyped*(): JsonNode =
  ## The keys typed on the frame, an empty object for none.
  if typed.isNil:
    if not serviceKeysLoad.isNil:
      try:
        typed = parseJson(serviceKeysLoad())
      except CatchableError:
        discard
    if typed.isNil or typed.kind != JObject:
      typed = newJObject()
  typed

proc typeServiceKey*(group, field, value: string) =
  ## One key as it was typed; "" takes it away.
  let keys = serviceKeysTyped()
  var own = keys{group}
  if own.isNil or own.kind != JObject:
    if value.len == 0:
      return
    own = newJObject()
    keys.fields[group] = own
  if value.len > 0:
    own.fields[field] = newJString(value)
  else:
    own.fields.del(field)
    if own.fields.len == 0:
      keys.fields.del(group)

proc keepServiceKeys*(): bool =
  ## What `typeServiceKey` changed, to the host. False where it keeps none, for too
  ## much, or when it failed: what it does keep is read again.
  let text = $serviceKeysTyped()
  result = text.len <= MaxServiceKeysBytes and not serviceKeysSave.isNil and serviceKeysSave(text)
  if not result:
    typed = nil

proc serviceSettings*(payload: JsonNode): JsonNode =
  ## The service keys a plane sent (docs/service-keys.md), as a frame keeps
  ## them: `{"todoist": {"token": "…"}}`, a group a service, strings with
  ## something in them. What a service is called and which fields it has is
  ## the plane's to know; the one field held back here is the backend's own
  ## OpenAI key, which a backend before 2026.12.8 sends along.
  result = newJObject()
  if payload.isNil or payload.kind != JObject:
    return
  for service, fields in payload.fields:
    if fields.kind != JObject:
      continue
    let kept = newJObject()
    for field, value in fields.fields:
      if value.kind == JString and value.str.len > 0 and field != "backendApiKey":
        kept.fields[field] = newJString(value.str)
    if kept.fields.len > 0:
      result.fields[service] = kept

proc withServiceKeys*(settings: JsonNode, group: string): JsonNode =
  ## `settings` as an app reads `group` of them: where keys of the group were
  ## typed on the frame, the group is a copy with those over what was sent.
  ## An address typed here (`url`) takes the group whole: a plane's key never
  ## goes to an address somebody at the frame typed.
  let own = serviceKeysTyped(){group}
  if own.isNil or own.kind != JObject:
    return settings
  var merged = settings{group}
  merged = if merged.isNil or merged.kind != JObject or not own{"url"}.isNil: newJObject() else: copy(merged)
  for key, value in own.fields:
    merged.fields[key] = value
  result = newJObject()
  result.fields[group] = merged
