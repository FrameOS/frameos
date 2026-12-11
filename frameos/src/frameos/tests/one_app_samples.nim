## The repo's samples are graphs, and about a hundred of them are the graph of
## one app: a `render` event, the app with no config of its node, and
## render/image stretched. The tests of scenes that are one app
## (docs/scene-apps.md) write those the short way and run them.
##
## Only these tests ask. The runtime never takes a graph for one app by its
## shape.

import std/json

proc couldBeOneApp*(scene: JsonNode): string =
  ## The app of a sample written as the graph of one app, "" for any other.
  let nodes = scene{"nodes"}
  let edges = scene{"edges"}
  if nodes.isNil or nodes.len != 3 or edges.isNil or edges.len != 2: return ""
  var event, image, app, key = ""
  for node in nodes:
    let data = node{"data"}
    let keyword = data{"keyword"}.getStr()
    let config = data{"config"}
    let bare = config.isNil or (config.kind == JObject and config.len == 0)
    if data.isNil or data.hasKey("cache") or data.hasKey("sources"): return ""
    if node{"type"}.getStr() == "event":
      if keyword != "render" or not bare: return ""
      event = node{"id"}.getStr()
    elif node{"type"}.getStr() != "app":
      return ""
    elif keyword == "render/image":
      # Stretched, and at most the default blend mode spelled out.
      if config.isNil or config.kind != JObject or config{"placement"}.getStr() != "stretch": return ""
      for name, value in config:
        if name != "placement" and not (name == "blendMode" and value.getStr() == "normal"): return ""
      image = node{"id"}.getStr()
    else:
      if not bare or scene{"apps", keyword}.isNil or scene{"apps", keyword}.kind != JObject: return ""
      app = node{"id"}.getStr()
      key = keyword
  if event.len == 0 or image.len == 0 or app.len == 0: return ""
  var flow, value = false
  for edge in edges:
    if edge{"source"}.getStr() == event and edge{"target"}.getStr() == image and
        edge{"sourceHandle"}.getStr() == "next" and edge{"targetHandle"}.getStr() == "prev":
      flow = true
    elif edge{"source"}.getStr() == app and edge{"target"}.getStr() == image and
        edge{"sourceHandle"}.getStr() == "fieldOutput" and edge{"targetHandle"}.getStr() == "fieldInput/image":
      value = true
  if flow and value: key else: ""

proc writeAsOneApp*(scenes: JsonNode): seq[string] =
  ## Writes each scene of the list that is the graph of one app as that app,
  ## in place, and gives their ids.
  for scene in scenes:
    let key = couldBeOneApp(scene)
    if key.len == 0: continue
    scene.delete("nodes")
    scene.delete("edges")
    scene["app"] = %key
    result.add scene["id"].getStr()
