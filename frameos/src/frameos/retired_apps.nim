## Built-in Nim apps that were deleted in favour of a repo JavaScript app
## (docs/retired-apps.json, docs/retired-apps.md).
##
## Both control planes rewrite a retired keyword into the JS app before a
## current runtime sees it. This is the Linux runtime's fallback for the one
## case they cannot reach: scenes already on disk when the runtime itself
## moved on. A Pi updates itself (auto_update, the admin UI) and carries its
## scenes.json forward without a redeploy, so a scene deployed while it ran an
## older release still names `data/immich` or `data/frameOSGallery` after
## the update. Such a graph gets the replacement apps from the generated copy
## (retired_apps_gen.nim), the same sources a converted scene would carry,
## before it is written as its app (graph_to_app.nim `asApp`).
##
## Not on the ESP32 or in the wasm preview: the ESP32 re-pulls its scenes on
## every wake and its control plane hands it the converted form, and every
## byte of its app slot counts; the preview only ever sees converted scenes.

when not defined(frameosEmbedded) and not defined(frameosWasm):
  import std/[json, strutils]
  import frameos/retired_apps_gen

  proc retiredAppSources*(keyword: string): JsonNode =
    ## The replacement app's files for a retired keyword, or nil.
    if keyword notin RetiredAppKeywords:
      return nil
    try:
      let all = parseJson(RetiredAppSourcesJson)
      result = all{keyword}
    except CatchableError:
      result = nil

  proc inRenderFlow(scene, id: JsonNode): bool =
    ## The flow runs this node: an edge into its `prev` or out of its `next`.
    for edge in scene{"edges"}.getElems():
      if edge.kind != JObject: continue
      if (edge{"target"} == id and edge{"targetHandle"}.getStr() == "prev") or
          (edge{"source"} == id and edge{"sourceHandle"}.getStr() == "next"):
        return true

  proc unusedId(base: string, taken: JsonNode): string =
    result = base
    var suffix = 2
    while true:
      var found = false
      for entry in taken.getElems():
        if entry.kind == JObject and entry{"id"}.getStr() == result:
          found = true
      if not found: return
      result = base & $suffix
      inc suffix

  proc feedFromNewNode(scene, node: JsonNode, keyword: string, fields: seq[string]) =
    ## A retired render app (render/chart, render/calendar) in the render
    ## flow: its replacement returns the image the old app drew, so the node
    ## stays where it is, as render/image, and a new node of the replacement
    ## app, with the old node's config, cache and field edges, feeds its image
    ## (as the control planes rewrite it: the backend's `_feed_from_new_node`).
    let id = node{"id"}
    let idText = if id.isNil: "" elif id.kind == JString: id.getStr() else: $id
    let newId = unusedId(idText & "-" & keyword, scene["nodes"])
    let data = node["data"]
    var newData = %*{"keyword": keyword, "config": (if data{"config"}.isNil: newJObject() else: data["config"])}
    if data.hasKey("cache"): newData["cache"] = data["cache"]
    scene["nodes"].add(%*{"id": newId, "type": "app", "data": newData})
    node["data"] = %*{"keyword": "render/image", "config": {}}
    if scene{"edges"}.isNil or scene["edges"].kind != JArray:
      scene["edges"] = newJArray()
    for edge in scene["edges"]:
      if edge.kind != JObject or edge{"target"} != id: continue
      let handle = edge{"targetHandle"}.getStr()
      if handle.startsWith("fieldInput/") and handle["fieldInput/".len .. ^1] in fields:
        edge["target"] = %newId
    scene["edges"].add(%*{"id": unusedId(newId & "-image", scene["edges"]), "type": "codeNodeEdge",
      "source": newId, "sourceHandle": "fieldOutput", "target": id, "targetHandle": "fieldInput/image"})

  proc withRetiredApps*(sceneJson: string): string =
    ## One scene's JSON with the apps that replaced the retired ones its nodes
    ## name, as scene apps under the retired keywords; `sceneJson` itself
    ## where it names none. A node with sources of its own, and a keyword the
    ## scene has an app of, are left as they are.
    var named = false
    for keyword in RetiredAppKeywords:
      if sceneJson.contains(keyword):
        named = true
        break
    if not named: return sceneJson
    try:
      let scene = parseJson(sceneJson)
      if scene.kind != JObject or scene{"nodes"}.isNil or scene["nodes"].kind != JArray:
        return sceneJson
      var changed = false
      var all: JsonNode
      # A copy of the list: the flow's rewrite adds nodes.
      for node in scene["nodes"].getElems():
        if node.kind != JObject or node{"type"}.getStr() != "app": continue
        let keyword = node{"data", "keyword"}.getStr()
        if keyword notin RetiredAppKeywords or hasKey(node["data"], "sources"): continue
        if scene{"apps"}.isNil or scene["apps"].kind != JObject:
          scene["apps"] = newJObject()
        if not scene["apps"].hasKey(keyword):
          if all.isNil: all = parseJson(RetiredAppSourcesJson)
          let files = newJObject()
          if not all{keyword}.isNil and all[keyword].kind == JObject:
            for name, text in all[keyword]:
              if ".test." notin name: files[name] = text
          scene["apps"][keyword] = %*{"sources": files}
        if keyword in RetiredRenderFlowKeywords and inRenderFlow(scene, node{"id"}):
          var fields: seq[string]
          let config = parseJson(scene["apps"][keyword]{"sources", "config.json"}.getStr("{}"))
          for field in config{"fields"}.getElems():
            if field.kind == JObject and field{"name"}.getStr().len > 0:
              fields.add(field["name"].getStr())
          feedFromNewNode(scene, node, keyword, fields)
        changed = true
      if changed: $scene else: sceneJson
    except CatchableError:
      sceneJson
else:
  template withRetiredApps*(sceneJson: string): string = sceneJson
