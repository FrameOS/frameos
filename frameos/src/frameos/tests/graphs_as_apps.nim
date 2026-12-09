import std/[json, strutils]
import ../graph_to_app

## A suite's scenes with every graph written as its app first, as a Linux
## frame runs the graphs it holds (stored_graphs.nim). A suite that says
## `when declared(GraphsAsApps)` where it parses its scenes is run a second
## time by a file that sets it and includes the suite
## (test_scene_layouts_as_apps.nim): what the suite holds a graph to, it then
## holds the app made from it to. A graph the converter leaves a graph is
## named and ends the run: the suite would be holding the graph twice.

proc graphsAsApps*(scenesJson: string): string =
  var scenes, left: seq[string]
  let writer = newGraphConverter()
  for scene in parseJson(scenesJson):
    let isGraph = scene{"nodes"} != nil and scene["nodes"].kind == JArray and scene["nodes"].len > 0
    let app = if isGraph: writer.asApp($scene) else: ""
    if app.len > 0:
      scenes.add app
    else:
      scenes.add $scene
      if isGraph: left.add scene{"id"}.getStr()
  writer.close()
  doAssert left.len == 0, "left as graphs: " & left.join(", ")
  "[" & scenes.join(",") & "]"
