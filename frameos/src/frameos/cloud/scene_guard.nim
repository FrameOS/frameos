# Shared guard for provider-pushed scene payloads. Lives in its own leaf
# module (the stdlib, the scene readers and the strict JSON reader: nothing
# of the runtime) because both the cloud verb dispatcher
# (cloud/hub_client.nim, transport time) and the scene registry
# (frameos/scenes.nim, load time) consult it — scenes.nim cannot import
# hub_client, which imports it back.
import std/[json, strutils]
import frameos/scene_app
import frameos/utils/strict_json

# Built-in apps a provider-pushed scene may not reference. Everything else on a
# managed frame reaches the network through utils/http_client, where
# `enforceLocalNetworkPolicy` denies private addresses; these two do not, so a
# `set_scenes` push naming them would walk straight around that chokepoint.
# Locally authored scenes are unaffected — this list is only consulted for
# payloads whose recorded source is the cloud.
#
# Derived by grepping src/apps for child-process spawning
# (`utils/process`, `hal/processes`, `runProcess`, `osproc`): those two files
# are the complete set on this branch.
const CLOUD_REFUSED_APP_KEYWORDS* = [
  # apt-get install (privileged!) plus a headless Chromium pointed at a
  # configured URL: a package installer and an SSRF pivot in one node.
  "chromiumScreenshot",
  # ffmpeg -i <url>: another attacker-chosen target fetched by a child process
  # rather than by the bounded HTTP client.
  "rstpSnapshot",
]

proc asksShell(app: JsonNode): bool {.gcsafe.} =
  ## Whether one of a scene's own JavaScript apps asks for "shell" in its
  ## config.json: what `frameos.linux` is given for (programs and packages on
  ## a Linux frame, linux_door.nim, docs/linux-door.md).
  ## The file is read as the runtime reads it when it grants (strict JSON, an
  ## object: utils/strict_json.nim), so what is refused here is exactly what
  ## would have been granted.
  if app == nil or app.kind != JObject:
    return false
  let sources = app{"sources"}
  if sources == nil or sources.kind != JObject:
    return false
  let text = sources{"config.json"}
  if text == nil or text.kind != JString:
    return false
  var config: JsonNode
  try:
    config = strictJsonObject(text.getStr())
  except CatchableError:
    return false
  let declared = config{"permissions"}
  if declared != nil and declared.kind == JArray:
    for item in declared.elems:
      if item.getStr("") == "shell":
        return true

proc refusedCloudAppKeyword*(scenes: JsonNode): string {.gcsafe.} =
  ## "" when the payload references no app from CLOUD_REFUSED_APP_KEYWORDS
  ## and holds no JavaScript app that asks for "shell", otherwise the
  ## offending keyword (the app's key in its scene). Cloud-pushed scenes
  ## only: a scene the local admin wrote may still use these apps. Checked
  ## twice on purpose — at transport time by the verb dispatcher, and again
  ## at load time for any persisted payload whose source is the cloud, so a
  ## file edited on disk or written before a keyword was added still cannot
  ## reach these apps.
  if scenes == nil or scenes.kind != JArray:
    return ""
  for scene in scenes:
    if scene == nil or scene.kind != JObject:
      continue
    # A scene's own app that asks for "shell": programs on the frame, as the
    # refused built-in apps run them. An app that does not ask is given
    # nothing (shellGrantFromConfig).
    let apps = scene{"apps"}
    if apps != nil and apps.kind == JObject:
      for key, app in apps.pairs:
        if asksShell(app):
          return key
    let nodes = sceneNodes(scene)
    if nodes == nil or nodes.kind != JArray:
      continue
    for node in nodes:
      if node == nil or node.kind != JObject:
        continue
      if node{"type"}.getStr("") != "app":
        continue
      let data = node{"data"}
      if data == nil or data.kind != JObject:
        continue
      let keyword = data{"keyword"}.getStr("")
      # An inline app: the node's own files are read before the scene's
      # (interpreter.appSourcesFor), so its list is asked the same question.
      if asksShell(data):
        return if keyword.len > 0: keyword else: "app"
      if keyword.len == 0:
        continue
      # Compare on the trailing segment ("data/rstpSnapshot" → "rstpSnapshot")
      # so a category rename cannot quietly reopen the hole.
      let leaf = keyword.rsplit('/', maxsplit = 1)[^1]
      for refused in CLOUD_REFUSED_APP_KEYWORDS:
        if cmpIgnoreCase(leaf, refused) == 0:
          return keyword
  ""
