## The repo's scenes for the tests: a template's scenes.json under repo/scenes
## names each file of an app by its path beside it (repo/README.md), and a
## frame is only ever given the packed scene, each file's text in its place.
## frameos/tools/repo_scenes.py is what packs them for the runtime's assets.
import std/[json, os, strutils, tables]

proc repoScenes*(path: string): JsonNode =
  ## The scenes of a scenes.json as a frame gets them.
  result = parseJson(readFile(path))
  for scene in result:
    let apps = scene{"apps"}
    if apps.isNil or apps.kind != JObject: continue
    for app in apps.fields.values:
      let sources = app{"sources"}
      if sources.isNil or sources.kind != JObject: continue
      for text in sources.fields.mvalues:
        if text.kind == JString and text.getStr().startsWith("./") and '\n' notin text.getStr():
          text = %readFile(path.parentDir / text.getStr())
